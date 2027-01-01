import { describe, expect, it } from "@effect/vitest"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Metric, Request, RequestResolver, Result, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as Gql from "../../src/index.ts"
import { parseDocument } from "../../src/internal/language/parser.ts"
import { divide } from "../../src/internal/parts.ts"
import { executeIncrementally, type IncrementalOptions } from "../../src/internal/incremental-execution.ts"

const turns = Effect.repeat(Effect.yieldNow, { times: 200 })

/**
 * A user with fields that answer at once, fail, or wait until they are opened.
 * `events` has what happened, in order.
 */
const makeApi = (options: Gql.CompileOptions = {}, size = 3) => {
  const events: Array<string> = []
  const note = (event: string) => Effect.sync(() => {
    events.push(event)
  })
  const gate = Deferred.makeUnsafe<void>()
  const state = { running: 0, most: 0 }
  const waits = Gql.field({ args: { name: Gql.withDefault(Gql.String, "waits") }, output: Gql.String, resolve: (_: unknown, { name }) =>
    Effect.sync(() => {
      events.push(`${name} starts`)
      state.most = Math.max(state.most, ++state.running)
    }).pipe(
      Effect.andThen(Deferred.await(gate)),
      Effect.as(name ?? ""),
      Effect.onExit((exit) => Effect.andThen(Effect.yieldNow, Effect.sync(() => {
        state.running--
        events.push(`${name} ${Exit.isSuccess(exit) ? "ends" : "is interrupted"}`)
      })))
    ) })
  const fails = { errors: () => ({ message: "It failed" }), resolve: () => Effect.fail("broken") }
  const User: Gql.ObjectType<{ readonly id: string; readonly name: string }, never, "User"> = Gql.object("User", Schema.Struct({ id: Schema.String, name: Schema.String }), () => ({
    id: Gql.property("id", Gql.nonNull(Gql.ID)),
    name: Gql.property("name", Gql.String),
    waits,
    friend: Gql.field({ output: User, resolve: () => Effect.as(note("friend"), { id: "2", name: "Bo" }) }),
    fails: Gql.field({ output: Gql.String, ...fails }),
    failsAll: Gql.field({ output: Gql.nonNull(Gql.String), ...fails })
  }))
  const Bot = Gql.object("Bot", Schema.Struct({ serial: Schema.String }), { serial: Gql.property("serial", Gql.String) })
  const Member = Gql.union("Member", [User, Bot])
  const members = Gql.field({ output: Gql.list(Member), resolve: () => Effect.succeed([Gql.as(User, { id: "1", name: "Ann" }), Gql.as(Bot, { serial: "b" })]) })
  const user = Gql.field({ output: User, resolve: () => Effect.as(note("user"), { id: "1", name: "Ann" }) })
  const users = Gql.field({ output: Gql.list(User), resolve: () => Effect.succeed(Array.from({ length: size }, (_, index) => ({ id: `${index}`, name: `n${index}` }))) })
  const schema = Gql.schema({ query: { user, users, members }, mutation: { user, last: Gql.field({ output: Gql.String, resolve: () => Effect.as(note("last"), "last") }) }, subscription: { ticks: Gql.subscription({ output: User, subscribe: () => Effect.as(note("source"), Stream.empty), resolve: Effect.succeed }) }, directives: [Gql.defer, Gql.stream] })
  const stream = <Services = never, E = never, Needs = never>(document: string, more: IncrementalOptions<Services, E, Needs> & { readonly variables?: Gql.Variables } = {}) =>
    Stream.unwrap(Effect.map(Gql.compile(schema, options), (compiled) => executeIncrementally(compiled, { document, variables: more.variables }, more)))
  return { events, note, state, stream, open: Deferred.succeed(gate, undefined), run: (document: string, variables: Gql.Variables = {}) => Stream.runCollect(stream(document, { variables })) }
}

const error = (...path: ReadonlyArray<string>) => expect.objectContaining({ message: "It failed", path }) as unknown
const tooMuch = (limit: number) => `The operation was stopped, because it needs more work than the limit of ${limit}`

const documentWith = (label: string) => `{ users { id ... @defer(label: "${label}") { name } } }`

/** Reads a stream in a fiber of its own, and gives what has arrived. */
const reading = Effect.fnUntraced(function*<A, E, R>(stream: Stream.Stream<A, E, R>) {
  const results: Array<A> = []
  const fiber = yield* Effect.forkChild(Stream.runForEach(stream, (result) => Effect.sync(() => {
    results.push(result)
  })))
  yield* turns
  return { results, fiber }
})

describe("a @defer", () => {
  it.effect("sends its fields after the rest, as one part with its label and place", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run(`{ user { id ... @defer(label: "more") { name friend { id } } } }`)).toEqual([
        { data: { user: { id: "1" } }, pending: [{ id: "0", path: ["user"], label: "more" }], hasNext: true },
        { incremental: [{ id: "0", data: { name: "Ann", friend: { id: "2" } } }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))

  it.effect("works for the whole query, and for a fragment that is used by its name", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run("{ __typename ...More @defer } fragment More on Query { user { id } }")).toEqual([
        { data: { __typename: "Query" }, pending: [{ id: "0", path: [] }], hasNext: true },
        { incremental: [{ id: "0", data: { user: { id: "1" } } }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))

  it.effect("gives each item of a list a part of its own, also when its fields are only properties", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run("{ users { id ... @defer { name } } }")).toEqual([
        { data: { users: [{ id: "0" }, { id: "1" }, { id: "2" }] }, pending: [0, 1, 2].map((index) => ({ id: `${index}`, path: ["users", index] })), hasNext: true },
        { incremental: [0, 1, 2].map((index) => ({ id: `${index}`, data: { name: `n${index}` } })), completed: [{ id: "0" }, { id: "1" }, { id: "2" }], hasNext: false }
      ])
    }))

  it.effect.each([
    ["has an `if` that is false", "{ user { id ... @defer(if: false) { name } } }"],
    ["has an `if` with a variable that is false", "query ($off: Boolean!) { user { id ... @defer(if: $off) { name } } }"],
    ["is in a fragment that is skipped", "{ user { id name ... @skip(if: true) { ... @defer { waits } } } }"],
    ["has only fields that come earlier", "{ user { id name ... @defer { name } } }"],
    ["is on another type", "{ user { id name } ... on Query { user { ... on User { id } } } }"]
  ])("does nothing when it %s, and there is one result without `hasNext`", ([, document = ""]) =>
    Effect.gen(function*() {
      expect(yield* makeApi().run(document, { off: false })).toEqual([{ data: { user: { id: "1", name: "Ann" } } }])
    }))

  it.effect("is active when the variable of its `if` has no value, and refuses the object when that is null", () =>
    Effect.gen(function*() {
      const document = "query ($on: Boolean) { user { id ... @defer(if: $on) { name } } }"
      expect(yield* makeApi().run(document)).toHaveLength(2)
      expect(yield* makeApi().run(document, { on: null })).toEqual([
        { data: { user: null }, errors: [{ message: `The argument "if" of "@defer" may not be null`, path: ["user"], locations: [{ line: 1, column: 49 }] }] }
      ])
    }))

  it.effect("whose `if` is null refuses only objects that its fragment is for", () =>
    Effect.gen(function*() {
      const [only, ...others] = yield* makeApi().run("query ($on: Boolean) { members { __typename ... on Bot @defer(if: $on) { serial } } }", { on: null })
      expect(only).toMatchObject({ data: { members: [{ __typename: "User" }, null] }, errors: [{ path: ["members", 1] }] })
      expect(others).toEqual([])
    }))

  it.effect("inside another one is announced when that one arrives", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run(`{ user { id ... @defer(label: "a") { name ... @defer(label: "b") { friend { id ... @defer(label: "c") { name } } } } } }`)).toEqual([
        { data: { user: { id: "1" } }, pending: [{ id: "0", path: ["user"], label: "a" }], hasNext: true },
        { pending: [{ id: "1", path: ["user"], label: "b" }], incremental: [{ id: "0", data: { name: "Ann" } }], completed: [{ id: "0" }], hasNext: true },
        { pending: [{ id: "2", path: ["user", "friend"], label: "c" }], incremental: [{ id: "1", data: { friend: { id: "2" } } }], completed: [{ id: "1" }], hasNext: true },
        { incremental: [{ id: "2", data: { name: "Bo" } }], completed: [{ id: "2" }], hasNext: false }
      ])
    }))

  it.effect("without fields of its own is not announced, and what is inside it comes as if it was not there", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run(`{ user { id ... @defer(label: "a") { id ... @defer(label: "b") { name } } } }`)).toEqual([
        { data: { user: { id: "1" } }, pending: [{ id: "0", path: ["user"], label: "b" }], hasNext: true },
        { incremental: [{ id: "0", data: { name: "Ann" } }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))
})

describe("a @defer is ignored as a whole", () => {
  const both = { id: "1", name: "Ann", friend: { id: "2", name: "Bo" } }

  it.effect("when it selects a field that another one selects too", () =>
    Effect.gen(function*() {
      const results = yield* makeApi().run("{ user { id ... @defer { name } ... @defer { name friend { id name } } } }")
      expect(results).toEqual([{ data: { user: both } }])
    }))

  it.effect("when it selects more of an object that comes earlier, and not when that has all of it", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run("{ user { id friend { id } ... @defer { name friend { name } } } }")).toEqual([{ data: { user: both } }])
      expect(yield* makeApi().run("{ user { id ...F ... @defer { name ...F } } } fragment F on User { friend { id name } }")).toMatchObject([
        { data: { user: { id: "1", friend: { id: "2", name: "Bo" } } } },
        { incremental: [{ data: { name: "Ann" } }] }
      ])
    }))

  it.effect("and others stay", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run("{ user { id friend { id } ... @defer { friend { name } } ... @defer { name } } }")).toMatchObject([
        { data: { user: { id: "1", friend: { id: "2", name: "Bo" } } } },
        { incremental: [{ data: { name: "Ann" } }] }
      ])
    }))

  it.effect("when planning the parts would read more than the limit of selections, which refuses nothing", () =>
    Effect.gen(function*() {
      // Each use of a fragment with a @defer is read anew, because it can be a part of its own. All of these are ignored.
      const fields = Array.from({ length: 10 }, (_, index) => `a${index}: id`).join(" ")
      const document = `{ one: user { ${"...F @defer ".repeat(10)} } two: user { id ... @defer { name } } } fragment F on User { ${fields} }`
      expect(yield* makeApi().run(document)).toMatchObject([{ pending: [{ path: ["two"] }] }, { incremental: [{ data: { name: "Ann" } }] }])
      const results = yield* makeApi({ limits: { selections: 200 } }).run(document)
      expect(results).toEqual([{ data: { one: Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`a${index}`, "1"])), two: { id: "1", name: "Ann" } } }])
    }))
})

it("dividing the fields of an object reads no more of the document than it may, also when fragments with a @defer double at each level", () => {
  const levels = Array.from({ length: 20 }, (_, index) => `fragment F${index} on User { ...F${index + 1} @defer ...F${index + 1} @defer }`)
  const document = Result.getOrThrow(parseDocument(`{ ...F0 @defer } ${levels.join(" ")} fragment F20 on User { id }`, { bytes: 10_000, tokens: 10_000, depth: 64, errors: 100, selections: 10_000 }))
  const fragments = new Map(document.fragments.map((fragment) => [fragment.name, fragment]))
  let read = 0
  const parts = divide(document.operations.map(({ selectionSet }) => selectionSet), {
    fragments,
    applies: () => true,
    reads: () => ++read > 0,
    isActive: () => true,
    budget: { left: 1_000 }
  })
  expect(parts.size).toBe(0)
  expect(read).toBe(1_000)
})

describe("an error in a part", () => {
  it.effect("at a field that can be null comes with the rest of the part", () =>
    Effect.gen(function*() {
      const [, second] = yield* makeApi().run("{ user { id ... @defer { name fails } } }")
      expect(second).toEqual({ incremental: [{ id: "0", data: { name: "Ann", fails: null }, errors: [error("user", "fails")] }], completed: [{ id: "0" }], hasNext: false })
    }))

  it.effect("at a field that cannot be null loses only that part, with the errors that caused it", () =>
    Effect.gen(function*() {
      const [first, second, ...others] = yield* makeApi().run(`{ user { id ... @defer { fails friend { failsAll } failsAll ... @defer { waits } } ... @defer(label: "b") { name } } }`)
      expect(first).toEqual({ data: { user: { id: "1" } }, pending: [{ id: "0", path: ["user"] }, { id: "1", path: ["user"], label: "b" }], hasNext: true })
      expect(second).toEqual({ incremental: [{ id: "1", data: { name: "Ann" } }], completed: expect.any(Array) as unknown, hasNext: false })
      // Parts that are ready together can have any order.
      const completed = second !== undefined && "completed" in second ? second.completed ?? [] : []
      expect(completed.toSorted((one, other) => one.id.localeCompare(other.id))).toEqual([{ id: "0", errors: [error("user", "failsAll")] }, { id: "1" }])
      expect(others).toEqual([])
    }))

  it.effect("that is stopped by a null while another one fails the part is not a cause of that", () =>
    Effect.gen(function*() {
      const [, second] = yield* makeApi().run("{ user { id ... @defer { failsAll friend { failsAll } } } }")
      expect(second).toEqual({ completed: [{ id: "0", errors: [error("user", "failsAll")] }], hasNext: false })
    }))

  it.effect("in a part leaves out the parts below the null that it causes there", () =>
    Effect.gen(function*() {
      const { events, run } = makeApi()
      expect((yield* run("{ user { id ... @defer { friend { failsAll friend { id ... @defer { waits } } } } } }")).slice(1)).toEqual([
        { incremental: [{ id: "0", data: { friend: null }, errors: [error("user", "friend", "failsAll")] }], completed: [{ id: "0" }], hasNext: false }
      ])
      expect(events).not.toContain("waits starts")
    }))

  it.effect("above a part that is not announced yet leaves that one out", () =>
    Effect.gen(function*() {
      const { events, run } = makeApi()
      expect(yield* run("{ user { id friend { failsAll friend { id ... @defer { waits } } } ... @defer { name } } }")).toEqual([
        { data: { user: { id: "1", friend: null } }, errors: [error("user", "friend", "failsAll")], pending: [{ id: "0", path: ["user"] }], hasNext: true },
        { incremental: [{ id: "0", data: { name: "Ann" } }], completed: [{ id: "0" }], hasNext: false }
      ])
      expect(events).not.toContain("waits starts")
    }))
})

describe("the parts of a request", () => {
  it.effect("start after the client has the first result, and wait while it has not taken the one before", () =>
    Effect.gen(function*() {
      const { events, note, stream } = makeApi({ concurrency: 1 })
      const taken = Deferred.makeUnsafe<void>()
      const client = stream("{ user { id ... @defer { friend { id } } ... @defer { other: friend { id } } ... @defer { third: friend { id } } } }").pipe(
        Stream.runForEach(() => Effect.andThen(note("taken"), Deferred.await(taken)))
      )
      const fiber = yield* Effect.forkChild(client)
      yield* turns
      // The first part is ready, but the client is busy with the first result.
      expect(events).toEqual(["user", "taken", "friend"])
      yield* Deferred.succeed(taken, undefined)
      yield* Fiber.join(fiber)
      expect(events.filter((event) => event === "friend")).toHaveLength(3)
    }))

  it.effect("use the same permits, and no more of them run than there are", () =>
    Effect.gen(function*() {
      const { events, open, state, stream } = makeApi({ concurrency: 2 }, 5)
      const { fiber, results } = yield* reading(stream(`{ users { id ... @defer { a: waits(name: "a") b: waits(name: "b") } } }`))
      expect(results).toHaveLength(1)
      expect(events).toHaveLength(2)
      yield* open
      yield* Fiber.join(fiber)
      expect(events.filter((event) => event.endsWith("ends"))).toHaveLength(10)
      expect(state.most).toBe(2)
    }))

  it.effect("arrive when they are ready, and not in the order of the document", () =>
    Effect.gen(function*() {
      const { open, stream } = makeApi()
      const { fiber, results } = yield* reading(stream(`{ user { id ... @defer(label: "slow") { waits } ... @defer(label: "fast") { name } } }`))
      expect(results.slice(1)).toEqual([{ incremental: [{ id: "1", data: { name: "Ann" } }], completed: [{ id: "1" }], hasNext: true }])
      yield* open
      yield* Fiber.join(fiber)
      expect(results.slice(2)).toEqual([{ incremental: [{ id: "0", data: { waits: "waits" } }], completed: [{ id: "0" }], hasNext: false }])
    }))

  it.effect("ask a loader together", () =>
    Effect.gen(function*() {
      const batches: Array<number> = []
      class Load extends Request.TaggedClass("Load")<{ readonly id: string }, string> {}
      const loader = RequestResolver.make<Load>(Effect.fnUntraced(function*(entries) {
        batches.push(entries.length)
        for (const entry of entries) yield* Request.complete(entry, Exit.succeed(entry.request.id))
      }))
      const Item = Gql.object("Item", Schema.Struct({ id: Schema.String }), {
        id: Gql.property("id", Gql.ID),
        loaded: Gql.field({ output: Gql.String, resolve: ({ id }) => Effect.request(new Load({ id }), loader) })
      })
      const schema = yield* Gql.compile(Gql.schema({ query: { items: Gql.field({ output: Gql.list(Item), resolve: () => Effect.succeed([{ id: "1" }, { id: "2" }, { id: "3" }]) }) }, directives: [Gql.defer] }))
      yield* Stream.runDrain(executeIncrementally(schema, { document: "{ items { id ... @defer { loaded } } }" }))
      expect(batches).toEqual([3])
    }))

  it.effect("below a mutation run after all its fields", () =>
    Effect.gen(function*() {
      const { events, run } = makeApi()
      const [first, second] = yield* run("mutation { user { id ... @defer { friend { id } } } last }")
      expect(events).toEqual(["user", "last", "friend"])
      expect(first).toMatchObject({ data: { user: { id: "1" }, last: "last" }, hasNext: true })
      expect(second).toMatchObject({ incremental: [{ data: { friend: { id: "2" } } }], hasNext: false })
    }))

  it.effect("count for the outcome of the operation, which is counted once", () =>
    Effect.gen(function*() {
      const metrics = yield* Effect.provideService(Effect.andThen(makeApi().run("{ user { id ... @defer { fails } } }"), Metric.snapshot), Metric.MetricRegistry, new Map())
      const outcomes = metrics.flatMap(({ attributes = {}, state }) => "outcome" in attributes && "count" in state ? [[attributes["outcome"], Number(state.count)]] : [])
      expect(outcomes).toEqual([["partial", 1]])
    }))
})

/** Calls `onRead` with the list that each field gets, before its resolver ends. `usual` has one of 990 values by default. */
const declareArguments = (onRead: (sizes: Array<unknown>) => void, options: Gql.CompileOptions = {}, length = 300) => {
  const resolve = (_: unknown, { sizes }: { readonly sizes?: ReadonlyArray<number | null> | null }) => Effect.sync(() => {
    const given = (sizes ?? []) as Array<unknown>
    onRead(given)
    return given.length
  })
  const field = Gql.field({ args: { sizes: Gql.list(Gql.Int) }, output: Gql.Int, resolve })
  const usual = Gql.field({ args: { sizes: Gql.withDefault(Gql.list(Gql.Int), Array.from({ length: 990 }, () => 1)) }, output: Gql.Int, resolve })
  const Item = Gql.object("Item", Schema.Struct({}), { first: field, later: field, usual })
  const items = Gql.field({ output: Gql.list(Item), resolve: () => Effect.succeed(Array.from({ length }, () => ({}))) })
  const Root = Gql.object("Root", Schema.Struct({}), { items, first: field, changes: field, later: field, usual })
  return Gql.compile(Gql.schema({ query: { root: Gql.field({ output: Root, resolve: () => Effect.succeed({}) }) }, directives: [Gql.defer, Gql.stream] }), options)
}

const twenty = (field: string) => Array.from({ length: 20 }, (_, index) => `a${index}: ${field}`).join(" ")

describe("the arguments of a request in parts", () => {
  it.effect("has the same variables in each part, which no resolver can change for another one", () =>
    Effect.gen(function*() {
      const read: Array<string> = []
      const compiled = yield* declareArguments((sizes) => {
        read.push(JSON.stringify(sizes))
        sizes.push(4)
      })
      const variables = { sizes: [1, 2, 3] }
      const document = "query ($sizes: [Int]) { root { first(sizes: $sizes) ... @defer { changes(sizes: $sizes) } ... @defer { later(sizes: $sizes) } } }"
      const results = yield* Stream.runCollect(executeIncrementally(compiled, { document, variables })).pipe(Effect.provide(Logger.layer([])))
      expect(results[0]).toMatchObject({ data: { root: { first: null } }, errors: [{ message: "Internal error", path: ["root", "first"] }], hasNext: true })
      expect(read).toEqual(["[1,2,3]", "[1,2,3]", "[1,2,3]"])
      expect(variables).toEqual({ sizes: [1, 2, 3] })
    }))

  it.effect("has the variables of the request, also when the application changes its own after the first result", () =>
    Effect.gen(function*() {
      const Json = Gql.scalar("Json", { codec: Schema.Json })
      const value = Gql.field({ args: { json: Json }, output: Gql.String, resolve: (_, { json }) => Effect.succeed(JSON.stringify(json)) })
      const Root = Gql.object("Root", Schema.Struct({}), { first: value, later: value, inside: value })
      const compiled = yield* Gql.compile(Gql.schema({ query: { root: Gql.field({ output: Root, resolve: () => Effect.succeed({}) }) }, directives: [Gql.defer] }))
      const variables = { used: { list: [1] }, unused: { list: [1] } }
      const document = "query ($used: Json!, $unused: Json!) { root { first(json: $used) ... @defer { later(json: $unused) inside(json: { used: $used }) } } }"
      const change = Effect.sync(() => {
        variables.used.list.push(2)
        variables.unused.list.push(2)
      })
      const results = yield* Stream.runCollect(Stream.tap(executeIncrementally(compiled, { document, variables }), () => change))
      expect(results).toMatchObject([
        { data: { root: { first: `{"list":[1]}` } }, hasNext: true },
        { incremental: [{ data: { later: `{"list":[1]}`, inside: `{"used":{"list":[1]}}` } }], hasNext: false }
      ])
    }))

  const long = `later(sizes: [${"1 ".repeat(990)}])`
  it.effect.each([
    ["of the document", long.replace("later", "")],
    ["of the schema", ""]
  ] as const)("counts all parts for the limit of inputs: the values %s", ([, sizes]) =>
    Effect.gen(function*() {
      const compiled = yield* declareArguments(() => {}, { limits: { inputs: 2_500 } })
      const document = `{ root { a: usual${sizes} ... @defer { b: usual${sizes} } ... @defer { c: usual${sizes} } } }`
      const results = yield* Stream.runCollect(executeIncrementally(compiled, { document }))
      const errors = results.flatMap((result) => "incremental" in result ? result.incremental ?? [] : []).flatMap((part) => part.errors ?? [])
      expect(results[0]).toMatchObject({ data: { root: { a: 990 } }, hasNext: true })
      expect(errors).toMatchObject([{ path: ["root", "c"] }])
    }))

  it.effect.each([
    ["1,000 values in one part with many objects", `{ root { ... @defer { items { ${long} } } } }`, 300, 300, 10],
    ["1,000 values in many parts", `{ root { items { ... @defer { ${twenty(long)} } } } }`, 15, 300, 10],
    ["1,000 values of the schema in many parts", `{ root { items { ... @defer { ${twenty("usual")} } } } }`, 15, 300, 10],
    ["1,000 fields in many parts", `{ root { items { ... @defer { ${twenty("first")} } } } }`, 100, 2_000, 1_020]
  ] as const)("gives others a turn after at most about %s", ([, document, length, expected, highest]) =>
    Effect.gen(function*() {
      let calls = 0
      // As many at once as there are, so that only the turns hold them up.
      const compiled = yield* declareArguments(() => calls++, { concurrency: 300, limits: { tokens: 30_000 } }, length)
      const response = yield* Effect.forkChild(Stream.runCollect(executeIncrementally(compiled, { document })))
      let [before, most] = [0, 0]
      while (response.pollUnsafe() === undefined) {
        yield* Effect.yieldNow
        most = Math.max(most, calls - before)
        before = calls
      }
      expect((yield* Fiber.join(response)).at(-1)).toMatchObject({ hasNext: false })
      expect(calls).toBe(expected)
      expect(most).toBeLessThanOrEqual(highest)
    }))
})

describe("the limit of work", () => {
  it.effect("holds for the first result and its parts together", () =>
    Effect.gen(function*() {
      const document = "{ users { id ... @defer { friend { id name again: name } } } }"
      const results = yield* makeApi({ limits: { work: 1_800, listSize: 1 } }, 200).run(document)
      const last = results.at(-1)
      expect(results[0]).toMatchObject({ hasNext: true })
      expect(last).toMatchObject({ hasNext: false })
      const completed = results.flatMap((result) => "completed" in result ? result.completed ?? [] : [])
      // Each of them is completed once, those that did not arrive with the reason.
      expect(new Set(completed.map(({ id }) => id)).size).toBe(200)
      expect(completed).toHaveLength(200)
      const stopped = completed.filter(({ errors }) => errors !== undefined)
      expect(stopped.length).toBeGreaterThan(0)
      expect(stopped.length).toBeLessThan(200)
      expect(stopped.every(({ errors }) => errors?.length === 1 && errors[0]?.message === tooMuch(1_800))).toBe(true)
    }))

  it.effect("fails a part whose nested parts are too much, and the ones that it can no longer run, so that none is missing in silence", () =>
    Effect.gen(function*() {
      const long = "b".repeat(60_000)
      const { run } = makeApi({ limits: { work: 300 } })
      const errors = [{ message: tooMuch(300) }]
      expect((yield* run(`{ user { id ... @defer { name ... @defer(label: "${long}") { friend { id } } } } }`)).slice(1)).toEqual([
        { completed: [{ id: "0", errors }], hasNext: false }
      ])
      // The first part is ready in the same turn, and announces one that never runs.
      expect((yield* run(`{ user { id ... @defer { name ... @defer(label: "a") { waits } } ... @defer { again: name ... @defer(label: "${long}") { friend { id } } } } }`)).slice(1)).toEqual([
        { pending: [{ id: "2", path: ["user"], label: "a" }], incremental: [{ id: "0", data: { name: "Ann" } }], completed: [{ id: "0" }, { id: "1", errors }, { id: "2", errors }], hasNext: false }
      ])
    }))

  it.effect("counts the label of each part, which a client chooses", () =>
    Effect.gen(function*() {
      const { run } = makeApi({ limits: { work: 5_000, listSize: 1 } }, 100)
      expect((yield* run(documentWith("a"))).at(-1)).toMatchObject({ hasNext: false })
      expect(yield* run(documentWith("a".repeat(5_000)))).toEqual([{ data: null, errors: [{ message: tooMuch(5_000) }] }])
    }))
})

describe("the time limit", () => {
  const message = "The operation was stopped, because it took longer than 30s"

  it.effect("before the first result leaves no data", () =>
    Effect.gen(function*() {
      const { events, stream } = makeApi()
      const { fiber, results } = yield* reading(stream("{ user { waits ... @defer { name } } }", { timeout: "30 seconds" }))
      yield* TestClock.adjust("30 seconds")
      yield* Fiber.join(fiber)
      expect(results).toEqual([{ data: null, errors: [{ message }] }])
      expect(events).toContain("waits is interrupted")
    }))

  it.effect("is for the whole response, and completes the parts that did not arrive with the reason", () =>
    Effect.gen(function*() {
      const { events, note, stream } = makeApi()
      const slow = Layer.effectDiscard(Effect.sleep("20 seconds"))
      const response = stream(`{ user { id ... @defer { waits } ... @defer { name } } }`, { timeout: "30 seconds", services: slow })
      const { fiber, results } = yield* reading(Stream.tap(response, () => note("a result comes")))
      yield* TestClock.adjust("20 seconds")
      yield* turns
      expect(results).toHaveLength(2)
      yield* TestClock.adjust("9 seconds")
      expect(results).toHaveLength(2)
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(fiber)
      expect(results.slice(2)).toEqual([{ completed: [{ id: "0", errors: [{ message }] }], hasNext: false }])
      // So nothing runs on for a client that does not take the last result.
      expect(events.slice(-2)).toEqual(["waits is interrupted", "a result comes"])
    }))

  it.effect("holds while the services are built", () =>
    Effect.gen(function*() {
      const { events, stream } = makeApi()
      const { fiber, results } = yield* reading(stream("{ user { id } }", { timeout: "30 seconds", services: Layer.effectDiscard(Effect.never) }))
      yield* TestClock.adjust("30 seconds")
      yield* Fiber.join(fiber)
      expect(results).toEqual([{ data: null, errors: [{ message }] }])
      expect(events).toEqual([])
    }))
})

describe("the services of a request", () => {
  class Viewer extends Context.Service<Viewer, { readonly number: number }>()("Viewer") {}
  const makeViewers = (note: (event: string) => Effect.Effect<void>) => {
    let last = 0
    return Layer.effect(Viewer, Effect.acquireRelease(Effect.suspend(() => {
      const number = ++last
      return Effect.as(note(`viewer ${number} opens`), { number })
    }), ({ number }) => note(`viewer ${number} closes`)))
  }

  it.effect("live until the last part, and belong to one run only", () =>
    Effect.gen(function*() {
      const events: Array<string> = []
      const note = (event: string) => Effect.sync(() => {
        events.push(event)
      })
      const Root = Gql.object("Root", Schema.Struct({}), { viewer: Gql.field({ output: Gql.Int, resolve: () => Effect.flatMap(Viewer, ({ number }) => Effect.as(note(`viewer ${number} is read`), number)) }) })
      const schema = yield* Gql.compile(Gql.schema({ query: { root: Gql.field({ output: Root, resolve: () => Effect.succeed({}) }) }, directives: [Gql.defer] }))
      const services = makeViewers(note)
      const stream = executeIncrementally(schema, { document: "{ root { __typename ... @defer { viewer } } }" }, { services })
      // The application has built the same layer for itself.
      yield* Effect.gen(function*() {
        yield* Stream.runDrain(stream)
        yield* Stream.runDrain(stream)
      }).pipe(Effect.provide(services))
      expect(events).toEqual([
        "viewer 1 opens",
        "viewer 2 opens", "viewer 2 is read", "viewer 2 closes",
        "viewer 3 opens", "viewer 3 is read", "viewer 3 closes",
        "viewer 1 closes"
      ])
    }))

  it.effect("are released after the parts that a client did not wait for are interrupted", () =>
    Effect.gen(function*() {
      const { events, note, stream } = makeApi()
      const taken = yield* stream("{ user { id ... @defer { waits } ... @defer { name } } }", { services: makeViewers(note) }).pipe(Stream.take(2), Stream.runCollect)
      expect(taken).toHaveLength(2)
      expect(events).toEqual(["viewer 1 opens", "user", "waits starts", "waits is interrupted", "viewer 1 closes"])
    }))

  it.effect("end the stream with their error when they cannot be built", () =>
    Effect.gen(function*() {
      const { events, stream } = makeApi()
      const exit = yield* Effect.exit(Stream.runCollect(stream("{ user { id } }", { services: Layer.effectDiscard(Effect.fail("no viewer")) })))
      expect(exit).toEqual(Exit.fail("no viewer"))
      expect(events).toEqual([])
    }))
})

describe("a request that cannot run", () => {
  it.effect.each([
    ["has a mistake", "{ user { nothing } }", `The type "User" has no field "nothing"`],
    ["has a variable without its value", "query ($n: Boolean!) { user { id ... @defer(if: $n) { name } } }", `Variable "$n" is required`],
    ["is a subscription", "subscription { ticks { id } }", "Subscriptions are not available here"]
  ] as const)("because it %s gives one result with the same errors as `execute`, and builds no services", ([, document, message]) =>
    Effect.gen(function*() {
      const { events, note, stream } = makeApi()
      const results = yield* Stream.runCollect(stream(document, { services: Layer.effectDiscard(note("built")) }))
      expect(results).toEqual([{ errors: [expect.objectContaining({ message: expect.stringContaining(message) as unknown })] }])
      expect(events).toEqual([])
    }))

  it.effect("because its time limit is not longer than zero is a mistake of the program", () =>
    Effect.gen(function*() {
      const exit = yield* Effect.exit(Stream.runCollect(makeApi().stream("{ user { id } }", { timeout: 0 })))
      expect(String(Exit.isFailure(exit) && exit.cause)).toContain("is not longer than zero")
    }))
})
