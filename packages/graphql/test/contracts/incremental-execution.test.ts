import { describe, expect, it } from "@effect/vitest"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Metric, Request, RequestResolver, Result, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as Gql from "../../src/index.ts"
import { parseDocument } from "../../src/internal/language/parser.ts"
import { divide, makeDeferUses } from "../../src/internal/parts.ts"
import { executeIncrementally } from "../../src/internal/incremental-execution.ts"
import type { OnDecided } from "../../src/internal/plan.ts"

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
  const Bot = Gql.object("Bot", Schema.Struct({ serial: Schema.String }), { serial: Gql.property("serial", Gql.String) })
  const User: Gql.ObjectType<{ readonly id: string; readonly name: string }, never, "User"> = Gql.object("User", Schema.Struct({ id: Schema.String, name: Schema.String }), () => ({
    id: Gql.property("id", Gql.nonNull(Gql.ID)),
    name: Gql.property("name", Gql.String),
    waits,
    friend: Gql.field({ output: User, resolve: () => Effect.as(note("friend"), { id: "2", name: "Bo" }) }),
    member: Gql.field({ output: Gql.union("Self", [User]), resolve: (value) => Effect.succeed(Gql.as(User, value)) }),
    fails: Gql.field({ output: Gql.String, ...fails }),
    failsAll: Gql.field({ output: Gql.nonNull(Gql.String), ...fails }),
    /** Fails for the first user, and waits for the others. */
    fragile: Gql.field({ output: Gql.nonNull(Gql.String), errors: () => ({ message: "It failed" }), resolve: ({ id }) =>
      id === "0" ? Effect.andThen(Effect.yieldNow, Effect.fail("broken")) : Effect.onInterrupt(Effect.as(Deferred.await(gate), id), () => note(`${id} is interrupted`)) }),
    friends: Gql.field({ output: Gql.list(User), resolve: () => Effect.as(note("friends"), [{ id: "2", name: "Bo" }, { id: "3", name: "Cy" }]) }),
    /** Waits for the second user, and fails for the third. */
    slow: Gql.field({ output: Gql.nonNull(Gql.String), errors: () => ({ message: "It failed" }), resolve: ({ id }) =>
      id === "1" ? Effect.as(Deferred.await(gate), id) : id === "2" ? Effect.fail("broken") : Effect.succeed(id) })
  }))
  const Named = Gql.object("Named", Schema.Struct({ id: Schema.String, name: Schema.String }), { id: Gql.property("id", Gql.nonNull(Gql.ID)), name: Gql.property("name", Gql.nonNull(Gql.String)) })
  const Member = Gql.union("Member", [User, Bot])
  const members = Gql.field({ output: Gql.list(Member), resolve: () => Effect.succeed([Gql.as(User, { id: "1", name: "Ann" }), Gql.as(Bot, { serial: "b" })]) })
  const user = Gql.field({ output: User, resolve: () => Effect.as(note("user"), { id: "1", name: "Ann" }) })
  const users = Gql.field({ output: Gql.list(User), resolve: () => Effect.succeed(Array.from({ length: size }, (_, index) => ({ id: `${index}`, name: `n${index}` }))) })
  /** Without nulls between them, and the third one has no name. */
  const strict = Gql.field({ output: Gql.list(Gql.nonNull(Named)), resolve: () => Effect.succeed(Array.from({ length: size }, (_, index) => ({ id: `${index}`, name: index === 2 ? null as unknown as string : `n${index}` }))) })
  const all = Gql.field({ output: Gql.list(Gql.nonNull(User)), resolve: () => Effect.succeed(Array.from({ length: size }, (_, index) => ({ id: `${index}`, name: `n${index}` }))) })
  const numbers = Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed(Array.from({ length: size }, (_, index) => index)) })
  /** Two of these may not be null, and are. */
  const gaps = Gql.field({ output: Gql.list(Gql.nonNull(Gql.Int)), resolve: () => Effect.succeed([0, 1, null as unknown as number, 3, null as unknown as number]) })
  const nothing = Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed(null) })
  const pairs = Gql.field({ output: Gql.list(Gql.list(User)), resolve: () => Effect.succeed([["a", "b"], ["c"]].map((ids) => ids.map((id) => ({ id, name: id.toUpperCase() })))) })
  const schema = Gql.schema({ query: { user, users, pairs, members, strict, all, numbers, gaps, nothing }, mutation: { user, last: Gql.field({ output: Gql.String, resolve: () => Effect.as(note("last"), "last") }) }, subscription: { ticks: Gql.subscription({ output: User, subscribe: () => Effect.as(note("source"), Stream.empty), resolve: Effect.succeed }) }, directives: [Gql.defer, Gql.stream] })
  const stream = <Services = never, E = never, Needs = never>(document: string, more: Gql.IncrementalOptions<Services, E, Needs> & { readonly variables?: Gql.Variables; readonly onDecided?: OnDecided } = {}) =>
    Stream.unwrap(Effect.map(Gql.compile(schema, options), (compiled) => executeIncrementally(compiled, { document, variables: more.variables }, more)))
  return { events, note, state, stream, open: Deferred.succeed(gate, undefined), run: (document: string, variables: Gql.Variables = {}) => Stream.runCollect(stream(document, { variables })) }
}

const error = (...path: ReadonlyArray<string | number>) => expect.objectContaining({ message: "It failed", path }) as unknown
const tooMuch = (limit: number) => `The operation was stopped, because it needs more work than the limit of ${limit}`

/** Two parts can use H, which has a part inside a field that they then share. */
const nested = `fragment H on User { friend { ...G @defer(label: "g") } } fragment G on User { name }`

/** Divides the fields at the root of a document, and gives how to divide what is below one of them. */
const divideRoot = (text: string, left = 1_000_000) => {
  const document = Result.getOrThrow(parseDocument(text, { bytes: 100_000, tokens: 10_000, depth: 64, errors: 100, selections: 10_000 }))
  const decided: Array<boolean> = []
  const options = {
    fragments: new Map(document.fragments.map((fragment) => [fragment.name, fragment])),
    applies: () => true,
    reads: () => true,
    isActive: () => true,
    useOf: makeDeferUses(),
    budget: { left },
    onDecided: (_: unknown, isIgnored: boolean) => {
      decided.push(isIgnored)
    }
  }
  const below = (deferred: Parameters<typeof divide>[0], depth: number) => divide(deferred, { ...options, depth })
  return { below, decided, ...below({ sources: document.operations.map(({ selectionSet }) => ({ node: selectionSet, use: undefined })), given: new Set() }, 0) }
}

const documentWith = (label: string) => `{ users { id ... @defer(label: "${label}") { name } } }`

/** Twenty parts of one object. */
const many = (make: (index: number) => string) => Array.from({ length: 20 }, (_, index) => `... @defer { ${make(index)} }`).join(" ")

/** The outcomes that the metrics have after an effect, and how many operations had each. */
const outcomesOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.andThen(effect, Metric.snapshot).pipe(
    Effect.provideService(Metric.MetricRegistry, new Map()),
    Effect.map((metrics) => metrics.flatMap(({ attributes = {}, state }) => "outcome" in attributes && "count" in state ? [[attributes["outcome"], Number(state.count)]] : []))
  )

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

describe("fields that several uses of @defer select", () => {
  it.effect("run once, and come once with the first of these that is complete", () =>
    Effect.gen(function*() {
      const { events, open, stream } = makeApi()
      const { fiber, results } = yield* reading(stream(`{ user { id ... @defer(label: "a") { friend { id } waits } ... @defer(label: "b") { friend { id } name } } }`))
      expect(results).toEqual([
        { data: { user: { id: "1" } }, pending: [{ id: "0", path: ["user"], label: "a" }, { id: "1", path: ["user"], label: "b" }], hasNext: true },
        { incremental: [{ id: "1", data: { friend: { id: "2" } } }, { id: "1", data: { name: "Ann" } }], completed: [{ id: "1" }], hasNext: true }
      ])
      yield* open
      yield* Fiber.join(fiber)
      expect(results.slice(2)).toEqual([{ incremental: [{ id: "0", data: { waits: "waits" } }], completed: [{ id: "0" }], hasNext: false }])
      expect(events.filter((event) => event === "friend")).toHaveLength(1)
    }))

  it.effect("wait for the whole of a part, and send nothing until then", () =>
    Effect.gen(function*() {
      const { open, stream } = makeApi()
      const { fiber, results } = yield* reading(stream(`{ user { id ... @defer { name a: waits } ... @defer { name b: waits } } }`))
      // The shared name is ready, but neither of its parts is.
      expect(results).toHaveLength(1)
      yield* open
      yield* Fiber.join(fiber)
      expect(results.slice(1)).toEqual([{
        incremental: [{ id: "0", data: { name: "Ann" } }, { id: "0", data: { a: "waits" } }, { id: "1", data: { b: "waits" } }],
        completed: [{ id: "0" }, { id: "1" }],
        hasNext: false
      }])
    }))

  it.effect("come with the outer one when one is inside the other", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run(`{ user { id ... @defer(label: "a") { name ... @defer(label: "b") { name friend { id } } } } }`)).toEqual([
        { data: { user: { id: "1" } }, pending: [{ id: "0", path: ["user"], label: "a" }], hasNext: true },
        { pending: [{ id: "1", path: ["user"], label: "b" }], incremental: [{ id: "0", data: { name: "Ann" } }], completed: [{ id: "0" }], hasNext: true },
        { incremental: [{ id: "1", data: { friend: { id: "2" } } }], completed: [{ id: "1" }], hasNext: false }
      ])
    }))

  it.effect("start with the first of these that is announced, and not again with one that is announced later", () =>
    Effect.gen(function*() {
      const { events, open, stream } = makeApi()
      const { fiber, results } = yield* reading(stream(`{ user { id ... @defer(label: "a") { waits } ... @defer(label: "b") { name ... @defer(label: "c") { waits } } } }`))
      expect(results.at(-1)).toMatchObject({ pending: [{ id: "2", label: "c" }], completed: [{ id: "1" }] })
      yield* open
      yield* Fiber.join(fiber)
      // The last one gets nothing of its own.
      expect(results.slice(2)).toEqual([{ incremental: [{ id: "0", data: { waits: "waits" } }], completed: [{ id: "0" }, { id: "2" }], hasNext: false }])
      expect(events.filter((event) => event === "waits starts")).toHaveLength(1)
    }))

  it.effect("fail all of these when they fail", () =>
    Effect.gen(function*() {
      const [, second, ...others] = yield* makeApi().run("{ user { id ... @defer { failsAll name } ... @defer { failsAll friend { id } } } }")
      const errors = [error("user", "failsAll")]
      expect(second).toEqual({ completed: [{ id: "0", errors }, { id: "1", errors }], hasNext: false })
      expect(others).toEqual([])
    }))

  it.effect("stay when another field fails one of these, and what only that one needs is interrupted", () =>
    Effect.gen(function*() {
      const { events, open, stream } = makeApi({ concurrency: 2 })
      const { fiber, results } = yield* reading(stream(`{ user { id ... @defer { lost: waits(name: "lost") fails: failsAll name } ... @defer { name kept: waits(name: "kept") } } }`))
      expect(results.slice(1)).toEqual([{ completed: [{ id: "0", errors: [error("user", "fails")] }], hasNext: true }])
      // Its place is free for the other one.
      expect(events).toEqual(["user", "lost starts", "lost is interrupted", "kept starts"])
      yield* open
      yield* Fiber.join(fiber)
      expect(results.slice(2)).toEqual([{ incremental: [{ id: "1", data: { name: "Ann" } }, { id: "1", data: { kept: "kept" } }], completed: [{ id: "1" }], hasNext: false }])
    }))

  it.effect("bring the parts inside them for each of these, so that one that fails or waits keeps nothing from another", () =>
    Effect.gen(function*() {
      const { fiber, open, results } = yield* Effect.flatMap(Effect.sync(() => makeApi()), (api) =>
        Effect.map(reading(api.stream(`{ user { id ... @defer(label: "a") { ...H waits } ... @defer(label: "b") { ...H } } } ${nested}`)), (read) => ({ ...read, open: api.open })))
      const friend = [
        { pending: [{ id: "2", path: ["user", "friend"], label: "g" }], incremental: [{ id: "1", data: { friend: {} } }], completed: [{ id: "1" }], hasNext: true },
        { incremental: [{ id: "2", data: { name: "Bo" } }], completed: [{ id: "2" }], hasNext: true }
      ]
      expect(results.slice(1)).toEqual(friend)
      yield* open
      yield* Fiber.join(fiber)
      expect(results.slice(3)).toEqual([{ incremental: [{ id: "0", data: { waits: "waits" } }], completed: [{ id: "0" }], hasNext: false }])

      const failing = yield* makeApi().run(`{ user { id ... @defer(label: "a") { ...H failsAll } ... @defer(label: "b") { ...H } } } ${nested}`)
      expect(failing.flatMap((result) => "incremental" in result ? result.incremental : [])).toEqual([{ id: "1", data: { friend: {} } }, { id: "2", data: { name: "Bo" } }])
      expect(failing.flatMap((result) => "completed" in result ? result.completed : [])).toEqual(expect.arrayContaining([{ id: "0", errors: [error("user", "failsAll")] }, { id: "1" }, { id: "2" }]))
    }))

  it.effect("that failed before a later one is announced fail that one when it is", () =>
    Effect.gen(function*() {
      const { open, stream } = makeApi()
      const { fiber, results } = yield* reading(stream(`{ user { id ... @defer(label: "a") { failsAll } ... @defer(label: "b") { waits ... @defer(label: "c") { failsAll } } } }`))
      const errors = [error("user", "failsAll")]
      expect(results.slice(1)).toEqual([{ completed: [{ id: "0", errors }], hasNext: true }])
      yield* open
      yield* Fiber.join(fiber)
      expect(results.flatMap((result) => "completed" in result ? result.completed ?? [] : [])).toEqual([{ id: "0", errors }, { id: "1" }, { id: "2", errors }])
    }))
})

describe("fields of a @defer that are inside an object that comes earlier", () => {
  it.effect("say where they belong below the place of the part", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run("{ user { id friend { id } ... @defer { name friend { name } } } }")).toEqual([
        { data: { user: { id: "1", friend: { id: "2" } } }, pending: [{ id: "0", path: ["user"] }], hasNext: true },
        { incremental: [{ id: "0", subPath: ["friend"], data: { name: "Bo" } }, { id: "0", data: { name: "Ann" } }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))

  it.effect("say so for each item, also of lists in lists, and when the items only have properties", () =>
    Effect.gen(function*() {
      expect(yield* makeApi({}, 2).run("{ users { id } pairs { id } ... @defer { users { name } pairs { name } } }")).toEqual([
        { data: { users: [{ id: "0" }, { id: "1" }], pairs: [[{ id: "a" }, { id: "b" }], [{ id: "c" }]] }, pending: [{ id: "0", path: [] }], hasNext: true },
        {
          incremental: [
            { id: "0", subPath: ["users", 0], data: { name: "n0" } },
            { id: "0", subPath: ["users", 1], data: { name: "n1" } },
            { id: "0", subPath: ["pairs", 0, 0], data: { name: "A" } },
            { id: "0", subPath: ["pairs", 0, 1], data: { name: "B" } },
            { id: "0", subPath: ["pairs", 1, 0], data: { name: "C" } }
          ],
          completed: [{ id: "0" }],
          hasNext: false
        }
      ])
    }))

  it.effect("belong to the item of a list in which their @defer starts", () =>
    Effect.gen(function*() {
      const [first, second] = yield* makeApi().run("{ pairs { friend { id } ... @defer { friend { name } } } }")
      const places = [[0, 0], [0, 1], [1, 0]]
      expect(first).toMatchObject({ pending: places.map((place, index) => ({ id: `${index}`, path: ["pairs", ...place] })) })
      expect(second).toMatchObject({ incremental: places.map((_, index) => ({ id: `${index}`, subPath: ["friend"], data: { name: "Bo" } })), completed: [{ id: "0" }, { id: "1" }, { id: "2" }] })
    }))

  it.effect("come after the object that they are in, when a part brings that", () =>
    Effect.gen(function*() {
      const results = yield* makeApi().run(`{ user { id ... @defer(label: "a") { friend { id } } ... @defer(label: "b") { friend { id name } } } }`)
      expect(results.slice(1)).toEqual([
        { incremental: [{ id: "0", data: { friend: { id: "2" } } }], completed: [{ id: "0" }], hasNext: true },
        { incremental: [{ id: "1", subPath: ["friend"], data: { name: "Bo" } }], completed: [{ id: "1" }], hasNext: false }
      ])
    }))

  it.effect("are sent with the part whose place is nearest", () =>
    Effect.gen(function*() {
      const results = yield* makeApi().run(`{ ... @defer(label: "far") { user { friend { friend { id } } } } user { id ... @defer(label: "near") { friend { friend { id } } } } }`)
      expect(results.flatMap((result) => "incremental" in result ? result.incremental ?? [] : [])).toEqual([{ id: "1", data: { friend: { friend: { id: "2" } } } }])
      expect(results[0]).toMatchObject({ pending: [{ id: "0", path: [] }, { id: "1", path: ["user"] }] })
    }))

  it.effect("are interrupted when their part fails for another object", () =>
    Effect.gen(function*() {
      const { events, open, stream } = makeApi()
      const { fiber, results } = yield* reading(stream("{ user { id friend { id } ... @defer { failsAll friend { waits } } ... @defer { kept: waits(name: \"kept\") } } }"))
      expect(results.slice(1)).toEqual([{ completed: [{ id: "0", errors: [error("user", "failsAll")] }], hasNext: true }])
      expect(events).toContain("waits is interrupted")
      yield* open
      yield* Fiber.join(fiber)
      expect(results.at(-1)).toMatchObject({ completed: [{ id: "1" }], hasNext: false })
    }))

  it.effect("are not divided again by a @defer that repeats what its part has", () =>
    Effect.gen(function*() {
      expect((yield* makeApi().run("{ user { id ... @defer { friend { id ... @defer { id name } } } } }")).slice(1)).toEqual([
        { pending: [{ id: "1", path: ["user", "friend"] }], incremental: [{ id: "0", data: { friend: { id: "2" } } }], completed: [{ id: "0" }], hasNext: true },
        { incremental: [{ id: "1", data: { name: "Bo" } }], completed: [{ id: "1" }], hasNext: false }
      ])
    }))

  it.effect("come later only where a @defer is around them, also when other places use the same fragments below a union", () =>
    Effect.gen(function*() {
      const document = "{ one: user { ...P ...Q @defer } two: user { ...P ...Q } } fragment P on User { member { ... on User { id } } } fragment Q on User { member { ... on User { name } } }"
      expect(yield* makeApi().run(document)).toEqual([
        { data: { one: { member: { id: "1" } }, two: { member: { id: "1", name: "Ann" } } }, pending: [{ id: "0", path: ["one"] }], hasNext: true },
        { incremental: [{ id: "0", subPath: ["member"], data: { name: "Ann" } }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))

  it.effect("fail their part, and leave the object as it came", () =>
    Effect.gen(function*() {
      const [first, second] = yield* makeApi().run("{ user { id friend { id } ... @defer { name friend { failsAll } } } }")
      expect(first).toMatchObject({ data: { user: { id: "1", friend: { id: "2" } } } })
      expect(second).toEqual({ completed: [{ id: "0", errors: [error("user", "friend", "failsAll")] }], hasNext: false })
    }))
})

describe("a @stream", () => {
  it.effect("sends the first items with the list and the others after it, with its label and place", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run(`{ users @stream(initialCount: 1, label: "more") { id } }`)).toEqual([
        { data: { users: [{ id: "0" }] }, pending: [{ id: "0", path: ["users"], label: "more" }], hasNext: true },
        { incremental: [{ id: "0", items: [{ id: "1" }, { id: "2" }] }], completed: [{ id: "0" }], hasNext: false }
      ])
      // Without a number the list starts empty.
      expect(yield* makeApi().run("{ numbers @stream }")).toEqual([
        { data: { numbers: [] }, pending: [{ id: "0", path: ["numbers"] }], hasNext: true },
        { incremental: [{ id: "0", items: [0, 1, 2] }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))

  it.effect.each([
    ["has all items already", "{ numbers @stream(initialCount: 3) }", { numbers: [0, 1, 2] }],
    ["asks for more items than there are", "{ numbers @stream(initialCount: 9) }", { numbers: [0, 1, 2] }],
    ["is not active", "{ numbers @stream(if: false, initialCount: -1) }", { numbers: [0, 1, 2] }],
    ["has no list", "{ nothing @stream(initialCount: -1) }", { nothing: null }]
  ] as const)("gives one result when it %s", ([, document, data]) =>
    Effect.gen(function*() {
      expect(yield* makeApi().run(document)).toEqual([{ data }])
    }))

  it.effect("reads its arguments from variables, and one without a value is as left out", () =>
    Effect.gen(function*() {
      const document = "query ($if: Boolean = true, $count: Int = 1) { numbers @stream(if: $if, initialCount: $count) }"
      const first = (variables: Gql.Variables) => Effect.map(makeApi().run(document, variables), ([result]) => result !== undefined && "data" in result ? result.data : undefined)
      expect(yield* first({})).toEqual({ numbers: [0] })
      expect(yield* first({ count: 2 })).toEqual({ numbers: [0, 1] })
      expect(yield* first({ if: false })).toEqual({ numbers: [0, 1, 2] })
    }))

  it.effect.each([
    ["a negative number of items", { count: -1 }, `The argument "initialCount" of "@stream" may not be negative`, 60],
    ["null as the number of items", { count: null }, `The argument "initialCount" of "@stream" may not be null`, 99],
    ["null as its condition", { if: null }, `The argument "if" of "@stream" may not be null`, 80]
  ] as const)("with %s is an error of its field, and leaves the others", ([, variables, message, column]) =>
    Effect.gen(function*() {
      const document = "query ($if: Boolean = true, $count: Int = 1) { user { id } numbers @stream(if: $if, initialCount: $count) }"
      const [result, ...others] = yield* makeApi().run(document, variables)
      expect(others).toEqual([])
      expect(result).toEqual({ data: { user: { id: "1" }, numbers: null }, errors: [{ message, path: ["numbers"], locations: [{ line: 1, column }] }] })
    }))

  it.effect("has the items that the resolver gave, also when the application changes its list after that", () =>
    Effect.gen(function*() {
      const kept = [1, 2, 3, 4]
      const query = {
        kept: Gql.field({ output: Gql.list(Gql.nonNull(Gql.Int)), resolve: () => Effect.succeed(kept) }),
        change: Gql.field({ output: Gql.Boolean, resolve: () => Effect.sync(() => kept.splice(1, 1, 9).length === 1) })
      }
      const compiled = yield* Gql.compile(Gql.schema({ query, directives: [Gql.stream] }))
      const empty = Effect.sync(() => {
        kept.length = 0
      })
      const results = yield* Stream.runCollect(Stream.tap(executeIncrementally(compiled, { document: "{ kept @stream(initialCount: 1) change }" }), () => empty))
      expect(results).toEqual([
        { data: { kept: [1], change: true }, pending: [{ id: "0", path: ["kept"] }], hasNext: true },
        { incremental: [{ id: "0", items: [2, 3, 4] }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))

  it.effect("loses only the item that cannot be read", () =>
    Effect.gen(function*() {
      const list = Object.defineProperty([1, 2, 3], 1, {
        get: () => {
          throw new Error("No item here")
        }
      })
      const compiled = yield* Gql.compile(Gql.schema({ query: { list: Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed(list) }) }, directives: [Gql.stream] }))
      const results = yield* Stream.runCollect(executeIncrementally(compiled, { document: "{ list @stream(initialCount: 1) }" })).pipe(Effect.provide(Logger.layer([])))
      expect(results.slice(1)).toMatchObject([
        { incremental: [{ id: "0", items: [null, 3], errors: [{ message: "Internal error", path: ["list", 1] }] }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))

  it.effect("starts nothing for the other items before the client has the first ones", () =>
    Effect.gen(function*() {
      const { events, note, stream } = makeApi()
      yield* Stream.runForEach(stream("{ all @stream(initialCount: 1) { friends { id } } }"), (result) => note(`a result comes, ${"hasNext" in result && result.hasNext ? "and not the last" : "the last"}`))
      expect(events).toEqual(["friends", "a result comes, and not the last", "friends", "friends", "a result comes, the last"])
    }))

  it.effect("sends items when they are ready, and never before one that is in front of them", () =>
    Effect.gen(function*() {
      const { open, stream } = makeApi({}, 2)
      const { fiber, results } = yield* reading(stream("{ all @stream { id slow } }"))
      expect(results.slice(1)).toEqual([{ incremental: [{ id: "0", items: [{ id: "0", slow: "0" }] }], hasNext: true }])
      yield* open
      yield* Fiber.join(fiber)
      expect(results.slice(2)).toEqual([{ incremental: [{ id: "0", items: [{ id: "1", slow: "1" }] }], completed: [{ id: "0" }], hasNext: false }])
    }))

  it.effect("ends at an item that may not be null, after the items before it", () =>
    Effect.gen(function*() {
      const { open, stream } = makeApi({}, 4)
      const { fiber, results } = yield* reading(stream("{ all @stream { id slow } }"))
      yield* open
      yield* Fiber.join(fiber)
      expect(results.at(-1)).toEqual({ incremental: [{ id: "0", items: [{ id: "1", slow: "1" }] }], completed: [{ id: "0", errors: [{ message: "It failed", path: ["all", 2, "slow"], locations: [{ line: 1, column: 20 }] }] }], hasNext: false })
      // These are read together.
      expect((yield* makeApi({}, 4).run("{ strict @stream(initialCount: 1) { id name } }")).slice(1)).toEqual([
        { incremental: [{ id: "0", items: [{ id: "1", name: "n1" }] }], completed: [{ id: "0", errors: [{ message: "The value of this field may not be null", path: ["strict", 2, "name"], locations: [{ line: 1, column: 40 }] }] }], hasNext: false }
      ])
    }))

  it.effect("interrupts its other items when one of them ends it", () =>
    Effect.gen(function*() {
      // Another part still runs, so the end of the response is not what interrupts them.
      const { events, open, stream } = makeApi()
      const { fiber, results } = yield* reading(stream("{ user { id ... @defer { waits } } all @stream { fragile } }"))
      expect(results.slice(1)).toMatchObject([{ completed: [{ id: "1", errors: [{ path: ["all", 0, "fragile"] }] }], hasNext: true }])
      expect(events.filter((event) => event.endsWith("is interrupted")).toSorted()).toEqual(["1 is interrupted", "2 is interrupted"])
      yield* open
      yield* Fiber.join(fiber)
    }))

  it.effect("starts nothing behind an item that ends it, while one in front of that still runs", () =>
    Effect.gen(function*() {
      const { events, open, stream } = makeApi({ concurrency: 5 }, 30)
      const { fiber, results } = yield* reading(stream("{ all @stream { slow waits } }"))
      // The third item has failed, and the first two wait.
      expect(events.filter((event) => event === "waits starts")).toHaveLength(5)
      expect(events.filter((event) => event === "waits is interrupted")).toHaveLength(3)
      expect(results).toHaveLength(1)
      yield* open
      yield* Fiber.join(fiber)
      expect(results.slice(1)).toEqual([
        { incremental: [{ id: "0", items: [{ slow: "0", waits: "waits" }, { slow: "1", waits: "waits" }] }], completed: [{ id: "0", errors: [{ message: "It failed", path: ["all", 2, "slow"], locations: [{ line: 1, column: 17 }] }] }], hasNext: false }
      ])
      expect(events.filter((event) => event === "waits starts")).toHaveLength(5)
    }))

  it.effect("ends at the first of two items that may not be null, with the error of that one", () =>
    Effect.gen(function*() {
      const completed = [{ id: "0", errors: [{ message: "The value of this field may not be null", path: ["gaps", 2], locations: [{ line: 1, column: 3 }] }] }]
      expect((yield* makeApi().run("{ gaps @stream(initialCount: 1) }")).slice(1)).toEqual([{ incremental: [{ id: "0", items: [1] }], completed, hasNext: false }])
      expect((yield* makeApi().run("{ gaps @stream(initialCount: 2) }")).slice(1)).toEqual([{ completed, hasNext: false }])
    }))

  it.effect("ends without the errors that a null stopped inside the item that ends it", () =>
    Effect.gen(function*() {
      expect((yield* makeApi().run("{ all @stream { failsAll friend { failsAll } } }")).slice(1)).toEqual([
        { completed: [{ id: "0", errors: [{ message: "It failed", path: ["all", 0, "failsAll"], locations: [{ line: 1, column: 17 }] }] }], hasNext: false }
      ])
    }))

  it.effect("leaves out the parts inside an item that an error makes null", () =>
    Effect.gen(function*() {
      const { events, stream } = makeApi({}, 1)
      // What `waits` would wait for never comes, so this does not wait for the end.
      const { results } = yield* reading(stream("{ users @stream { failsAll friend { id ... @defer { waits } } friends @stream { id } } }"))
      expect(results.slice(1)).toEqual([{ incremental: [{ id: "0", items: [null], errors: [expect.objectContaining({ path: ["users", 0, "failsAll"] })] }], completed: [{ id: "0" }], hasNext: false }])
      expect(events).not.toContain("waits starts")
    }))

  it.effect("completes items together that only need what a resolver returned", () =>
    Effect.gen(function*() {
      // One at a time, 100 items would need 100 results.
      expect(yield* makeApi({ concurrency: 1 }, 100).run("{ numbers @stream all { id } }")).toHaveLength(3)
    }))

  it.effect("keeps an item that an error makes null, with that error", () =>
    Effect.gen(function*() {
      expect((yield* makeApi({}, 2).run("{ users @stream(initialCount: 1) { id failsAll } }")).slice(1)).toEqual([
        { incremental: [{ id: "0", items: [null], errors: [{ message: "It failed", path: ["users", 1, "failsAll"], locations: [{ line: 1, column: 39 }] }] }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))

  it.effect("is for the list of its field, and not for the lists in that one", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run("{ pairs @stream(initialCount: 1) { id } }")).toEqual([
        { data: { pairs: [[{ id: "a" }, { id: "b" }]] }, pending: [{ id: "0", path: ["pairs"] }], hasNext: true },
        { incremental: [{ id: "0", items: [[{ id: "c" }]] }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))

  it.effect("announces what is inside an item with that item", () =>
    Effect.gen(function*() {
      expect(yield* makeApi({}, 2).run(`{ users @stream(initialCount: 1) { id friends @stream(initialCount: 1) { id } ... @defer { name } } }`)).toEqual([
        { data: { users: [{ id: "0", friends: [{ id: "2" }] }] }, pending: [{ id: "0", path: ["users", 0] }, { id: "1", path: ["users", 0, "friends"] }, { id: "2", path: ["users"] }], hasNext: true },
        expect.objectContaining({
          pending: [{ id: "3", path: ["users", 1] }, { id: "4", path: ["users", 1, "friends"] }],
          incremental: expect.arrayContaining([{ id: "0", data: { name: "n0" } }, { id: "1", items: [{ id: "3" }] }, { id: "2", items: [{ id: "1", friends: [{ id: "2" }] }] }])
        }),
        { incremental: [{ id: "3", data: { name: "n1" } }, { id: "4", items: [{ id: "3" }] }], completed: [{ id: "3" }, { id: "4" }], hasNext: false }
      ])
    }))

  it.effect("inside a @defer starts when that one arrives, and never when it fails", () =>
    Effect.gen(function*() {
      const inside = "friends @stream(initialCount: 1) { id ... @defer { name } }"
      expect((yield* makeApi().run(`{ user { id ... @defer { ${inside} } } }`)).slice(1)).toEqual([
        { pending: [{ id: "1", path: ["user", "friends", 0] }, { id: "2", path: ["user", "friends"] }], incremental: [{ id: "0", data: { friends: [{ id: "2" }] } }], completed: [{ id: "0" }], hasNext: true },
        { pending: [{ id: "3", path: ["user", "friends", 1] }], incremental: [{ id: "1", data: { name: "Bo" } }, { id: "2", items: [{ id: "3" }] }], completed: [{ id: "1" }, { id: "2" }], hasNext: true },
        { incremental: [{ id: "3", data: { name: "Cy" } }], completed: [{ id: "3" }], hasNext: false }
      ])
      expect((yield* makeApi().run(`{ user { id ... @defer { failsAll ${inside} } } }`)).slice(1)).toEqual([
        { completed: [{ id: "0", errors: [error("user", "failsAll")] }], hasNext: false }
      ])
    }))

  it.effect("that two parts share starts once, with the first of these that arrives", () =>
    Effect.gen(function*() {
      const document = "{ user { id ... @defer { ...F failsAll } ... @defer { ...F } } } fragment F on User { friends @stream { id ... @defer { name } } }"
      const results = yield* makeApi().run(document)
      expect(results.flatMap((result) => "pending" in result ? result.pending ?? [] : []).map(({ path }) => path)).toEqual([["user"], ["user"], ["user", "friends"], ["user", "friends", 0], ["user", "friends", 1]])
      expect(results.at(-1)).toMatchObject({ incremental: [{ data: { name: "Bo" } }, { data: { name: "Cy" } }], hasNext: false })
      // What is in an item waits for the item, and not for these parts, so it does not come for each of them.
      const both = yield* makeApi().run(document.replace(" failsAll", ""))
      expect(both.flatMap((result) => "pending" in result ? result.pending ?? [] : [])).toHaveLength(5)
    }))

  it.effect("sends the whole list when that belongs below the place of its part, because clients lose items there", () =>
    Effect.gen(function*() {
      const decided: Array<boolean> = []
      const results = yield* Stream.runCollect(makeApi().stream("{ user { friend { id } ... @defer { friend { friends @stream(label: \"more\") { id } } } } }", { onDecided: (_, isIgnored) => decided.push(isIgnored) }))
      expect(results.slice(1)).toEqual([{ incremental: [{ id: "0", subPath: ["friend"], data: { friends: [{ id: "2" }, { id: "3" }] } }], completed: [{ id: "0" }], hasNext: false }])
      expect(decided.filter((isIgnored) => isIgnored)).toHaveLength(1)
      expect((yield* makeApi().run("{ user { friend { id } ... @defer { friend { friend { friends @stream { id } } } } } }")).slice(1)).toHaveLength(1)
      // An error is not left out.
      expect((yield* makeApi().run("{ user { friend { id } ... @defer { friend { friends @stream(initialCount: -1) { id } } } } }")).slice(1)).toMatchObject([
        { incremental: [{ data: { friends: null }, errors: [{ path: ["user", "friend", "friends"] }] }] }
      ])
    }))

  it.effect("is ignored only where its list belongs below the place of a part, also when another place has the same selections", () =>
    Effect.gen(function*() {
      const document = `{ user { early: member { ... on User { id } } ... @defer { early: member { ...F } late: member { ...F } } } }
        fragment F on Self { ... on User { member { ... on User { friends @stream { id } } } } }`
      const friends = [{ id: "2" }, { id: "3" }]
      expect((yield* makeApi().run(document)).slice(1)).toEqual([
        {
          pending: [{ id: "1", path: ["user", "late", "member", "friends"] }],
          incremental: [
            { id: "0", subPath: ["early"], data: { member: { friends } } },
            { id: "0", data: { late: { member: { friends: [] } } } }
          ],
          completed: [{ id: "0" }],
          hasNext: true
        },
        { incremental: [{ id: "1", items: friends }], completed: [{ id: "1" }], hasNext: false }
      ])
    }))

  it.effect("sends the errors of all items that come together", () =>
    Effect.gen(function*() {
      const errors = [error("all", 0, "fails"), error("all", 1, "fails"), error("all", 2, "fails")]
      expect((yield* makeApi().run("{ all @stream { fails } }")).slice(1)).toEqual([
        { incremental: [{ id: "0", items: [{ fails: null }, { fails: null }, { fails: null }], errors }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))

  it.effect("is not announced when a null takes the place of its list", () =>
    Effect.gen(function*() {
      expect(yield* makeApi().run("{ user { friends @stream { id } failsAll } }")).toEqual([{ data: { user: null }, errors: [error("user", "failsAll")] }])
    }))

  it.effect("gives every item of a long list once and in order, and lets another list have its turn", () =>
    Effect.gen(function*() {
      const { run } = makeApi({ concurrency: 2 }, 260)
      const results = yield* run("{ numbers @stream(initialCount: 3) more: numbers @stream all @stream(initialCount: 120) { id friend { id } } }")
      const itemsOf = (id: string) => results.flatMap((result) => "incremental" in result ? result.incremental ?? [] : []).flatMap((entry) => entry.id === id && "items" in entry ? entry.items : [])
      const indexes = Array.from({ length: 260 }, (_, index) => index)
      expect(itemsOf("0")).toEqual(indexes.slice(3))
      expect(itemsOf("1")).toEqual(indexes)
      expect(itemsOf("2")).toEqual(indexes.slice(120).map((index) => ({ id: `${index}`, friend: { id: "2" } })))
      // The second list does not wait for the end of the first one.
      expect(results[1]).toMatchObject({ incremental: [{ id: "0" }, { id: "1" }] })
    }))

  it.effect("fails when its items are too much work, and the client keeps those that it has", () =>
    Effect.gen(function*() {
      const results = yield* makeApi({ concurrency: 1, limits: { work: 200, listSize: 1 } }, 400).run("{ numbers @stream(initialCount: 1) }")
      expect(results[0]).toMatchObject({ data: { numbers: [0] } })
      expect(results.at(-1)).toEqual({ completed: [{ id: "0", errors: [{ message: tooMuch(200) }] }], hasNext: false })
      expect(results.length).toBeGreaterThan(2)
    }))

  it.effect("holds no more items behind a slow one than the limit of work allows, and then fails", () =>
    Effect.gen(function*() {
      const { events, open, stream } = makeApi({ limits: { work: 300, listSize: 1 } }, 1_000)
      const { fiber, results } = yield* reading(stream("{ users @stream { slow friend { id } } }"))
      yield* turns
      // The second item waits, so nothing after the first one is sent.
      expect(results.slice(2)).toEqual([{ completed: [{ id: "0", errors: [{ message: tooMuch(300) }] }], hasNext: false }])
      const held = events.filter((event) => event === "friend").length
      expect(held).toBeGreaterThan(20)
      expect(held).toBeLessThan(300)
      yield* open
      yield* Fiber.join(fiber)
    }))

  it.effect("fails when the announcements inside an item are too much work, and then does not give that item", () =>
    Effect.gen(function*() {
      const { run } = makeApi({ limits: { work: 300, listSize: 1 } })
      const results = yield* run(`{ users @stream(initialCount: 3) { id } all @stream { id ... @defer(label: "${"b".repeat(60_000)}") { name } } }`)
      expect(results.slice(1)).toEqual([{ completed: [{ id: "0", errors: [{ message: tooMuch(300) }] }], hasNext: false }])
      const others = yield* run(`{ all @stream { friends @stream(label: "${"b".repeat(60_000)}") { id } } }`)
      expect(others.slice(1)).toEqual([{ completed: [{ id: "0", errors: [{ message: tooMuch(300) }] }], hasNext: false }])
    }))
})

describe("planning a document with @defer", () => {
  it.effect("ignores the uses that it finds after it has read more than the limit of selections, and refuses nothing", () =>
    Effect.gen(function*() {
      // Each of these reads the fragment again, because it can be a part of its own.
      const fields = Array.from({ length: 10 }, (_, index) => `a${index}: id`).join(" ")
      const document = `{ one: user { ${"...F @defer ".repeat(30)} } two: user { id ... @defer { name } } } fragment F on User { ${fields} }`
      expect((yield* makeApi().run(document))[0]).toMatchObject({ data: { one: {}, two: { id: "1" } }, pending: Array.from({ length: 31 }, () => ({})) })
      const [first] = yield* makeApi({ limits: { selections: 200 } }).run(document)
      expect(first).toMatchObject({ data: { two: { id: "1", name: "Ann" } } })
    }))

  it("reads the same selections in the same part once, also when two fields bring them at each level", () => {
    const levels = Array.from({ length: 20 }, (_, index) => `fragment F${index} on User { friend { ...F${index + 1} } friend { ...F${index + 1} } }`)
    const { below, fields } = divideRoot(`{ ... @defer { ...F0 } } ${levels.join(" ")} fragment F20 on User { id }`)
    let now = fields
    for (let depth = 1; depth <= 20; depth++) {
      const { fields: next, read } = below(now.get("friend")?.below ?? { sources: [], given: new Set() }, depth)
      // Two fields that each spread a fragment with at most two selections.
      expect(read).toBeLessThanOrEqual(2 + 2 * 2)
      now = next
    }
    expect([...now.keys()]).toEqual(["id"])
  })

  it("reads what is left once when it has read too much, and then gives it with the object", () => {
    const uses = Array.from({ length: 50 }, () => "... @defer { friend { ...F } }").join(" ")
    const names = Array.from({ length: 10 }, (_, index) => `a${index}`)
    // The root takes 100 of these.
    const { below, decided, fields } = divideRoot(`{ ${uses} } fragment F on User { ${names.map((name) => `${name}: id`).join(" ")} }`, 120)
    const { fields: divided, read } = below(fields.get("friend")?.below ?? { sources: [], given: new Set() }, 1)
    expect([...divided].map(([name, { part }]) => [name, part])).toEqual(names.map((name) => [name, undefined]))
    // Two of them with a record of their own, and then each of the others, with the fragment once.
    expect(read).toBe(2 * 11 + 48 + 10)
    // All have a place at the root, and 48 of them are ignored below it.
    expect(decided).toEqual([...Array.from({ length: 50 }, () => false), ...Array.from({ length: 48 }, () => true)])
  })

  it("reads a fragment once for each @defer around it, also when these double at each level", () => {
    const levels = Array.from({ length: 20 }, (_, index) => `fragment F${index} on User { ...F${index + 1} @defer ...F${index + 1} @defer }`)
    const { fields, read } = divideRoot(`{ ...F0 @defer } ${levels.join(" ")} fragment F20 on User { id }`)
    expect([...fields.keys()]).toEqual(["id"])
    // One for the operation, two in each of the 20 fragments that are read twice, and the field twice.
    expect(read).toBeLessThanOrEqual(1 + 20 * 2 * 2 + 2)
  })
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
  it.effect.each([
    ["@defer", "{ user { ...F } } fragment F on User { id ... @defer { name } }", { data: { name: "Ann" } }],
    ["@stream", "{ user { ...F } } fragment F on User { friends @stream { id } }", { items: [{ id: "2" }, { id: "3" }] }]
  ] as const)("come also when only a fragment with a name has %s", ([, document, later]) =>
    Effect.gen(function*() {
      expect(yield* makeApi().run(document)).toMatchObject([{ hasNext: true }, { incremental: [later], hasNext: false }])
    }))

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

  it.effect("give their place to others when nothing needs them any more", () =>
    Effect.gen(function*() {
      const { events, open, state, stream } = makeApi({ concurrency: 2 })
      // The first part fails while its field of the friend still runs, and then the second one has two tasks to run.
      const { fiber } = yield* reading(stream("{ user { id friend { id } ... @defer { failsAll friend { lost: waits(name: \"lost\") } } ... @defer { one: waits(name: \"one\") friend { two: waits(name: \"two\") } } } }"))
      expect(events).toContain("lost is interrupted")
      expect(events.filter((event) => event === "one starts" || event === "two starts")).toHaveLength(2)
      expect(state.running).toBe(2)
      yield* open
      yield* Fiber.join(fiber)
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

  it.effect.each([
    ["a field of a @defer", "{ user { id ... @defer { fails } } }"],
    ["an item of a @stream", "{ users @stream { fails } }"],
    ["the end of a @stream", "{ all @stream { failsAll } }"]
  ] as const)("count for the outcome of the operation, which is counted once, with an error in %s", ([, document]) =>
    Effect.gen(function*() {
      expect(yield* outcomesOf(makeApi().run(document))).toEqual([["partial", 1]])
    }))

  it.effect("count as stopped when one of them needs too much work", () =>
    Effect.gen(function*() {
      const document = `{ user { id ... @defer { name ... @defer(label: "${"b".repeat(60_000)}") { friend { id } } } } }`
      expect(yield* outcomesOf(makeApi({ limits: { work: 300 } }).run(document))).toEqual([["stopped", 1]])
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
    ["1,000 values in the items of a @stream", `{ root { items @stream { ${twenty(long)} } } }`, 15, 300, 10],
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

  it.effect("says in a part of a mutation that nothing is undone", () =>
    Effect.gen(function*() {
      const document = `mutation { user { id ... @defer { name ... @defer(label: "${"b".repeat(60_000)}") { friend { id } } } } }`
      const errors = [{ message: `${tooMuch(300)}. What it wrote before that is not undone` }]
      expect((yield* makeApi({ limits: { work: 300 } }).run(document)).slice(1)).toEqual([{ completed: [{ id: "0", errors }], hasNext: false }])
    }))

  it.effect("counts what a document repeats: the parts that share a field, the places below a part, and the reading for each part", () =>
    Effect.gen(function*() {
      const limit = Effect.fnUntraced(function*(document: string) {
        for (let work = 10; work < 2_000; work += 10) {
          const results = yield* makeApi({ limits: { work, listSize: 1 } }, 20).run(document)
          if (!JSON.stringify(results).includes("more work than the limit")) return work
        }
        return Number.POSITIVE_INFINITY
      })
      // Both have 20 parts and as many fields.
      const apart = yield* limit(`{ user { id friend { id } ${many((index) => `a${index}: id`)} } }`)
      const shared = yield* limit(`{ user { id friend { id } ${many((index) => `a${index}: id name`)} } }`)
      expect(shared - apart).toBeGreaterThanOrEqual(40)
      const near = yield* limit("{ users { id ... @defer { name } } }")
      const below = yield* limit("{ users { id } ... @defer { users { name } } }")
      const without = yield* limit("{ users { id name } }")
      // A place takes as much as the notice of a part.
      expect([near, below].map((work) => work - without > 60)).toEqual([true, true])
      const fields = Array.from({ length: 10 }, (_, index) => `b${index}: id`).join(" ")
      const read = yield* limit(`{ user { ${"...F @defer ".repeat(20)} } } fragment F on User { ${fields} }`)
      expect(read).toBeGreaterThan(20 * 10 + 20 * 4)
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

  it.effect("ends the execution also while a client has a result that it did not take, and keeps that result and the last one for it", () =>
    Effect.gen(function*() {
      const { events, note, stream } = makeApi({ concurrency: 2 }, 1_000)
      const taken = Deferred.makeUnsafe<void>()
      const services = Layer.effectDiscard(Effect.acquireRelease(Effect.void, () => note("released")))
      const results: Array<unknown> = []
      const response = stream("{ all @stream(initialCount: 1) { friend { id } } }", { timeout: "30 seconds", services })
      const fiber = yield* Effect.forkChild(Stream.runForEach(response, (result) => Effect.andThen(Effect.sync(() => results.push(result)), Deferred.await(taken))))
      yield* turns
      const before = events.length
      // One item comes at once, and then what two tasks give before the client is asked to take it.
      expect(before).toBeLessThan(10)
      yield* TestClock.adjust("29 seconds")
      yield* turns
      expect(events).toHaveLength(before)
      yield* TestClock.adjust("1 second")
      yield* turns
      expect(events.slice(before)).toEqual(["released"])
      yield* Deferred.succeed(taken, undefined)
      yield* Fiber.join(fiber)
      expect(results.length).toBe(3)
      expect(results[1]).toMatchObject({ incremental: [{ id: "0" }], hasNext: true })
      expect(results[2]).toEqual({ completed: [{ id: "0", errors: [{ message }] }], hasNext: false })
      expect(events.slice(before)).toEqual(["released"])
    }))

  it.effect("has an execution behind it that waits for the client to take each result but the last", () =>
    Effect.gen(function*() {
      const { events, note, stream } = makeApi()
      const services = Layer.effectDiscard(Effect.acquireRelease(Effect.void, () => note("released")))
      const response = stream("{ user { id ... @defer { name ... @defer { friend { id } } } } }", { services })
      const metrics = yield* Effect.gen(function*() {
        // The client needs 20 seconds for each of the three results.
        yield* Stream.runForEach(response, () => turns.pipe(Effect.andThen(TestClock.adjust("20 seconds")), Effect.andThen(note("a client is ready"))))
        return yield* Metric.snapshot
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()))
      // The second result waits for the first 20 seconds. The third one is ready directly after that, and nothing is left to do.
      expect(events).toEqual(["user", "a client is ready", "friend", "released", "a client is ready", "a client is ready"])
      expect(metrics.find(({ id }) => id === "graphql_operation_duration")).toMatchObject({ attributes: { type: "query", outcome: "success" }, state: { count: 1, sum: 20_000 } })
    }))

  it.effect.each([
    ["before the first result", "{ user { waits ... @defer { name } } }"],
    ["after it", "{ user { id ... @defer { waits } } }"]
  ] as const)("%s has the outcome that it has for `execute` over HTTP", ([, document]) =>
    Effect.gen(function*() {
      const metrics = yield* Effect.gen(function*() {
        const { fiber } = yield* reading(makeApi().stream(document, { timeout: "30 seconds" }))
        yield* TestClock.adjust("30 seconds")
        yield* Fiber.join(fiber)
        return yield* Metric.snapshot
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()))
      expect(metrics.flatMap(({ attributes = {} }) => "outcome" in attributes ? [attributes["outcome"]] : [])).toEqual(["interrupted"])
    }))

  it.effect("fails a part that was ready too late for the client to take, and not only those that still run", () =>
    Effect.gen(function*() {
      const { open, stream } = makeApi()
      const results: Array<unknown> = []
      let isBusy = false
      const fiber = yield* Effect.forkChild(Stream.runForEach(stream("{ user { id ... @defer { name } ... @defer { waits } } }", { timeout: "30 seconds" }), (result) => Effect.suspend(() => {
        results.push(result)
        if (isBusy) return Effect.void
        isBusy = true
        return Effect.sleep("40 seconds")
      })))
      yield* turns
      yield* open
      yield* turns
      yield* TestClock.adjust("40 seconds")
      yield* Fiber.join(fiber)
      expect(results.slice(1)).toEqual([
        { incremental: [{ id: "0", data: { name: "Ann" } }], completed: [{ id: "0" }], hasNext: true },
        { completed: [{ id: "1", errors: [{ message }] }], hasNext: false }
      ])
    }))

  it.effect.each([
    ["its services take too long", Layer.effectDiscard(Effect.never), [{ data: null }]],
    ["a part of it does", Layer.empty, [{ data: {} }, { completed: [{ id: "0" }] }]]
  ] as const)("says that a mutation undoes nothing, when %s", ([, services, expected]) =>
    Effect.gen(function*() {
      const { fiber, results } = yield* reading(makeApi().stream("mutation { user { id ... @defer { waits } } }", { timeout: "30 seconds", services }))
      yield* TestClock.adjust("30 seconds")
      yield* Fiber.join(fiber)
      expect(results).toMatchObject(expected)
      expect(JSON.stringify(results.at(-1))).toContain(`${message}. What it wrote before that is not undone`)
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

  it.effect("leave no time for the operation when they take all of it, which then does not start", () =>
    Effect.gen(function*() {
      const { events, stream } = makeApi()
      const { fiber, results } = yield* reading(stream("{ user { id ... @defer { name } } }", { services: Layer.effectDiscard(Effect.sleep("10 seconds")), timeout: "10 seconds" }))
      yield* TestClock.adjust("10 seconds")
      yield* Fiber.join(fiber)
      expect(results).toEqual([{ data: null, errors: [{ message: "The operation was stopped, because it took longer than 10s" }] }])
      expect(events).toEqual([])
    }))

  it.effect("end the stream with a defect after its last result when they cannot be released", () =>
    Effect.gen(function*() {
      const services = Layer.effectDiscard(Effect.acquireRelease(Effect.void, () => Effect.die("it stays open")))
      const received: Array<unknown> = []
      const exit = yield* Effect.exit(Stream.runForEach(makeApi().stream("{ user { id ... @defer { name } } }", { services }), (result) => Effect.sync(() => {
        received.push(result)
      })))
      expect(received).toMatchObject([{ hasNext: true }, { incremental: [{ data: { name: "Ann" } }], hasNext: false }])
      expect(exit).toEqual(Exit.die("it stays open"))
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
