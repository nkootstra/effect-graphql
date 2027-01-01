import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import type { Coverage } from "../../scripts/conformance/coverage.ts"
import { completeProblems, disagreements, outcomeProblems } from "./agreement.ts"
import { loadCorpus } from "./corpus.ts"
import { printNative, rebuildSchemas, runNative, runReference } from "./engines.ts"
import {
  caseDigest,
  exceptionProblems,
  expectedFromReference,
  hasExpectedReason,
  loadExceptions,
  loadReasons,
  type ReferenceException
} from "./exceptions.ts"
import { generateCases } from "./generated.ts"
import { differences, type Json, type Phase } from "./outcome.ts"

/** Change this only in a reviewed update of the comparator. */
const pinnedVersion = "17.2.0"

const cases = loadCorpus()
const exceptions = loadExceptions()
const pinned = runReference(cases)
const pinnedDirectory = dirname(pinned.entry)

const copyOfPinned = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "graphql-copy-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  cpSync(pinnedDirectory, directory, { recursive: true })
  return directory
}

describe("pinned reference", () => {
  it(`is GraphQL.js ${pinnedVersion}`, () => {
    expect(pinned.version).toBe(pinnedVersion)
  })

  it("cannot be resolved by the library", () => {
    // Vitest's launcher sets NODE_PATH, which would reach packages that the library cannot.
    const { NODE_PATH: _, ...env } = process.env
    const library = join(import.meta.dirname, "../../packages/graphql")
    const { stderr, status } = spawnSync(process.execPath, ["-e", `require.resolve("graphql")`], {
      cwd: library,
      env,
      encoding: "utf8"
    })
    expect(stderr).toContain("Cannot find module 'graphql'")
    expect(status).toBe(1)
  })
})

const outcomeOf = (id: string) => {
  const outcome = pinned.outcomes[id]
  if (outcome === undefined) throw new Error(`The reference engine did not run ${id}`)
  return outcome
}

describe("reference only: GraphQL.js agrees with the specification, or differs as recorded", () => {
  it.each(cases.map((input) => [input.id, input] as const))("%s", (id, input) => {
    expect(differences(expectedFromReference(input, exceptions, pinned.version), outcomeOf(id))).toEqual([])
  })
})

describe("rejected cases", () => {
  const reasons = loadReasons()

  it("are rejected by GraphQL.js for the reason that the case is about", () => {
    const rejected = Object.entries(pinned.outcomes).filter(([, { phase }]) => phase !== "execute")
    expect(rejected.map(([id]) => id).toSorted()).toEqual(Object.keys(reasons).toSorted())
    for (const [id, outcome] of rejected) {
      expect(hasExpectedReason(id, outcome, reasons), `${id}: ${outcome.reason}`).toBe(true)
    }
  })

  it("are not accepted for another reason", () => {
    const outcome = { ...outcomeOf("validation.leaf.selection"), reason: `Cannot query field "aa" on type "Query".` }
    expect(hasExpectedReason("validation.leaf.selection", outcome, reasons)).toBe(false)
    const { reason: _, ...silent } = outcome
    expect(hasExpectedReason("validation.leaf.selection", silent, reasons)).toBe(false)
  })
})

/** A location that only GraphQL.js has, which the case introspection.directive.locations covers. */
const isExtra = (value: unknown) => (value as { readonly name?: unknown } | null)?.name === "FRAGMENT_VARIABLE_DEFINITION"

/** Puts the types and directives in order, and leaves out the texts about those of the specification, which each engine writes itself. */
const comparable = (data: Json | undefined) => {
  type Part = { readonly name: string }
  const { __schema: found } = data as unknown as { readonly __schema: { readonly types: ReadonlyArray<Part>; readonly directives: ReadonlyArray<Part> } }
  const own = ["Int", "Float", "String", "Boolean", "ID", "skip", "include", "deprecated", "specifiedBy", "oneOf"]
  const sorted = (parts: ReadonlyArray<Part>) =>
    parts.toSorted((a, b) => a.name < b.name ? -1 : 1).map((part) =>
      JSON.parse(JSON.stringify(part, (key, value: unknown) => key === "description" && (part.name.startsWith("__") || own.includes(part.name)) ? "" : Array.isArray(value) ? value.filter((item) => !isExtra(item)) : value)) as Json)
  return { ...found, types: sorted(found.types), directives: sorted(found.directives) }
}

describe("a client that knows a schema only from introspection", () => {
  const schema = readFileSync(join(import.meta.dirname, "rebuilt.graphql"), "utf8")
  const document = rebuildSchemas([]).query
  const input = { id: "rebuilt", schema, document }
  const [library, reference] = [runNative([input]), runReference([input])].map(({ outcomes }) => outcomes["rebuilt"])

  it("rebuilds the schema that was declared", () => {
    expect(library).toMatchObject({ phase: "execute", errors: [], calls: [] })
    const { schemas: [rebuilt, declared] } = rebuildSchemas([{ introspected: library?.data ?? null }, { text: schema }])
    expect(rebuilt).toBe(declared)
    // Only a text that has everything says something about the parts of a schema.
    for (const part of ["schema {", "directive @", "repeatable", "scalar ", "@specifiedBy", "enum ", "input ", "@oneOf", "interface ", "implements", "union ", "@deprecated", `= { need: 1 }`]) {
      expect(declared).toContain(part)
    }
  })

  it("gets the same answer from the library and GraphQL.js", () => {
    expect(comparable(library?.data)).toEqual(comparable(reference?.data))
  })
})

describe("the text of a schema", () => {
  const { query: document } = rebuildSchemas([])
  /** Rebuilds each schema from what the library prints and from what it answers to the introspection query. */
  const rebuildBoth = (schemas: ReadonlyArray<string>) => {
    const inputs = schemas.map((schema, index) => ({ id: `${index}`, schema, document }))
    const { outcomes } = runNative(inputs)
    const texts = printNative(schemas)
    const { schemas: rebuilt } = rebuildSchemas([...texts.map((text) => ({ text })), ...inputs.map(({ id }) => ({ introspected: outcomes[id]?.data ?? null }))])
    return { printed: rebuilt.slice(0, schemas.length), introspected: rebuilt.slice(schemas.length) }
  }

  it("is the same schema as introspection gives, for each schema of the cases", () => {
    const { outcomes } = runNative(cases.map(({ id, schema }) => ({ id, schema, document: "{ __typename }" })))
    const valid = cases.filter(({ id }) => outcomes[id]?.phase === "execute").map(({ schema }) => schema)
    const schemas = [...new Set([readFileSync(join(import.meta.dirname, "rebuilt.graphql"), "utf8"), ...valid])]
    expect(schemas.length).toBeGreaterThan(50)
    const { introspected, printed } = rebuildBoth(schemas)
    expect(printed).toEqual(introspected)
  })

  it("keeps every character of a description", () => {
    const descriptions = [
      "", " ", "\n", "one", " one ", "one\ntwo", "one\n\n  two\n", "\none\ntwo", "  one\n  two", "  one\ntwo", "one\n  two\n\tthree", "one\n   \ntwo", "one\n   ",
      "one\r\ntwo", "one\rtwo\nthree", "a \"\"\" b\n\\\"\"\" c\n\"\"\"\"", "one\ntwo\"", "one\ntwo\\", "one\n\u0000\u0007\u007f", "one\n\u00a0two\u2028three", "\ufeffone\n\u{1f600}", "# one\n# two"
    ]
    const fields = descriptions.map((text, index) => `${JSON.stringify(text)} f${index}(${JSON.stringify(text)} a: Int): Int`)
    const { introspected, printed } = rebuildBoth([`type Query { ${fields.join(" ")} }`])
    expect(printed).toEqual(introspected)
  })
})

describe("generated cases", () => {
  // Fixed, so that this test gives the same answer each time. The nightly run uses another seed each night.
  const generated = generateCases(1, 2_000)
  const [library, reference] = [runNative(generated), runReference(generated)]

  it("give the same result with the library and GraphQL.js", () => {
    const found = generated.flatMap(({ document, id, variables }) => {
      const [native, js] = [library.outcomes[id], reference.outcomes[id]]
      const problems = native === undefined || js === undefined ? [library.refused?.[id] ?? "did not run"]
        : [...disagreements(native, js), ...outcomeProblems(native, js.complete), ...outcomeProblems(js, js.complete)]
      return problems.length === 0 ? [] : [{ id, document, variables, problems }]
    })
    expect(found).toEqual([])
  })

  it("reach every phase, with and without errors", () => {
    const outcomes = Object.values(reference.outcomes)
    const count = (phase: Phase, failed: boolean) => outcomes.filter((outcome) => outcome.phase === phase && outcome.errors.length > 0 === failed).length
    expect(count("parse", true)).toBeGreaterThan(100)
    expect(count("validate", true)).toBeGreaterThan(100)
    expect(count("request", true)).toBeGreaterThan(50)
    expect(count("execute", true)).toBeGreaterThan(200)
    expect(count("execute", false)).toBeGreaterThan(200)
    // With at least two root fields, whose order can then be wrong.
    const mutations = outcomes.filter(({ calls, origins }) => calls[0]?.startsWith("Mutation.") && (origins ?? []).filter((origin) => origin.length === 0).length > 1)
    expect(mutations.length).toBeGreaterThan(50)
  })

  it("come with every resolver and error that is possible, also those that an engine may leave out", () => {
    const schema = "type Query { user: User count: Int! } type User { name: String! friends: [User]! }"
    const root = { user: { name: null, friends: [{ name: "Ada" }, { name: { $error: "It failed" } }] }, count: 1 }
    const { outcomes } = runReference([{ id: "one", schema, root, document: "{ count me: user { name friends { name } } }" }])
    expect(outcomes["one"]).toMatchObject({ data: { count: 1, me: null } })
    expect(outcomes["one"]?.complete).toEqual({
      data: { count: 1, me: { name: null, friends: [{ name: "Ada" }, { name: null }] } },
      needsError: [["me", "name"], ["me", "friends", 1, "name"]],
      calls: [
        { call: "Query.count", path: ["count"] },
        { call: "Query.user", path: ["me"] },
        { call: "User.name", path: ["me", "name"] },
        { call: "User.friends", path: ["me", "friends"] },
        { call: "User.name", path: ["me", "friends", 0, "name"] },
        { call: "User.name", path: ["me", "friends", 1, "name"] }
      ],
      errors: [
        { path: ["me", "name"], locations: [{ line: 1, column: 20 }], nulls: ["me"] },
        { path: ["me", "friends", 1, "name"], locations: [{ line: 1, column: 35 }], nulls: ["me", "friends", 1] }
      ]
    })
  })

  it("say which nulls need an error, also where null is allowed", () => {
    const schema = "type Query { thrown: String null: String leaf: Int items: [Int] echo(n: Int!): String }"
    const root = { thrown: { $error: "It failed" }, leaf: "x", items: [null, "x", 1] }
    const document = "query ($n: Int = 1) { thrown null leaf items echo(n: $n) }"
    const { outcomes } = runReference([{ id: "one", schema, root, document, variables: { n: null } }])
    expect(outcomes["one"]?.complete?.needsError).toEqual([["thrown"], ["leaf"], ["items", 1], ["echo"]])
  })

  it("say which nulls of introspection need an error, and which are the answer", () => {
    const schema = "type Query { role(in: In): Role } enum Role { ADMIN } input In { need: Int }"
    const refused = `query ($no: Boolean, $name: String = "Role") {
      query: __type(name: "Query") { fields(includeDeprecated: $no) { name } inputFields { name } ofType { name } }
      role: __type(name: "Role") { enumValues(includeDeprecated: $no) { name } wrong: fields(includeDeprecated: $no) { name } right: fields { name } }
      in: __type(name: "In") { inputFields(includeDeprecated: $no) { name } enumValues { name } all: inputFields { deprecationReason } }
      nested: __type(name: "Query") { fields { args(includeDeprecated: $no) { name } } }
      named: __type(name: $name) { name }
      missing: __type(name: "Missing") { name }
      schema: __schema { mutationType { name } directives(includeDeprecated: $no) { name } }
      own: __schema { directives { args(includeDeprecated: $no) { name } } }
    }`
    const input = { id: "one", schema, document: refused, variables: { no: null, name: null } }
    const [native, js] = [runNative([input]), runReference([input])].map(({ outcomes }) => outcomes["one"])
    if (native === undefined || js?.complete === undefined) throw new Error("An engine did not run the request")
    expect(js.complete.needsError).toEqual([
      ["query", "fields"],
      ["role", "enumValues"],
      ["role", "wrong"],
      ["in", "inputFields"],
      ["nested", "fields", 0, "args"],
      ["named"],
      ["schema", "directives"],
      // One for each directive of the specification.
      ...[0, 1, 2, 3, 4].map((index) => ["own", "directives", index, "args"])
    ])
    expect([...outcomeProblems(native, js.complete), ...outcomeProblems(js, js.complete)]).toEqual([])
  })

  it("do not hide a null of introspection without an error, or an error without a null", () => {
    const document = `query ($no: Boolean) { __type(name: "Query") { fields(includeDeprecated: $no) { name } inputFields { name } } }`
    const { outcomes } = runReference([{ id: "one", schema: "type Query { a: Int }", document, variables: { no: null } }])
    const complete = outcomes["one"]?.complete
    if (complete === undefined) throw new Error("Nothing says what is possible")
    const path = ["__type", "inputFields"]
    expect(completeProblems(complete)).toEqual([])
    expect(completeProblems({ ...complete, errors: [] })).toEqual([expect.stringContaining("its errors are at [], but")])
    expect(completeProblems({ ...complete, errors: [...complete.errors, { path, nulls: path }] })).toEqual([expect.stringContaining("inputFields")])
  })

  it("have a list that is null inside a list", () => {
    expect(generated.some(({ root }) => JSON.stringify(root?.["grid"]).includes("],null"))).toBe(true)
  })

  it("depend on the seed only", () => {
    expect(generateCases(1, 20)).toEqual(generated.slice(0, 20))
    expect(generateCases(2, 20).map(({ document }) => document)).not.toEqual(generated.slice(0, 20).map(({ document }) => document))
  })
})

const digestOf = (id: string) => {
  const input = cases.find((candidate) => candidate.id === id)
  return input === undefined ? undefined : caseDigest(input)
}

describe("reference exceptions", () => {
  const coverage = JSON.parse(readFileSync(join(import.meta.dirname, "coverage.json"), "utf8")) as Coverage
  const context = {
    version: pinnedVersion,
    today: new Date().toISOString().slice(0, 10),
    ruleOf: (id: string) => coverage.rules.find((rule) => rule.cases.includes(id))?.id,
    digestOf
  }
  const valid: ReferenceException = {
    case: "schema.directive.selfReference",
    caseDigest: "reviewed",
    version: pinnedVersion,
    rule: "core/Type-System.Directives",
    reason: "It differs.",
    owner: "someone",
    expires: "2026-12-31",
    outcome: { phase: "execute", errors: [], calls: [] }
  }
  const onDay = { ...context, today: "2026-12-31", digestOf: () => "reviewed" }

  it("are current and complete", () => {
    expect(exceptionProblems(exceptions, context)).toEqual([])
  })

  it.each(exceptions.map((exception) => [exception.case]))("%s is still needed", (id) => {
    const input = cases.find((candidate) => candidate.id === id)
    if (input === undefined) throw new Error(`There is no case ${id}`)
    expect(differences(input.expected, outcomeOf(id))).not.toEqual([])
  })

  it("are rejected when the case changed after the review", () => {
    const id = "schema.directive.selfReference"
    const original = cases.find((candidate) => candidate.id === id)
    if (original === undefined) throw new Error(`There is no case ${id}`)
    // Written here, so that this test outlives the exception that GraphQL.js needs today.
    const recorded: ReferenceException = {
      ...valid,
      caseDigest: caseDigest(original),
      outcome: { phase: "execute", data: { a: 1 }, errors: [], calls: ["Query.a"] }
    }
    // The directive no longer refers to itself, so there is nothing left to get wrong.
    const edited = { ...original, schema: original.schema.replace("String @tag", "String") }
    const ran = runReference([edited]).outcomes[id]
    if (ran === undefined) throw new Error(`The reference engine did not run ${id}`)

    // The results alone cannot show it: GraphQL.js answers as recorded, and still differs from the case.
    expect(differences(recorded.outcome, ran)).toEqual([])
    expect(differences(edited.expected, ran)).not.toEqual([])
    expect(exceptionProblems([recorded], { ...onDay, digestOf: () => caseDigest(edited) })).toEqual([
      expect.stringContaining(`exception for ${id} was reviewed for ${recorded.caseDigest}`)
    ])
  })

  it.each<readonly [string, Partial<ReferenceException>, string]>([
    ["valid until a day that does not exist", { expires: "2027-02-31" }, "expired on 2027-02-31"],
    ["expired", { expires: "2026-12-30" }, "expired on 2026-12-30"],
    ["written for another version", { version: "17.1.0" }, "is for GraphQL.js 17.1.0"],
    ["about another rule", { rule: "core/Enums" }, "but the case belongs to core/Type-System.Directives"],
    ["about an unknown case", { case: "schema.unknown" }, "belongs to no rule"],
    ["broader than one result", { outcome: { phase: "validate", errors: [{ locations: "unspecified" }], calls: [] } }, "has to state one exact result"],
    ["open to any list order", { outcome: { phase: "execute", errors: [], calls: [], unorderedLists: ["users"] } }, "has to state one exact result"],
    ["reviewed for an earlier form of the case", { caseDigest: "earlier" }, "was reviewed for earlier, but the case is now reviewed"],
    ["without an owner", { owner: "" }, "needs a reason and an owner"]
  ])("are rejected when %s", (_name, change, problem) => {
    expect(exceptionProblems([valid], onDay)).toEqual([])
    expect(exceptionProblems([{ ...valid, ...change }], onDay).join("\n")).toContain(problem)
  })
})

describe("harness only: engine selection", () => {
  it("names the case that stops the engine", () => {
    expect(() => runReference([{ ...cases[0], id: "broken.case", schema: "type {" } as (typeof cases)[number]])).toThrow("broken.case stopped the engine")
  })

  it("runs the package in the given directory", () => {
    const directory = copyOfPinned()
    expect(runReference(cases.slice(0, 1), directory).entry).toContain("graphql-copy-")
  })

  it("does not fall back to the pinned package", () => {
    const empty = mkdtempSync(join(tmpdir(), "graphql-empty-"))
    onTestFinished(() => rmSync(empty, { recursive: true, force: true }))
    writeFileSync(join(empty, "package.json"), JSON.stringify({ name: "graphql", version: pinnedVersion }))
    expect(() => runReference(cases.slice(0, 1), empty)).toThrow("Cannot find module './index.js'")
  })

  it("rejects a package whose code and manifest disagree on the version", () => {
    const directory = copyOfPinned()
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "graphql", version: "17.9.9" }))
    expect(() => runReference(cases.slice(0, 1), directory)).toThrow("its manifest says 17.9.9")
  })
})
