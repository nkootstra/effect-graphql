import { beforeAll, describe, expect, it } from "vitest"
import { completeProblems, disagreements } from "./agreement.ts"
import { divisionProblems } from "./deliveries.ts"
import { runNative, runReference } from "./engines.ts"
import { generateCases, incremental } from "./generated.ts"
import { incrementalProblems, type Merged, mergePayloads, partDifferences, responseDifferences, responseProblems } from "./incremental.ts"
import type { Complete, EngineInput, EngineReport, Json, Outcome } from "./outcome.ts"
import { compareParts } from "./parts.ts"

/** An error, as it is read from a response. */
const at = (...path: ReadonlyArray<string | number>) => ({ path, locations: [{ line: 1, column: path.length }] })
/** The same error, as it is in a response. */
const thrownAt = (...path: ReadonlyArray<string | number>) => ({ message: "It failed", ...at(...path) })
const merged = (items: ReadonlyArray<Json>, parts: Merged["parts"]): Merged => ({ data: { list: items }, errors: [], parts })
const inParts = (...payloads: ReadonlyArray<Json>): Outcome => ({ phase: "execute", errors: [], calls: [], payloads })
const inside = (index: number) => ({ kind: "defer", path: ["list", index] }) as const

describe("reference only: responses of GraphQL.js in parts", () => {
  const schema = `${incremental} type Query { user: User slow: Int } type User { id: ID name: String! best: User friends: [User!] }`
  const answer = (document: string, root: { readonly [key: string]: Json }): Outcome => {
    const outcome = runReference([{ id: "one", schema, root, document }]).outcomes["one"]
    if (outcome === undefined) throw new Error("GraphQL.js did not run the request")
    return outcome
  }
  const failure = { $error: "It failed" }

  it("give a client everything in the end", () => {
    const friends = [{ id: "2", name: "Bo" }, { id: "3", name: "Cy" }]
    const document = `{ user { id friends @stream(initialCount: 1, label: "friends") { id ... @defer { name } } } ... @defer(label: "more") { user { best { id } } slow } }`
    const outcome = answer(document, { user: { id: "1", best: { id: "4" }, friends }, slow: { $after: "User.best", $value: 5 } })
    expect(outcome.data).toBeUndefined()
    const { merged: whole, problems } = mergePayloads("one", outcome.payloads ?? [])
    expect(problems).toEqual([])
    expect(whole.data).toEqual({ user: { id: "1", friends, best: { id: "4" } }, slow: 5 })
    expect(whole.errors).toEqual([])
    expect(whole.parts).toHaveLength(4)
    expect(whole.parts).toEqual(expect.arrayContaining([
      { kind: "stream", path: ["user", "friends"], label: "friends", first: 1 },
      { kind: "defer", path: ["user", "friends", 0] },
      { kind: "defer", path: ["user", "friends", 1] },
      { kind: "defer", path: [], label: "more" }
    ]))
  })

  it("come with what is possible without any part", () => {
    const { complete } = answer("{ user { id friends @stream { name } ... @defer { name } } }", { user: { id: "1", name: failure, friends: [{ name: "Bo" }] } })
    expect(complete).toMatchObject({
      data: { user: { id: "1", friends: [{ name: "Bo" }], name: null } },
      errors: [{ path: ["user", "name"], nulls: ["user"] }]
    })
    expect(complete?.calls.map(({ call }) => call)).toEqual(["Query.user", "User.id", "User.friends", "User.name", "User.name"])
  })

  it("come with what is possible when a negative number of items is an error", () => {
    const root = { user: { id: "1", friends: [{ name: "Bo" }] } }
    const document = "query ($count: Int!) { user { id friends @stream(initialCount: $count) { name } } }"
    const wrong = runReference([{ id: "one", schema, root, document, variables: { count: -1 } }]).outcomes["one"]
    expect(wrong?.complete).toMatchObject({ data: root, errors: [] })
    expect(wrong?.completeInParts).toMatchObject({ data: { user: { id: "1", friends: null } }, errors: [{ path: ["user", "friends"], nulls: ["user", "friends"] }] })
    expect(wrong?.errors).toMatchObject([{ path: ["user", "friends"] }])
    for (const other of [document.replace("$count)", "1)").replace("($count: Int!) ", ""), document.replace("$count)", "-1, if: false)").replace("($count: Int!) ", "")]) expect(answer(other, root)).not.toHaveProperty("completeInParts")
  })

  it("come with what is possible for the operation that runs, whatever another one asks for", () => {
    const document = "query One($v: Boolean!) { list @stream(if: $v, initialCount: -1) } query Two($v: Int) { ...F } fragment F on Query { list(first: $v) }"
    const two = runReference([{ id: "one", schema: `${incremental} type Query { list(first: Int): [Int] }`, root: { list: [1] }, document, operationName: "Two", variables: { v: null } }]).outcomes["one"]
    expect(two).toMatchObject({ phase: "execute", complete: { data: { list: [1] } } })
    expect(two).not.toHaveProperty("completeInParts")
  })

  it("come at once when no directive is active", () => {
    const outcome = answer("{ user { id ... @defer(if: false) { name } friends @stream(if: false) { id } } }", { user: { id: "1", name: "Ada", friends: [] } })
    expect(outcome).toMatchObject({ data: { user: { id: "1", name: "Ada", friends: [] } }, errors: [] })
    expect(outcome).not.toHaveProperty("payloads")
  })
})

describe("generated cases with parts", () => {
  // Fixed, so that this test gives the same answer each time.
  const generated = generateCases(1, 3_000, { isDivided: true })
  let outcomes: EngineReport["outcomes"] = {}
  let library: Pick<EngineReport, "outcomes" | "refused"> = { outcomes: {}, refused: {} }
  beforeAll(() => {
    outcomes = runReference(generated).outcomes
    library = runNative(generated)
  }, 120_000)

  it("follow the protocol and give what is possible with GraphQL.js", () => {
    const found = generated.flatMap(({ document, id, variables }) => {
      const outcome = outcomes[id]
      if (outcome === undefined) throw new Error(`GraphQL.js did not run ${id}`)
      if (outcome.phase !== "execute") return []
      const problems = outcome.complete === undefined ? ["nothing says what is possible"] : [...completeProblems(outcome.complete), ...responseProblems(id, outcome, outcome.completeInParts ?? outcome.complete)]
      return problems.length === 0 ? [] : [{ id, document, variables, problems }]
    })
    expect(found).toEqual([])
  })

  it("give what is possible with the library, which sends one complete result", () => {
    expect(library.refused).toEqual({})
    const found = generated.flatMap(({ document, id, variables }) => {
      const [ours, theirs] = [library.outcomes[id], outcomes[id]]
      if (ours === undefined || theirs === undefined) throw new Error(`An engine did not run ${id}`)
      const problems = [...disagreements(theirs, ours), ...ours.phase === "execute" && theirs.complete !== undefined ? responseProblems(id, ours, theirs.complete) : []]
      return problems.length === 0 ? [] : [{ id, document, variables, problems }]
    })
    expect(found).toEqual([])
    // These use the directives. Without them this test says nothing that the one without parts does not say.
    const divided = Object.entries(outcomes).filter(([, { payloads }]) => payloads !== undefined)
    expect(divided.length).toBeGreaterThan(200)
    for (const [id] of divided) expect(library.outcomes[id]).toMatchObject({ phase: "execute" })
  })

  /** The responses that the library gives in parts, when it is asked for those. */
  const dividedByLibrary = () =>
    generated.flatMap((input) => {
      const [divided, complete] = [library.outcomes[input.id]?.divided, outcomes[input.id]?.completeInParts ?? outcomes[input.id]?.complete]
      return divided === undefined || complete === undefined ? [] : [{ input, divided, complete }]
    })

  it("follow the protocol and give what is possible with the library, when it may send parts", () => {
    const all = dividedByLibrary()
    expect(all.filter(({ divided }) => divided.payloads !== undefined).length).toBeGreaterThan(150)
    const found = all.flatMap(({ complete, divided, input: { document, id, variables } }) => {
      const problems = responseProblems(id, divided, complete)
      return problems.length === 0 ? [] : [{ id, document, variables, problems }]
    })
    expect(found).toEqual([])
  })

  it("are divided by the library as by GraphQL.js, when both act on the same directives", () => {
    const all = dividedByLibrary()
    const comparable = all.filter(({ divided }) => !divided.isMixed)
    // Nothing compares these with GraphQL.js.
    expect(all.length - comparable.length).toBeLessThan(5)
    const payloads = comparable.flatMap(({ divided }) => divided.payloads === undefined ? [] : [JSON.stringify(divided.payloads)])
    expect(payloads.length).toBeGreaterThan(150)
    // Fields deeper than the place of their part.
    expect(payloads.filter((one) => one.includes(`"subPath"`)).length).toBeGreaterThan(10)
    const streams = comparable.flatMap(({ divided, input: { id } }) => divided.payloads === undefined ? [] : mergePayloads(id, divided.payloads).merged.parts.filter(({ kind }) => kind === "stream"))
    // The library may ignore some of them, but not more than it has to.
    expect(streams.length).toBeGreaterThan(90)
    expect(streams.filter(({ errors, first = 0 }) => errors === undefined && first > 0).length).toBeGreaterThan(10)
    expect(streams.filter(({ errors }) => errors !== undefined).length).toBeGreaterThan(2)
    // A negative number of items, which is an error that `execute` does not give.
    expect(comparable.filter(({ input: { id } }) => outcomes[id]?.completeInParts !== undefined).length).toBeGreaterThan(5)
    const { compared, explained, problems } = compareParts(generated, library)
    expect(compared).toBe(comparable.length)
    expect(problems).toEqual({})
    // In the first two, a part that brings nothing is only there for one of them. In the last, a field that two parts share comes with the other one.
    expect(explained).toEqual(["generated.1.879", "generated.1.1874", "generated.1.1949"])
  })

  it("run with the directives of the library only when their declaration is the one of the proposal", () => {
    const { outcomes: found } = runNative(["on FRAGMENT_SPREAD | INLINE_FRAGMENT", "on INLINE_FRAGMENT"].map((places) => ({
      id: places,
      schema: `directive @defer(if: Boolean! = true, label: String) ${places} type Query { one: Int }`,
      root: { one: 1 },
      document: "{ __typename ... @defer { one } }"
    })))
    expect(Object.values(found)).toMatchObject([{ phase: "execute", data: { __typename: "Query", one: 1 } }, { phase: "schema" }])
  })

  it("reach both kinds of parts, that arrive and that fail, inside each other and in more than two payloads", () => {
    const divided = Object.entries(outcomes).flatMap(([id, { payloads }]) => payloads === undefined ? [] : [{ payloads, parts: mergePayloads(id, payloads).merged.parts }])
    const count = (isWanted: (one: typeof divided[number]) => boolean) => divided.filter(isWanted).length
    for (const kind of ["defer", "stream"]) {
      expect(count(({ parts }) => parts.some((part) => part.kind === kind && part.errors === undefined))).toBeGreaterThan(50)
      expect(count(({ parts }) => parts.some((part) => part.kind === kind && part.errors !== undefined))).toBeGreaterThan(4)
    }
    expect(count(({ parts }) => parts.some(({ label }) => label !== undefined))).toBeGreaterThan(50)
    // A part inside another one, and fields deeper than the place of their part.
    expect(count(({ payloads }) => JSON.stringify(payloads.slice(1)).includes(`"pending"`))).toBeGreaterThan(50)
    expect(count(({ payloads }) => JSON.stringify(payloads).includes(`"subPath"`))).toBeGreaterThan(10)
    expect(count(({ payloads }) => payloads.length > 2)).toBeGreaterThan(25)
  })
})

describe("a @defer below a field that two parts share", () => {
  const input = {
    id: "shared",
    schema: `${incremental} type Query { user: User } type User { id: ID name: String! best: User }`,
    root: { user: { id: "1", name: { $error: "It failed" }, best: { id: "2" } } },
    document: `{ user { ... @defer(label: "one") { name ...F } ... @defer(label: "two") { ...F } } }
      fragment F on User { best { ...G @defer(label: "inner") } }
      fragment G on User { id }`
  }
  const mergedOf = (outcome: Outcome | undefined) => {
    const { merged: whole, problems } = mergePayloads(input.id, outcome?.payloads ?? [])
    expect(problems).toEqual([])
    return { data: whole.data, parts: whole.parts.map(({ errors, label }) => [label, errors === undefined ? "arrived" : "failed"]) }
  }

  // The proposal collects the fields below "best" for each part, so the inner one also belongs to "two".
  it("arrives with the library when one of these fails", () => {
    expect(mergedOf(runNative([input]).outcomes[input.id]?.divided)).toEqual({
      data: { user: { best: { id: "2" } } },
      parts: [["one", "failed"], ["two", "arrived"], ["inner", "arrived"]]
    })
    // So they divide it differently, and the document explains why.
    expect(compareParts([input], runNative([input]))).toEqual({ compared: 1, mixed: [], explained: ["shared"], problems: {} })
  })

  // When this fails, GraphQL.js has changed. If it then gives the same as the library, `partDifferences` no longer has to name this.
  it("is lost by GraphQL.js 17.2.0, which gives it to the first one only", () => {
    expect(mergedOf(runReference([input]).outcomes[input.id])).toEqual({
      data: { user: { best: {} } },
      parts: [["one", "failed"], ["two", "arrived"]]
    })
  })
})

describe("harness only: a response that GraphQL.js divides differently", () => {
  const schema = `${incremental} type Query { user: User } type User { id: ID name: String! best: User friends: [User!] }`
  const plain: EngineInput = {
    id: "plain",
    schema,
    root: { user: { id: "1", name: "Ada", best: { id: "2" }, friends: [{ id: "3" }, { id: "4" }] } },
    document: `{ user { friends @stream(initialCount: 1) { id } ... @defer(label: "a") { id name } ... @defer(label: "b") { id best { id } } } }`
  }
  const nested: EngineInput = {
    id: "nested",
    schema,
    root: { user: { id: "1", name: { $error: "It failed" }, best: { id: "2" } } },
    document: `{ user { ... @defer(label: "a") { name ...F } ... @defer(label: "b") { ...F } } }
      fragment F on User { best { ... @defer(label: "inner") { id } } }`
  }
  const below: EngineInput = { ...nested, id: "below", document: `{ user { ... @defer(label: "a") { name ... @defer(label: "inner") { id } } } }` }
  const unnamed: EngineInput = { ...plain, id: "unnamed", document: "{ user { ... @defer { id name } ... @defer { id } } }" }
  /** Alone, the first one has all of `best`, which becomes null. With the second one it only has `name`, and fails. */
  const shared: EngineInput = {
    ...nested,
    id: "shared",
    root: { user: { best: { id: "2", name: { $error: "It failed" } } } },
    document: `{ user { ... @defer(label: "a") { best { name ... @defer(label: "inner") { id } } } ... @defer(label: "b") { best { id } } } }`
  }
  let outcomes: EngineReport["outcomes"] = {}
  beforeAll(() => {
    outcomes = runReference([plain, nested, below, unnamed, shared].map((input) => ({ ...input, isExplained: true }))).outcomes
  })
  const problemsOf = ({ id }: EngineInput, payloads: ReadonlyArray<Json>) => {
    const theirs = outcomes[id]
    if (theirs?.explanation === undefined) throw new Error(`GraphQL.js did not explain ${id}`)
    // `divisionProblems` is only for a response that follows the protocol.
    expect(mergePayloads(id, payloads).problems).toEqual([])
    return divisionProblems(id, inParts(...payloads), theirs.explanation, theirs)
  }

  const user = ["user"]
  const friends = { pending: { id: "s", path: ["user", "friends"] }, first: [{ id: "3" }], rest: { id: "s", items: [{ id: "4" }] } }
  const a = { id: "a", path: user, label: "a" }
  const b = { id: "b", path: user, label: "b" }
  /** A response to `plain`, with what each part of the user brings. */
  const plainWith = (pending: ReadonlyArray<Json>, brought: Readonly<Record<string, Json>>): ReadonlyArray<Json> => [
    { data: { user: { friends: friends.first } }, pending: [friends.pending, ...pending], hasNext: true },
    { incremental: [friends.rest, ...Object.entries(brought).map(([id, data]) => ({ id, data }))], completed: [{ id: "s" }, ...Object.keys(brought).map((id) => ({ id }))], hasNext: false }
  ]

  it.each<readonly [string, () => ReadonlyArray<Json>]>([
    ["the first part", () => plainWith([a, b], { a: { id: "1", name: "Ada" }, b: { best: { id: "2" } } })],
    ["the second part", () => plainWith([a, b], { a: { name: "Ada" }, b: { id: "1", best: { id: "2" } } })]
  ])("is right when %s brings the field that both ask for", (_name, payloads) => {
    expect(problemsOf(plain, payloads())).toEqual([])
  })

  it.each<readonly [string, () => ReadonlyArray<Json>, ReadonlyArray<string>]>([
    ["a part brings a field of the other one", () => plainWith([a, b], { a: { id: "1", name: "Ada", best: { id: "2" } }, b: {} }), [
      `parts: no @defer asks for [["user"],"a","arrived",[["user","id"],["user","name"],["user","best"],["user","best","id"]]]`,
      `parts: the @defer at 53 is not announced for ["user"]`
    ]],
    ["a part has another label", () => plainWith([a, { ...b, label: "c" }], { a: { id: "1", name: "Ada" }, b: { best: { id: "2" } } }), [
      `parts: no @defer asks for [["user"],"c","arrived",[["user","best"],["user","best","id"]]]`,
      `parts: the @defer at 88 is not announced for ["user"]`
    ]],
    ["a part has another place", () => plainWith([a, { ...b, path: [] }], { a: { id: "1", name: "Ada" }, b: {} }).map((payload, index) => index === 0 ? payload : {
      incremental: [friends.rest, { id: "a", data: { id: "1", name: "Ada" } }, { id: "b", subPath: user, data: { best: { id: "2" } } }], completed: [{ id: "s" }, { id: "a" }, { id: "b" }], hasNext: false
    }), [
      `parts: no @defer asks for [[],"b","arrived",[["user","best"],["user","best","id"]]]`,
      `parts: the @defer at 88 is not announced for ["user"]`
    ]],
    ["a part is not announced, and its fields never come", () => plainWith([a], { a: { id: "1", name: "Ada" } }), [`parts: the @defer at 88 is not announced for ["user"]`]],
    ["a part fails without a reason", () => plainWith([a, b], { a: { id: "1", name: "Ada" } }).map((payload, index) => index === 0 ? payload : {
      incremental: [friends.rest, { id: "a", data: { id: "1", name: "Ada" } }], completed: [{ id: "s" }, { id: "a" }, { id: "b", errors: [thrownAt("user", "best")] }], hasNext: false
    }), [
      `parts: no @defer asks for [["user"],"b","failed",[]]`,
      `parts: the @defer at 88 is not announced for ["user"]`
    ]],
    ["a list starts with fewer items than the document asks for", () => plainWith([a, b], { a: { id: "1", name: "Ada" }, b: { best: { id: "2" } } }).map((_payload, index) => index === 0 ? {
      data: { user: { friends: [] } }, pending: [friends.pending, a, b], hasNext: true
    } : {
      incremental: [{ id: "s", items: [{ id: "3" }, { id: "4" }] }, { id: "a", data: { id: "1", name: "Ada" } }, { id: "b", data: { best: { id: "2" } } }], completed: [{ id: "s" }, { id: "a" }, { id: "b" }], hasNext: false
    }), [`parts: ["user","friends"] has 0 first items instead of 1`]]
  ])("is wrong when %s", (_name, payloads, problems) => {
    expect(problemsOf(plain, payloads())).toEqual(problems)
  })

  const inner = { id: "i", path: ["user", "best"], label: "inner" }
  const failed = { id: "a", errors: [thrownAt("user", "name")] }
  it("is right when a part inside two others comes once, after the one that arrives", () => {
    expect(problemsOf(nested, [
      { data: { user: {} }, pending: [a, b], hasNext: true },
      { pending: [inner], incremental: [{ id: "b", data: { best: {} } }, { id: "i", data: { id: "2" } }], completed: [failed, { id: "b" }, { id: "i" }], hasNext: false }
    ])).toEqual([])
  })

  it("is right when a part is not announced because the one around it fails", () => {
    expect(problemsOf(below, [
      { data: { user: {} }, pending: [a], hasNext: true },
      { completed: [failed], hasNext: false }
    ])).toEqual([])
  })

  it.each([["the first", ["x", "y"]], ["the second", ["y", "x"]]])("is right when two parts without a label differ in their fields, and %s has more of them", (_name, [more = "", less = ""]) => {
    expect(problemsOf(unnamed, [
      { data: { user: {} }, pending: [{ id: "x", path: user }, { id: "y", path: user }], hasNext: true },
      { incremental: [{ id: more, data: { name: "Ada" } }, { id: less, data: { id: "1" } }], completed: [{ id: "x" }, { id: "y" }], hasNext: false }
    ])).toEqual([])
  })

  it("is right when a part fails as it does with GraphQL.js, although it would arrive without the other one", () => {
    expect(problemsOf(shared, [
      { data: { user: {} }, pending: [a, b], hasNext: true },
      { incremental: [{ id: "b", data: { best: { id: "2" } } }], completed: [{ id: "a", errors: [thrownAt("user", "best", "name")] }, { id: "b" }], hasNext: false }
    ])).toEqual([])
  })

  it("is wrong when a part inside one that arrives is lost", () => {
    expect(problemsOf(nested, [
      { data: { user: {} }, pending: [a, b], hasNext: true },
      { incremental: [{ id: "b", data: { best: {} } }], completed: [failed, { id: "b" }], hasNext: false }
    ])).toEqual([`parts: the @defer at 120 is not announced for ["user","best"]`])
  })

  it("is wrong when a part arrives although one of its fields fails", () => {
    expect(problemsOf(nested, [
      { data: { user: {} }, pending: [a, b], hasNext: true },
      { pending: [inner], incremental: [{ id: "b", data: { best: {} } }, { id: "i", data: { id: "2" } }], completed: [{ id: "a" }, { id: "b" }, { id: "i" }], hasNext: false }
    ])).toEqual([`parts: the @defer at 13 is not announced for ["user"]`])
  })
})

/** What is wrong with the responses of the library when the explanation has to judge them, also those that both engines divide alike. */
const explainedProblems = (requests: ReadonlyArray<EngineInput>): ReadonlyArray<string> => {
  const library = runNative(requests).outcomes
  const reference = runReference(requests.map((request) => ({ ...request, acted: library[request.id]?.divided?.acted ?? [], isExplained: true }))).outcomes
  return requests.flatMap(({ id }) => {
    const [divided, theirs] = [library[id]?.divided, reference[id]]
    if (divided?.payloads === undefined || theirs?.explanation === undefined) throw new Error(`Nothing explains ${id}`)
    return divisionProblems(id, divided, theirs.explanation, theirs)
  })
}

describe("harness only: the comparison of many responses in parts", () => {
  const input = {
    id: "one",
    schema: `${incremental} type Query { one: Int two: [Int] }`,
    root: { one: 1, two: [1, 2] },
    document: "{ two @stream ... @defer { one } }"
  }
  const whole: Outcome = { phase: "execute", data: { two: [1, 2], one: 1 }, errors: [], calls: ["Query.two", "Query.one"], origins: [[], []] }

  it.each<readonly [string, string, ReadonlyArray<string>]>([
    ["a @defer", input.document, ["parts: the library sends one result, and GraphQL.js sends parts"]],
    ["the only @stream", "{ two @stream one }", ["parts: the library sends one result, and GraphQL.js sends parts"]],
    ["nothing", "{ two one }", []]
  ])("finds that the library ignored %s", (_name, document, problems) => {
    expect(compareParts([{ ...input, document }], { outcomes: { one: whole } })).toEqual({ compared: 0, mixed: [], explained: [], problems: problems.length === 0 ? {} : { one: problems } })
  })

  it("has nothing against a fragment that is used twice, beside parts that share a field", () => {
    const requests = [
      `...F ...F @defer(label: "copy") ... @defer { id }`,
      `...F @defer(label: "copy") ...F ... @defer { id }`,
      `... @defer { id } ...F @defer(label: "copy") ...F`,
      // The last part brings nothing, because the one before it has the same field.
      `...G ...G @defer(label: "copy") ... @defer(label: "first") { id } ... @defer { id }`
    ].map((selections, index) => ({
      id: `${index}`,
      schema: `${incremental} type Query { user: User } type User { id: ID name: String }`,
      root: { user: { id: "1", name: "Ada" } },
      document: `{ user { ${selections} } } ${selections.includes("G") ? "fragment G on User { ... @defer { name } }" : "fragment F on User { ... @defer { id name } }"}`
    }))
    expect(compareParts(requests, runNative(requests))).toEqual({ compared: 4, mixed: [], explained: [], problems: {} })
    expect(explainedProblems(requests)).toEqual([])
  })

  it.each([
    ["makes the object null", "id @include(if: $wrong)"],
    ["is in a fragment that is skipped", "... @skip(if: true) { id @include(if: $wrong) }"]
  ])("has nothing against a part for an object, when a wrong condition in another part %s", (_name, selections) => {
    const request = {
      id: "one",
      schema: `${incremental} type Query { user: User } type User { id: ID name: String }`,
      root: { user: { id: "1", name: "Ada" } },
      document: `query ($wrong: Boolean = true) { user { ... @defer(label: "condition") { ${selections} } ... @defer { name } } again: user { ... @defer { name } } }`,
      variables: { wrong: null }
    }
    expect(compareParts([request], runNative([request]))).toEqual({ compared: 1, mixed: [], explained: [], problems: {} })
    expect(explainedProblems([request])).toEqual([])
  })

  it("finds a part that the library loses, although the same directive is also inside a part that fails", () => {
    const request = {
      id: "one",
      schema: `${incremental} type Query { user: User } type User { id: ID name: String! best: ID }`,
      root: { user: { id: "1", best: "2", name: { $error: "It failed" } } },
      document: `{ user { ... @defer(label: "first") { name ...F } ... @defer(label: "second") { best ...F } } } fragment F on User { ... @defer(label: "inner") { id } }`
    }
    const { one } = runNative([request]).outcomes
    if (one?.divided === undefined) throw new Error("The library sent no parts")
    expect(compareParts([request], { outcomes: { one } }).problems).toEqual({})
    const payloads = [
      { data: { user: {} }, pending: [{ id: "0", path: ["user"], label: "first" }, { id: "1", path: ["user"], label: "second" }], hasNext: true },
      { incremental: [{ id: "1", data: { best: "2" } }], completed: [{ id: "0", errors: [{ message: "It failed", path: ["user", "name"], locations: [{ line: 1, column: 39 }] }] }, { id: "1" }], hasNext: false }
    ]
    expect(compareParts([request], { outcomes: { one: { ...one, divided: { ...one.divided, payloads } } } }).problems["one"]).toContain(`parts: the @defer at 121 is not announced for ["user"]`)
  })

  it.each<readonly [string, string, ReadonlyArray<Json>, string]>([
    ["of the one beside it", `{ user { ... @defer(label: "a") { id name } ... @defer(label: "b") { id best } } }`, [
      { data: { user: {} }, pending: [{ id: "0", path: ["user"], label: "a" }, { id: "1", path: ["user"], label: "b" }], hasNext: true },
      { incremental: [{ id: "0", data: { id: "1", name: "Ada", best: "2" } }], completed: [{ id: "0" }, { id: "1" }], hasNext: false }
    ], `parts: no @defer asks for [["user"],"a","arrived",[["user","id"],["user","name"],["user","best"]]]`],
    ["of the one inside it", `{ user { ... @defer(label: "a") { name ... @defer(label: "b") { id } } } }`, [
      { data: { user: {} }, pending: [{ id: "0", path: ["user"], label: "a" }], hasNext: true },
      { pending: [{ id: "1", path: ["user"], label: "b" }], incremental: [{ id: "0", data: { id: "1", name: "Ada" } }], completed: [{ id: "0" }, { id: "1" }], hasNext: false }
    ], `parts: no @defer asks for [["user"],"a","arrived",[["user","id"],["user","name"]]]`]
  ])("finds a part that brings the fields %s, which then brings nothing", (_name, document, payloads, problem) => {
    const request = { id: "one", schema: `${incremental} type Query { user: User } type User { id: ID name: String best: ID }`, root: { user: { id: "1", name: "Ada", best: "2" } }, document }
    const { one } = runNative([request]).outcomes
    if (one?.divided === undefined) throw new Error("The library sent no parts")
    expect(compareParts([request], { outcomes: { one } }).problems).toEqual({})
    expect(compareParts([request], { outcomes: { one: { ...one, divided: { ...one.divided, payloads } } } }).problems["one"]).toContain(problem)
  })

  it("finds a label that the document does not have, also when its part brings nothing", () => {
    const { one } = runNative([input]).outcomes
    if (one?.divided === undefined) throw new Error("The library sent no parts")
    const payloads = [
      { data: { two: [] }, pending: [{ id: "0", path: ["two"] }, { id: "1", path: [] }, { id: "2", path: [], label: "other" }], hasNext: true },
      { incremental: [{ id: "0", items: [1, 2] }, { id: "1", data: { one: 1 } }], completed: [{ id: "0" }, { id: "1" }, { id: "2" }], hasNext: false }
    ]
    expect(compareParts([input], { outcomes: { one: { ...one, divided: { ...one.divided, payloads } } } }).problems).toEqual({ one: ["parts: no directive has the label other"] })
  })

  it.each([["escapes", "\\u0007"], ["the character itself", "\u0007"]])("knows a label with a control character that the document writes with %s", (_name, written) => {
    const request = { ...input, document: `{ two ... @defer(label: "${written}first") { one } }` }
    const library = runNative([request])
    expect(mergePayloads("one", library.outcomes["one"]?.divided?.payloads ?? []).merged.parts).toMatchObject([{ label: "\u0007first" }])
    expect(compareParts([request], library).problems).toEqual({})
  })

  // The proposal remembers the directive of a fragment, and not the part around it. So only the first part has the inner one.
  it("has nothing against the loss of a part that the proposal itself gives to a part that fails", () => {
    const request = {
      id: "one",
      schema: `${incremental} type Query { user: User } type User { id: ID name: String! }`,
      root: { user: { id: "1", name: { $error: "It failed" } } },
      document: `{ user { ... @defer(label: "first") { name ...F } ... @defer(label: "second") { ...F } } }
        fragment F on User { ...G @defer(label: "inner") }
        fragment G on User { id }`
    }
    const { one } = runNative([request]).outcomes
    expect(mergePayloads("one", one?.divided?.payloads ?? []).merged).toMatchObject({ data: { user: {} }, parts: [{ label: "first" }] })
    expect(compareParts([request], { outcomes: { one: one ?? whole } })).toEqual({ compared: 1, mixed: [], explained: [], problems: {} })
  })

  it.each<readonly [string, string, ReadonlyArray<Json>]>([
    ["a part that fails after it brought a list that it shares, and the lost part inside it", `{ user { ... @defer(label: "a") { friends { name } ... @defer(label: "inner") { id } } ... @defer(label: "b") { friends { id } } } }`, [
      { data: { user: {} }, pending: [{ id: "0", path: ["user"], label: "a" }, { id: "1", path: ["user"], label: "b" }], hasNext: true },
      { incremental: [{ id: "0", data: { friends: [{}] } }, { id: "1", subPath: ["friends", 0], data: { id: "2" } }], completed: [{ id: "1" }, { id: "0", errors: [{ message: "It failed", path: ["user", "friends", 0, "name"], locations: [{ line: 1, column: 45 }] }] }], hasNext: false }
    ]],
    ["a part whose fields a later part asks for in the same way", `{ user { ... @defer(label: "outer") { best { id } ... @defer { id } } ... @defer { id } } }`, [
      { data: { user: {} }, pending: [{ id: "0", path: ["user"], label: "outer" }, { id: "1", path: ["user"] }], hasNext: true },
      { incremental: [{ id: "1", data: { id: "1" } }], completed: [{ id: "1" }], hasNext: true },
      { incremental: [{ id: "0", data: { best: null } }], completed: [{ id: "0" }], hasNext: false }
    ]]
  ])("has nothing against %s", (_name, document, payloads) => {
    const request = {
      id: "one",
      schema: `${incremental} type Query { user: User } type User { id: ID name: String! best: User friends: [User] }`,
      root: { user: { id: "1", best: null, friends: [{ id: "2", name: { $error: "It failed" } }] } },
      document
    }
    const { one } = runNative([request]).outcomes
    if (one?.divided === undefined) throw new Error("The library sent no parts")
    expect(compareParts([request], { outcomes: { one: { ...one, divided: { ...one.divided, payloads } } } })).toEqual({ compared: 1, mixed: [], explained: ["one"], problems: {} })
  })

  it("finds a part without a label that fails for no reason, beside one that has to fail", () => {
    const request = {
      id: "one",
      schema: `${incremental} type Query { user: User } type User { id: ID name: String bad: String! }`,
      root: { user: { id: "1", name: "Ada", bad: { $error: "It failed" } } },
      document: "{ user { id ... @defer { bad } ... @defer { name } } }"
    }
    const { one } = runNative([request]).outcomes
    if (one?.divided === undefined) throw new Error("The library sent no parts")
    const errors = [{ message: "It failed", path: ["user", "bad"], locations: [{ line: 1, column: 26 }] }]
    const payloads = [
      { data: { user: { id: "1" } }, pending: [{ id: "0", path: ["user"] }, { id: "1", path: ["user"] }], hasNext: true },
      { completed: [{ id: "0", errors }, { id: "1", errors }], hasNext: false }
    ]
    expect(compareParts([request], { outcomes: { one: { ...one, divided: { ...one.divided, payloads } } } }).problems["one"]).toContain(`parts: no @defer asks for [["user"],null,"failed",[]]`)
  })

  it("has nothing against a request that can need more work than the library allows by itself", () => {
    const request = {
      id: "one",
      schema: `${incremental} type Query { users: [User] } type User { id: ID friends: [User] }`,
      root: { users: [] },
      document: "{ users { friends { friends { friends { friends { friends { id } } } } } } }"
    }
    expect(compareParts([request], runNative([request]))).toEqual({ compared: 0, mixed: [], explained: [], problems: {} })
  })

  it("finds a request that the library refuses, and one that it did not run", () => {
    expect(compareParts([input], { outcomes: {}, refused: { one: "Not today" } }).problems).toEqual({ one: ["refused: Not today"] })
    expect(() => compareParts([input], { outcomes: {} })).toThrow("The library did not run one")
  })

  it("finds another complete result, and another phase", () => {
    expect(compareParts([{ ...input, document: "{ two one }" }], { outcomes: { one: { ...whole, data: { two: [1, 2], one: 2 } } } }).problems).toEqual({ one: [`data: {"two":[1,2],"one":2} has to be {"two":[1,2],"one":1}`] })
    expect(compareParts([{ ...input, document: "{ two one }" }], { outcomes: { one: { phase: "validate", errors: [], calls: [] } } }).problems).toEqual({ one: ["phase: execute and validate"] })
  })
})

describe("harness only: the payloads of one response", () => {
  const first = {
    data: { user: { id: "1", friends: [{ name: "Bo" }] } },
    pending: [{ id: "0", path: ["user"], label: "more" }, { id: "1", path: ["user", "friends"] }],
    hasNext: true
  }
  const deferred = { id: "0", data: { name: "Ada" } }
  const streamed = { id: "1", items: [{ name: "Cy" }] }
  const last = {
    incremental: [deferred, streamed],
    completed: [{ id: "0" }, { id: "1" }],
    hasNext: false
  }

  it("are put together without changing them", () => {
    const named = { pending: [{ id: "2", path: ["user", "friends", 1] }], incremental: [{ id: "2", data: { id: "3" } }], completed: [{ id: "2" }], hasNext: false }
    const payloads = [first, { ...last, hasNext: true }, named]
    const before = structuredClone(payloads)
    expect(mergePayloads("one", payloads)).toEqual({
      merged: {
        data: { user: { id: "1", name: "Ada", friends: [{ name: "Bo" }, { name: "Cy", id: "3" }] } },
        errors: [],
        parts: [{ kind: "defer", path: ["user"], label: "more" }, { kind: "stream", path: ["user", "friends"], first: 1 }, { kind: "defer", path: ["user", "friends", 1] }],
        start: { user: { id: "1", friends: [{ name: "Bo" }] } }
      },
      problems: []
    })
    expect(payloads).toEqual(before)
  })

  it("can announce a part in what they bring, and add fields below the place of a part", () => {
    const payloads = [
      { data: { a: { b: {} } }, pending: [{ id: "x", path: [] }], hasNext: true },
      { pending: [{ id: "y", path: ["a", "c"] }], incremental: [{ id: "x", subPath: ["a"], data: { c: [] } }], completed: [{ id: "x" }], hasNext: true },
      { incremental: [{ id: "y", items: [1] }], hasNext: true },
      { completed: [{ id: "y" }], hasNext: false }
    ]
    expect(mergePayloads("one", payloads)).toEqual({
      merged: { data: { a: { b: {}, c: [1] } }, errors: [], parts: [{ kind: "defer", path: [] }, { kind: "stream", path: ["a", "c"], first: 0 }], start: { a: { b: {} } } },
      problems: []
    })
  })

  it("can bring no items, and can be the only one", () => {
    const only = { ...first, incremental: [deferred, { id: "1", items: [] }], completed: last.completed, hasNext: false }
    const { merged: whole, problems } = mergePayloads("one", [only])
    expect(problems).toEqual([])
    expect(whole.data).toEqual({ user: { id: "1", name: "Ada", friends: [{ name: "Bo" }] } })
  })

  it("say how many items came first, also when more come in the payload that announces them", () => {
    const payloads = [
      { data: { a: {} }, pending: [{ id: "x", path: ["a"] }], hasNext: true },
      { pending: [{ id: "y", path: ["a", "list"] }], incremental: [{ id: "x", data: { list: [1] } }, { id: "y", items: [2] }, { id: "y", items: [3] }], completed: [{ id: "x" }, { id: "y" }], hasNext: false }
    ]
    const { merged: whole, problems } = mergePayloads("one", payloads)
    expect(problems).toEqual([])
    expect(whole.data).toEqual({ a: { list: [1, 2, 3] } })
    expect(whole.parts[1]).toEqual({ kind: "stream", path: ["a", "list"], first: 1 })
  })

  it("keep the errors of values apart from those of a part that did not arrive", () => {
    const payloads = [
      { ...first, errors: [thrownAt("first")] },
      { ...last, incremental: [{ ...deferred, errors: [thrownAt("user", "name")] }], completed: [{ id: "0" }, { id: "1", errors: [thrownAt("user", "friends", 1)] }] }
    ]
    const { merged: whole, problems } = mergePayloads("one", payloads)
    expect(problems).toEqual([])
    expect(whole.errors).toEqual([at("first"), at("user", "name")])
    expect(whole.parts[1]).toEqual({ kind: "stream", path: ["user", "friends"], first: 1, errors: [at("user", "friends", 1)] })
  })

  it.each<readonly [string, ReadonlyArray<Json>, ReadonlyArray<string>]>([
    ["a payload that is no object", [first, null, last], ["payload 2: is not an object"]],
    ["an unknown key", [{ ...first, path: [] }, last], ["payload 1: it has the key path"]],
    ["data after the first payload", [first, { ...last, data: {} }], ["payload 2: it has the key data"]],
    ["no data at the start", [{ ...first, data: null }, { completed: last.completed, hasNext: false }], [
      "payload 1: has no data that parts can be added to",
      `payload 1: "0" is for ["user"], which is not an object or a list`,
      `payload 1: "1" is for ["user","friends"], which is not an object or a list`
    ]],
    ["no part at the start", [{ data: {}, hasNext: false }], ["payload 1: announces no part"]],
    ["an end that is not the last payload", [{ ...first, hasNext: false }, last], ["payload 1: hasNext is false"]],
    ["a last payload that is not the end", [first, { ...last, hasNext: true }], ["payload 2: hasNext is true"]],
    ["an empty list", [first, { ...last, pending: [] }], ["payload 2: pending is not a list with entries"]],
    ["something else than a list", [first, { ...last, pending: {} }], ["payload 2: pending is not a list with entries"]],
    ["an entry without an identifier", [first, { ...last, completed: [...last.completed, {}] }], ["payload 2: completed has an entry without an id"]],
    ["a part that nothing announced", [first, { ...last, incremental: [deferred, streamed, { id: "2", data: {} }] }], [`payload 2: nothing has announced "2"`]],
    ["a part that is announced twice", [first, { ...last, pending: [{ id: "0", path: ["user"] }] }], [`payload 2: "0" is announced twice`]],
    ["a part without a place", [{ ...first, pending: [...first.pending, { id: "2" }] }, last], [`payload 1: "2" has no valid path and label`]],
    ["a label that is null", [{ ...first, pending: [...first.pending, { id: "2", path: [], label: null }] }, last], [`payload 1: "2" has no valid path and label`]],
    ["a part for a value without fields", [{ ...first, pending: [...first.pending, { id: "2", path: ["user", "id"] }] }, { ...last, completed: [...last.completed, { id: "2" }] }], [`payload 1: "2" is for ["user","id"], which is not an object or a list`]],
    ["a part that is completed twice", [first, { ...last, completed: [...last.completed, { id: "0" }] }], [`payload 2: "0" was completed before`]],
    ["a part that is never completed", [first, { ...last, completed: [{ id: "0" }] }], [`nothing has completed "1"`]],
    ["more of a part after its end", [first, { ...last, hasNext: true }, { incremental: [{ id: "1", items: [1] }], hasNext: false }], [`payload 3: "1" was completed before`]],
    ["fields that come twice", [first, { ...last, incremental: [deferred, streamed, { id: "0", data: { name: "Ada" } }] }], [`payload 2: ["user","name"] comes twice`]],
    ["fields for a place that is not there", [first, { ...last, incremental: [{ ...deferred, subPath: ["best"] }] }], [`payload 2: "0" has no fields, or ["user","best"] is not an object that they can be added to`]],
    ["an entry with no fields", [first, { ...last, incremental: [{ id: "0" }] }], [`payload 2: "0" has no fields, or ["user"] is not an object that they can be added to`]],
    ["a subPath that is no path", [first, { ...last, incremental: [{ ...deferred, subPath: "best" }] }], [`payload 2: "0" has a subPath that is no path`]],
    ["items for an object", [first, { ...last, incremental: [{ id: "0", items: [1] }] }], [`payload 2: "0" has items, and ["user"] is not a list that they can be added to`]],
    ["items that are no list", [first, { ...last, incremental: [{ id: "1", items: null }] }], [`payload 2: "1" has items, and ["user","friends"] is not a list that they can be added to`]],
    ["fields for an item of a stream", [first, { ...last, incremental: [{ id: "1", subPath: [0], data: { id: "2" } }] }], [`payload 2: "1" has fields, and is for a list`]],
    ["extensions in an entry", [first, { ...last, incremental: [{ ...deferred, extensions: {} }] }], ["payload 2: incremental has the key extensions"]],
    ["nothing at all", [], ["there are no payloads"]],
    ["a label where a part gets its value", [first, { ...last, incremental: [{ ...deferred, label: "more" }] }], ["payload 2: incremental has the key label"]],
    ["both items and fields", [first, { ...last, incremental: [{ ...streamed, data: {} }] }], ["payload 2: incremental has the key data"]]
  ])("are refused with %s", (_name, payloads, expected) => {
    expect(mergePayloads("one", payloads).problems).toEqual(expected)
  })
})

describe("harness only: a response in parts is compared with what is possible", () => {
  const user = ["user"]
  const friends = ["user", "friends"]
  const [name, friend, key] = [at("user", "name"), at("user", "friends", 1, "name"), at("user", "best", "key")]
  /** `name` can be null. The friends and their names cannot, and neither can `key`. */
  const complete: Complete = {
    data: { user: { id: "1", name: null, friends: [{ name: "Bo" }, { name: null }, { name: "Cy" }], best: { key: null } } },
    needsError: [],
    calls: [{ call: "Query.user", path: user }],
    errors: [{ ...name, nulls: ["user", "name"] }, { ...friend, nulls: friends }, { ...key, nulls: ["user", "best"] }]
  }
  const outcome: Outcome = { phase: "execute", errors: [], calls: ["Query.user"], origins: [[]] }
  const stream = { kind: "stream", path: friends, errors: [friend] } as const
  const best = { kind: "defer", path: ["user", "best"], errors: [key] } as const
  /** The stream fails at its second item, and the part of `best` at its key. */
  const right = {
    data: { user: { id: "1", name: null, friends: [{ name: "Bo" }], best: {} } },
    errors: [name],
    parts: [stream, best]
  } satisfies Merged
  const withUser = (fields: { readonly [key: string]: Json }): Merged => ({ ...right, data: { user: { ...right.data.user, ...fields } } })

  it("allows a part that fails, and a null that an error makes", () => {
    expect(incrementalProblems(right, outcome, complete)).toEqual([])
    expect(incrementalProblems({ data: { user: { ...right.data.user, friends: null, best: null } }, errors: [name, friend, key], parts: [] }, outcome, complete)).toEqual([])
  })

  it("allows an error for a null inside one that another error makes", () => {
    const pet = at("user", "best", "pet")
    const possible: Complete = { ...complete, data: { user: { best: { key: null, pet: null } } }, errors: [{ ...key, nulls: ["user", "best"] }, { ...pet, nulls: pet.path }] }
    expect(incrementalProblems({ data: { user: { best: null } }, errors: [pet, key], parts: [] }, outcome, possible)).toEqual([])
  })

  it("allows a stream that loses the items that came together with the one that failed", () => {
    expect(incrementalProblems(withUser({ friends: [] }), outcome, complete)).toEqual([])
  })

  it("allows a location that comes twice, for a fragment that is used twice", () => {
    const twice = { ...name, locations: [...name.locations, ...name.locations] }
    expect(incrementalProblems({ ...right, errors: [twice] }, outcome, complete)).toEqual([])
    const data = { user: { id: "1", name: null } }
    const atOnce: Complete = { ...complete, data, needsError: [["user", "name"]], errors: [{ ...name, nulls: ["user", "name"] }] }
    expect(responseProblems("one", { ...outcome, data, errors: [twice] }, atOnce)).toEqual([])
    expect(responseProblems("one", { ...outcome, data, errors: [] }, atOnce)).toEqual([`errors: none of them makes ["user","name"] null`, `errors: ["user","name"] is missing`])
  })

  const { best: _best, ...withoutBest } = right.data.user
  const { id: _id, ...withoutId } = right.data.user
  it.each<readonly [string, Merged, ReadonlyArray<string>]>([
    ["an error that is not possible", { ...right, errors: [name, at("user", "id")] }, [`errors: ${JSON.stringify(at("user", "id"))} is not possible`]],
    ["an error at another location", { ...right, errors: [{ ...name, locations: [{ line: 9, column: 9 }] }] }, [
      `errors: {"path":["user","name"],"locations":[{"line":9,"column":9}]} is not possible`,
      `errors: ["user","name"] is missing`
    ]],
    ["two errors at one place", { ...right, errors: [name, name] }, [`errors: one place has two in ${JSON.stringify([name, name])}`]],
    ["a null without its error", { ...right, errors: [] }, [`errors: ["user","name"] is missing`]],
    ["a null that no error makes", withUser({ id: null }), [`data: no error makes ["user","id"] null`]],
    ["another value", withUser({ id: "2" }), [`data: ["user","id"] is "2" instead of "1"`]],
    ["a field that is not selected", withUser({ age: 3 }), [`data: ["user","age"] is not selected`]],
    ["a field that is missing", { ...right, data: { user: withoutBest }, parts: [stream] }, [`data: ["user","best"] is missing`]],
    ["a field that is missing outside the part that failed", { ...right, data: { user: withoutId } }, [`data: ["user","id"] is missing`]],
    ["a field that is missing in an item of a stream that failed", withUser({ friends: [{}] }), [`data: ["user","friends",0,"name"] is missing`]],
    ["items that are missing", { ...right, parts: [best] }, [`data: ["user","friends"] has 1 items of 3`]],
    ["too many items", { ...withUser({ friends: [{ name: "Bo" }, { name: null }, { name: "Cy" }, {}] }), errors: [name], parts: [best] }, [
      `data: ["user","friends"] has 4 items instead of 3`,
      `errors: ["user","friends",1,"name"] is missing`
    ]],
    ["an error that leaves its null out", { ...right, errors: [name, friend] }, [`errors: ["user","friends",1,"name"] does not make ["user","friends"] null`]],
    ["a part that failed without a loss", { ...right, parts: [...right.parts, { kind: "stream", path: ["user", "id"], errors: [] }] }, [`parts: ["user","id"] failed, and nothing of it is missing`]],
    ["a stream that failed while only fields of its items are missing", {
      data: { user: { ...right.data.user, friends: [{}, { name: null }, { name: "Cy" }] } },
      errors: [name],
      parts: [{ ...stream, errors: [] }, { kind: "defer", path: [...friends, 0], errors: [] }, best]
    }, [
      `errors: ["user","friends",1,"name"] is missing`,
      `parts: ["user","friends"] failed, and nothing of it is missing`
    ]],
    ["a part that fails for an error that is not inside it", { ...right, parts: [{ kind: "stream", path: friends, errors: [key] }, best] }, [`parts: ["user","best","key"] cannot make ["user","friends"] fail`]],
    ["a part that fails for an error that a null in it stops", { ...right, data: { user: withoutBest }, parts: [stream, { kind: "defer", path: user, errors: [key] }] }, [`parts: ["user","best","key"] cannot make ["user"] fail`]]
  ])("finds %s", (_name, response, expected) => {
    expect(incrementalProblems(response, outcome, complete)).toEqual(expected)
  })

  it("finds a resolver that did not run, or ran too often", () => {
    for (const calls of [[], ["Query.user", "Query.user"]]) {
      const ran = { ...outcome, calls, origins: calls.map(() => []) }
      expect(incrementalProblems(right, ran, complete)).toEqual([expect.stringMatching(/^calls: .* is not possible$/)])
    }
  })

  it("finds root fields of a mutation that start in another order, and allows that a part of one runs after the next", () => {
    const possible: Complete = {
      data: { a: { id: "1" }, b: { id: "2" } },
      needsError: [],
      calls: [{ call: "Mutation.a", path: ["a"] }, { call: "User.id", path: ["a", "id"] }, { call: "Mutation.b", path: ["b"] }, { call: "User.id", path: ["b", "id"] }],
      errors: []
    }
    const whole: Merged = { data: possible.data, errors: [], parts: [{ kind: "defer", path: ["a"] }] }
    const ran = { ...outcome, calls: ["Mutation.a", "Mutation.b", "User.id", "User.id"], origins: [[], [], [1], [0]] }
    expect(incrementalProblems(whole, ran, possible)).toEqual([])
    expect(incrementalProblems(whole, { ...ran, calls: ["Mutation.b", "Mutation.a", "User.id", "User.id"] }, possible)).toEqual([
      `calls: ["Mutation.b","Mutation.a"] do not start in the order ["Mutation.a","Mutation.b"]`
    ])
    // The part is below the second one, so nothing below the first can wait.
    expect(incrementalProblems({ ...whole, parts: [{ kind: "defer", path: ["b"] }] }, ran, possible)).toEqual([
      expect.stringContaining("has a root field that starts before the one before it has ended")
    ])
  })

  it("finds a resolver that ran and failed without an error for it, unless it belongs to a part that did not arrive", () => {
    const lock = at("user", "best", "lock")
    const possible: Complete = {
      ...complete,
      data: { user: { best: { key: null, lock: null } } },
      calls: [{ call: "Query.user", path: user }, { call: "User.best", path: best.path }, { call: "Best.key", path: key.path }, { call: "Best.lock", path: lock.path }],
      errors: [key, lock].map((error) => ({ ...error, nulls: ["user", "best"] }))
    }
    const ran = { ...outcome, calls: ["Query.user", "User.best", "Best.key", "Best.lock"], origins: [[], [0], [1], [1]] }
    expect(incrementalProblems({ data: { user: { best: {} } }, errors: [], parts: [best] }, ran, possible)).toEqual([])
    const nulled: Merged = { data: { user: { best: null } }, errors: [key], parts: [] }
    expect(incrementalProblems(nulled, { ...ran, calls: ["Query.user", "User.best", "Best.key"], origins: [[], [0], [1]] }, possible)).toEqual([])
    expect(incrementalProblems(nulled, ran, possible)).toEqual([expect.stringMatching(/^calls: .* is not possible$/)])
  })
})

describe("harness only: two engines divide the same response", () => {
  const stream = { kind: "stream", path: ["list"], label: "l", first: 1, errors: [at("list", 1)] } as const

  it("in any order, with the items that came before a failure, and with any reason for it", () => {
    const left = merged([{}], [stream, inside(0)])
    expect(partDifferences(left, merged([{}, {}], [inside(1), inside(0), { ...stream, errors: [at("list", 2)] }]))).toEqual([])
    expect(partDifferences(merged([{}, {}], [stream, inside(0), inside(1)]), left)).toEqual([])
  })

  it.each<readonly [string, Merged["parts"]]>([
    ["a part that only one of them has", [stream]],
    ["another label", [{ ...stream, label: "m" }, inside(0)]],
    ["another place", [stream, { kind: "defer", path: [] }]],
    ["another kind", [stream, { ...inside(0), kind: "stream" }]],
    ["a part that failed in only one of them", [{ kind: "stream", path: ["list"], label: "l", first: 1 }, inside(0)]]
  ])("but not with %s", (_name, parts) => {
    const [left, right] = [merged([{}], [stream, inside(0)]), merged([{}], parts)]
    expect(partDifferences(left, right)).toHaveLength(1)
    expect(partDifferences(right, left)).toHaveLength(1)
  })

  it("with more first items than the reference, but not with fewer", () => {
    const [one, two] = [1, 2].map((first) => merged([{}, {}, {}], [{ kind: "stream", path: ["list"], first }, inside(0)])) as [Merged, Merged]
    expect(partDifferences(two, one)).toEqual([])
    expect(partDifferences(one, two)).toEqual([`parts: ["list"] has 1 first items instead of 2`])
  })

  it("but not with a label or too few first items for the document, in what GraphQL.js sends", () => {
    const document = `{ list @stream(initialCount: 2, label: "l") ... @defer(label: "d") { other } }`
    const outcome = runReference([{ id: "one", schema: `${incremental} type Query { list: [Int] other: Int }`, root: { list: [1, 2, 3], other: 4 }, document }]).outcomes["one"]
    const sent = JSON.stringify(outcome?.payloads)
    /** What a client has in the end, when GraphQL.js sends these other texts. */
    const received = (...changes: ReadonlyArray<readonly [string, string]>): Merged => {
      const changed = changes.reduce((payloads, [from, to]) => {
        expect(payloads).toContain(from)
        return payloads.replace(from, to)
      }, sent)
      const { merged: whole, problems } = mergePayloads("one", JSON.parse(changed) as ReadonlyArray<Json>)
      // Only the comparison can see it: the response itself is right.
      expect(problems).toEqual([])
      expect(whole.data).toEqual({ list: [1, 2, 3], other: 4 })
      return whole
    }
    const reference = received()
    expect(partDifferences(reference, reference)).toEqual([])
    for (const label of ["l", "d"]) expect(partDifferences(received([`"label":"${label}"`, `"label":"x"`]), reference)).toHaveLength(1)
    expect(partDifferences(received([`"list":[1,2]`, `"list":[1]`], [`"items":[3]`, `"items":[2,3]`]), reference)).toEqual([`parts: ["list"] has 1 first items instead of 2`])
  })

  it("with a part that needed nothing of its own, but not with one that brought something", () => {
    const [first, last] = [{ data: {}, pending: [{ id: "0", path: [] }], hasNext: true }, { incremental: [{ id: "0", data: { a: 1 } }], completed: [{ id: "0" }], hasNext: false }]
    const second = { id: "1", path: [] }
    const one = mergePayloads("one", [first, last]).merged
    const more = mergePayloads("one", [{ ...first, pending: [...first.pending, second] }, { ...last, completed: [...last.completed, { id: "1" }] }])
    expect(more.problems).toEqual([])
    expect(partDifferences(one, more.merged)).toEqual([])
    expect(partDifferences(more.merged, one)).toEqual([])
    const both = mergePayloads("one", [{ ...first, pending: [...first.pending, second] }, { incremental: [...last.incremental, { id: "1", data: { b: 2 } }], completed: [...last.completed, { id: "1" }], hasNext: false }]).merged
    expect(partDifferences(one, both)).toHaveLength(1)
    expect(partDifferences(both, one)).toHaveLength(1)
  })

  it("with a stream for a list that had all its items, also when the other response comes at once", () => {
    const data = { list: [1, 2] }
    const first = { data, pending: [{ id: "0", path: ["list"] }], hasNext: true }
    const atOnce: Outcome = { phase: "execute", data, errors: [], calls: [] }
    const empty = inParts(first, { completed: [{ id: "0" }], hasNext: false })
    expect(responseDifferences("one", atOnce, empty)).toEqual([])
    expect(responseDifferences("one", empty, atOnce)).toEqual([])
    expect(responseDifferences("one", atOnce, atOnce)).toEqual([])
    const streamed = inParts({ ...first, data: { list: [1] } }, { incremental: [{ id: "0", items: [2] }], completed: [{ id: "0" }], hasNext: false })
    expect(responseDifferences("one", atOnce, streamed)).toEqual(["only one of them gives parts"])
    expect(responseDifferences("one", streamed, atOnce)).toEqual(["only one of them gives parts"])
    // More first items than the other one are fine, and fewer are not.
    expect(responseDifferences("one", empty, streamed)).toEqual([])
    expect(responseDifferences("one", streamed, empty)).toEqual([`parts: ["list"] has 1 first items instead of 2`])
    const deferred = inParts({ ...first, pending: [{ id: "0", path: [] }] }, { completed: [{ id: "0" }], hasNext: false })
    expect(responseDifferences("one", atOnce, deferred)).toEqual(["only one of them gives parts"])
  })

  it("but not when a field comes at once in only one of them, also inside the items that both have first", () => {
    const part = [{ kind: "defer", path: [] }] as const
    const one: Merged = { ...merged([{ a: 1, b: { c: 2 } }], part), start: { list: [{ a: 1, b: {} }] } }
    expect(partDifferences(one, { ...one, start: { list: [{ a: 1, b: {} }, {}] } })).toEqual([])
    expect(partDifferences({ ...one, start: { list: [{ a: 1, b: { c: 2 } }] } }, one)).toEqual([`start: ["list",0,"b","c"] comes at once`])
    expect(partDifferences({ ...one, start: { list: [{ b: {} }] } }, one)).toEqual([`start: ["list",0,"a"] comes later`])
    expect(partDifferences({ ...one, start: { list: null } }, one)).toEqual([`start: ["list"] is null instead of [{"a":1,"b":{}}]`])
  })

  it("but not with other parts in the items of a stream that arrived", () => {
    const whole = { kind: "stream", path: ["list"] } as const
    expect(partDifferences(merged([{}], [whole]), merged([{}, {}], [whole, inside(1)]))).toHaveLength(1)
    expect(partDifferences(merged([{}, {}], [whole, inside(1)]), merged([{}, {}], [whole]))).toHaveLength(1)
  })
})
