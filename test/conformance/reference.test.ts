import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import type { Coverage } from "../../scripts/conformance/coverage.ts"
import { loadCorpus } from "./corpus.ts"
import { runReference } from "./engines.ts"
import {
  exceptionProblems,
  expectedFromReference,
  hasExpectedReason,
  loadExceptions,
  loadReasons,
  type ReferenceException
} from "./exceptions.ts"
import { differences } from "./outcome.ts"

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

describe("reference exceptions", () => {
  const coverage = JSON.parse(readFileSync(join(import.meta.dirname, "coverage.json"), "utf8")) as Coverage
  const context = {
    version: pinnedVersion,
    today: new Date().toISOString().slice(0, 10),
    ruleOf: (id: string) => coverage.rules.find((rule) => rule.cases.includes(id))?.id
  }
  const valid: ReferenceException = {
    case: "schema.directive.selfReference",
    version: pinnedVersion,
    rule: "core/Type-System.Directives",
    reason: "It differs.",
    owner: "someone",
    expires: "2026-12-31",
    outcome: { phase: "execute", errors: [], calls: [] }
  }
  const onDay = { ...context, today: "2026-12-31" }

  it("are current and complete", () => {
    expect(exceptionProblems(exceptions, context)).toEqual([])
  })

  it.each(exceptions.map((exception) => [exception.case]))("%s is still needed", (id) => {
    const input = cases.find((candidate) => candidate.id === id)
    if (input === undefined) throw new Error(`There is no case ${id}`)
    expect(differences(input.expected, outcomeOf(id))).not.toEqual([])
  })

  it.each<readonly [string, Partial<ReferenceException>, string]>([
    ["valid until a day that does not exist", { expires: "2027-02-31" }, "expired on 2027-02-31"],
    ["expired", { expires: "2026-12-30" }, "expired on 2026-12-30"],
    ["written for another version", { version: "17.1.0" }, "is for GraphQL.js 17.1.0"],
    ["about another rule", { rule: "core/Enums" }, "but the case belongs to core/Type-System.Directives"],
    ["about an unknown case", { case: "schema.unknown" }, "belongs to no rule"],
    ["broader than one result", { outcome: { phase: "validate", errors: [{ locations: "unspecified" }], calls: [] } }, "has to state one exact result"],
    ["open to any list order", { outcome: { phase: "execute", errors: [], calls: [], unorderedLists: ["users"] } }, "has to state one exact result"],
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
