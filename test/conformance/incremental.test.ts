import { beforeAll, describe, expect, it } from "vitest"
import { completeProblems, disagreements } from "./agreement.ts"
import { runNative, runReference } from "./engines.ts"
import { generateCases, incremental } from "./generated.ts"
import { incrementalProblems, type Merged, mergePayloads, partDifferences, responseDifferences, responseProblems } from "./incremental.ts"
import type { Complete, EngineReport, Json, Outcome } from "./outcome.ts"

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
    const reference = runReference(comparable.map(({ divided: { acted }, input }) => ({ ...input, acted }))).outcomes
    const found = comparable.flatMap(({ divided, input: { document, id, variables } }) => {
      const theirs = reference[id]
      const problems = theirs === undefined ? ["GraphQL.js did not run it"] : responseDifferences(id, divided, theirs)
      return problems.length === 0 ? [] : [{ id, document, variables, acted: divided.acted, problems }]
    })
    expect(found).toEqual([])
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
  })

  // When this fails, GraphQL.js has changed. If it then gives the same as the library, `partDifferences` no longer has to name this.
  it("is lost by GraphQL.js 17.2.0, which gives it to the first one only", () => {
    expect(mergedOf(runReference([input]).outcomes[input.id])).toEqual({
      data: { user: { best: {} } },
      parts: [["one", "failed"], ["two", "arrived"]]
    })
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
