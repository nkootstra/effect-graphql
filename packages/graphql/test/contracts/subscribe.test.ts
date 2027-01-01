import { describe, expect, it } from "@effect/vitest"
import { Cache, Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Queue, Ref, Request, RequestResolver, Result, Schema, SchemaGetter, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as Gql from "../../src/index.ts"

class Broken extends Schema.TaggedError<Broken>()("Broken", { reason: Schema.String }) {}

const query = { one: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) }
const document = "subscription { ticks }"
const secret = "password=hunter2"

/** Writes down what happens, in the order in which it happens. */
const makeTrace = () => {
  const events: Array<string> = []
  const note = (event: string) => Effect.sync(() => {
    events.push(event)
  })
  return {
    events,
    note,
    /** A resource that says when it is there and when it is released. */
    resource: (name: string) => Effect.acquireRelease(note(`${name} opens`), () => note(`${name} closes`)),
    count: (event: string) => events.filter((other) => other === event).length
  }
}

const compile = <R>(ticks: Gql.SubscriptionField<R>, options?: Gql.CompileOptions) =>
  Gql.compile(Gql.schema({ query, subscription: { ticks } }), options)

/** The stream of a subscription that has to start. */
const started = <A, E, R>(subscribed: Effect.Effect<Result.Result<A, Gql.ExecutionResult>, E, R>) =>
  Effect.flatMap(subscribed, (result) => Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.die(new Error(JSON.stringify(result.failure))))

/** Collects the results until the stream ends, and says how it ended. */
const collect = <E, R>(stream: Stream.Stream<Gql.ExecutionResult, E, R>) => {
  const results: Array<Gql.ExecutionResult> = []
  return Effect.map(Effect.exit(Stream.runForEach(stream, (result) => Effect.sync(() => {
    results.push(result)
  }))), (exit) => ({ results, exit }))
}
const values = (results: ReadonlyArray<Gql.ExecutionResult>) => results.map(({ data }) => data?.["ticks"])

/** Counts from 1 to `last`. Both the source and its stream hold a resource. */
const counting = (last = 3) => {
  const trace = makeTrace()
  const ticks = Gql.subscription({
    output: Gql.Int,
    subscribe: () => Effect.as(trace.resource("source"), Stream.unwrap(Effect.as(trace.resource("stream"), Stream.range(1, last)))),
    resolve: (tick) => Effect.as(trace.note(`tick ${tick}`), tick)
  })
  return { ticks, trace }
}

describe("a subscription", () => {
  it.effect("gives a result for each event, with the event as the root of its operation", () =>
    Effect.gen(function*() {
      const Message = Gql.object("Message", Schema.Struct({ id: Schema.String, text: Schema.String }), {
        id: Gql.property("id", Gql.nonNull(Gql.ID)),
        shout: Gql.field({ args: { mark: Gql.withDefault(Gql.String, "!") }, output: Gql.String, resolve: ({ text }, { mark }) => Effect.succeed(text.toUpperCase() + (mark ?? "")) })
      })
      const texts: ReadonlyMap<string, string> = new Map([["1", "one"], ["2", "two"]])
      const added = Gql.subscription({
        args: { room: Gql.nonNull(Gql.ID) },
        output: Message,
        subscribe: ({ room }) => Effect.succeed(Stream.make({ room, id: "1" }, { room, id: "2" })),
        resolve: ({ id, room }, args) => Effect.succeed({ id: `${room}-${args.room}-${id}`, text: texts.get(id) ?? "" })
      })
      const compiled = yield* Gql.compile(Gql.schema({ query, subscription: { added } }))
      const stream = yield* started(Gql.subscribe(compiled, {
        document: `subscription Added($room: ID!, $mark: String) { new: added(room: $room) { ...Card } } fragment Card on Message { id shout(mark: $mark) __typename }`,
        variables: { room: "a" }
      }))

      expect(yield* collect(stream)).toEqual({
        results: [
          { data: { new: { id: "a-a-1", shout: "ONE!", __typename: "Message" } } },
          { data: { new: { id: "a-a-2", shout: "TWO!", __typename: "Message" } } }
        ],
        exit: Exit.void
      })
    }).pipe(Effect.scoped))

  it.effect("runs an operation that was prepared once, any number of times", () =>
    Effect.gen(function*() {
      const { ticks, trace } = counting(2)
      const compiled = yield* compile(ticks)
      const operation = yield* Gql.prepare(compiled, { document })
      const subscribe = Gql.subscribe(compiled, { operation })
      const [one, other] = [yield* started(subscribe), yield* started(subscribe)]
      const both = yield* Effect.all([collect(one), collect(other)], { concurrency: 2 })

      expect(both.map(({ results }) => values(results))).toEqual([[1, 2], [1, 2]])
      expect(trace.count("source opens")).toBe(2)
      expect(trace.count("source closes")).toBe(2)
    }).pipe(Effect.scoped))
})

/** A source that says when it is created. */
const recorded = (calls: Array<string>) => Gql.subscription({
  args: { from: Gql.nonNull(Gql.Int), day: Gql.scalar("Day", { codec: Schema.String.check(Schema.isMinLength(3)) }) },
  output: Gql.object("Tick", Schema.Struct({}), { many: Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed([1]) }) }),
  subscribe: () => Effect.sync(() => {
    calls.push("subscribe")
    return Stream.empty
  }),
  resolve: () => Effect.succeed({})
})

describe("a subscription that cannot start", () => {
  it.effect.each<readonly [string, Gql.Request, Gql.ExecutionResult]>([
    ["a syntax error", { document: "subscription {" }, { errors: [{ message: "Expected a name, found the end of the document", locations: [{ line: 1, column: 15 }] }] }],
    ["more than one field", { document: "subscription { a: ticks(from: 1) { many } b: ticks(from: 1) { many } }" }, { errors: [{ message: "A subscription can only select one field", locations: [{ line: 1, column: 16 }, { line: 1, column: 43 }] }] }],
    ["an operation that does not exist", { document: "subscription A { ticks(from: 1) { many } }", operationName: "B" }, { errors: [{ message: `The document has no operation with the name "B"` }] }],
    ["a query", { document: "query { one }" }, { errors: [{ message: "Only subscriptions are available here", locations: [{ line: 1, column: 1 }] }] }],
    ["a variable that is missing", { document: "subscription ($from: Int!) { ticks(from: $from) { many } }" }, { errors: [{ message: `Variable "$from" is required`, locations: [{ line: 1, column: 15 }] }] }],
    ["an argument that does not fit", { document: `subscription ($day: Day) { ticks(from: 1, day: $day) { many } }`, variables: { day: "x" } }, { errors: [{ message: `Variable "$day" is not a valid Day`, locations: [{ line: 1, column: 15 }] }] }],
    ["an estimate over the limit", { document: "subscription { ticks(from: 1) { a: many b: many c: many d: many } }" }, { errors: [{ message: "The operation can need more work than the limit of 20, if each list has 10 items", locations: [{ line: 1, column: 1 }] }] }]
  ])("because of %s creates no source", ([, request, response]) => {
    const calls: Array<string> = []
    return Effect.gen(function*() {
      const compiled = yield* compile(recorded(calls), { limits: { work: 20 } })
      expect(yield* Gql.subscribe(compiled, request)).toEqual(Result.fail(response))
      expect(calls).toEqual([])
    }).pipe(Effect.scoped)
  })

  it.effect("because of an argument that a variable leaves without a value creates no source", () => {
    const calls: Array<string> = []
    return Effect.gen(function*() {
      const strict = Gql.subscription({
        args: { from: Gql.withDefault(Gql.nonNull(Gql.Int), 1) },
        output: Gql.Int,
        subscribe: () => Effect.sync(() => {
          calls.push("subscribe")
          return Stream.empty
        }),
        resolve: () => Effect.succeed(1)
      })
      const compiled = yield* compile(strict)
      // A variable that may be null is allowed here, because the argument has a default.
      expect(yield* Gql.subscribe(compiled, { document: "subscription ($from: Int = 1) { ticks(from: $from) }", variables: { from: null } })).toEqual(Result.fail({
        errors: [{ message: `Argument "from" is required`, locations: [{ line: 1, column: 45 }] }]
      }))
      expect(calls).toEqual([])
    }).pipe(Effect.scoped)
  })

  it.effect("because it was prepared for another schema is a defect", () =>
    Effect.gen(function*() {
      const [one, other] = [yield* compile(counting().ticks), yield* compile(counting().ticks)]
      const exit = yield* Effect.exit(Gql.subscribe(one, { operation: yield* Gql.prepare(other, { document }) }))
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toEqual(new Error("The operation was prepared for another schema"))
    }).pipe(Effect.scoped))
})

const quiet = Logger.layer([])
/** Three ways in which code of the application fails, and what a policy that shows the reason makes of each. */
const failures: ReadonlyArray<readonly [string, Effect.Effect<never, Broken>, string]> = [
  ["a declared error", Effect.fail(new Broken({ reason: "Closed today" })), "Closed today"],
  ["a defect", Effect.die(new Error(secret)), "Internal error"],
  ["an interruption of itself", Effect.interrupt, "Internal error"]
]

describe("a source that cannot be created", () => {
  it.effect.each(failures)("because of %s is an error of the request, and releases what it had", ([, failure, message]) =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const compiled = yield* compile(Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.andThen(trace.resource("source"), failure),
        resolve: () => Effect.succeed(1),
        errors: ({ reason }) => ({ message: reason })
      }))
      const result = yield* Gql.subscribe(compiled, { document })

      expect(result).toEqual(Result.fail({ errors: [{ message, locations: [{ line: 1, column: 16 }] }] }))
      // The scope of the test is still open.
      expect(trace.events).toEqual(["source opens", "source closes"])
    }).pipe(Effect.scoped, Effect.provide(quiet)))

  it.effect("is masked, with its cause in the log", () =>
    Effect.gen(function*() {
      const causes: Array<Cause.Cause<unknown>> = []
      const compiled = yield* compile(Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.fail(new Broken({ reason: secret })),
        resolve: () => Effect.succeed(1),
        errors: Gql.mask
      }))
      const result = yield* Effect.provide(Gql.subscribe(compiled, { document }), Logger.layer([Logger.make(({ cause }) => causes.push(cause))]))

      expect(result).toEqual(Result.fail({ errors: [{ message: "Internal error", locations: [{ line: 1, column: 16 }] }] }))
      expect(causes.map(Cause.squash)).toEqual([new Broken({ reason: secret })])
    }).pipe(Effect.scoped))
})

/** The second of three events goes wrong. */
const secondOf = (failure: Effect.Effect<never, Broken>) => Gql.subscription({
  output: Gql.nonNull(Gql.Int),
  subscribe: () => Effect.succeed(Stream.make(1, 2, 3)),
  resolve: (tick) => tick === 2 ? failure : Effect.succeed(tick),
  errors: ({ reason }) => ({ message: reason })
})

describe("an event", () => {
  it.effect.each(failures)("that fails with %s has the error in its own result, and the next one comes", ([, failure, message]) =>
    Effect.gen(function*() {
      const stream = yield* started(Gql.subscribe(yield* compile(secondOf(failure)), { document }))
      expect(yield* collect(stream)).toEqual({
        results: [{ data: { ticks: 1 } }, { errors: [{ message, path: ["ticks"], locations: [{ line: 1, column: 16 }] }], data: null }, { data: { ticks: 3 } }],
        exit: Exit.void
      })
    }).pipe(Effect.scoped, Effect.provide(quiet)))

  it.effect("has a limit of work of its own", () =>
    Effect.gen(function*() {
      const lengths = Gql.subscription({
        output: Gql.list(Gql.Int),
        subscribe: () => Effect.succeed(Stream.make(30, 500, 30, 30, 30, 30)),
        resolve: (length) => Effect.succeed(Array.from({ length }, () => 1))
      })
      // Each short list fits, and all of them together do not.
      const compiled = yield* Gql.compile(Gql.schema({ query, subscription: { lengths } }), { limits: { work: 100 } })
      const { exit, results } = yield* collect(yield* started(Gql.subscribe(compiled, { document: "subscription { lengths }" })))

      expect(results.map(({ data, errors }) => errors?.[0]?.message ?? (data?.["lengths"] as ReadonlyArray<number> | undefined)?.length)).toEqual([
        30, "The operation was stopped, because it needs more work than the limit of 100", 30, 30, 30, 30
      ])
      expect(exit).toEqual(Exit.void)
    }).pipe(Effect.scoped))

  it.effect("counts the document again that it reads, also after one that was stopped", () =>
    Effect.gen(function*() {
      const Row = Gql.object("Row", Schema.Struct({ id: Schema.String }), { id: Gql.property("id", Gql.ID) })
      const rows = Gql.subscription({
        output: Gql.list(Row),
        subscribe: () => Effect.succeed(Stream.make(3, 4, 3, 3)),
        resolve: (length) => Effect.succeed(Array.from({ length }, (_, index) => ({ id: `${index}` })))
      })
      const many = `subscription { rows { ${"id ".repeat(20)} } }`
      // The field and 3 items, 20 selections that are read for the first item, and one field for each of the others.
      const compiled = yield* Gql.compile(Gql.schema({ query, subscription: { rows } }), { limits: { work: 26, listSize: 1 } })
      const { results } = yield* collect(yield* started(Gql.subscribe(compiled, { document: many })))
      const three = { data: { rows: [{ id: "0" }, { id: "1" }, { id: "2" }] } }
      expect(results).toEqual([three, { errors: [{ message: "The operation was stopped, because it needs more work than the limit of 26" }], data: null }, three, three])
    }).pipe(Effect.scoped))

  it.effect.each([1, 2, 51])("with a list of %i that has a failing property says so, and the next one is complete", (length) =>
    Effect.gen(function*() {
      const Row = Gql.object("Row", Schema.Struct({ id: Schema.String }), { id: Gql.property("id", Gql.nonNull(Gql.ID)) })
      const rowsOf = (event: number) => Array.from({ length }, (_, index) => ({
        get id() {
          if (event === 2 && index === length - 1) throw new Error(secret)
          return `${event}-${index}`
        }
      }))
      const rows = Gql.subscription({ output: Gql.list(Row), subscribe: () => Effect.succeed(Stream.make(1, 2, 3)), resolve: (event) => Effect.succeed(rowsOf(event)) })
      const compiled = yield* Gql.compile(Gql.schema({ query, subscription: { rows } }))
      const { results } = yield* collect(yield* started(Gql.subscribe(compiled, { document: "subscription { rows { id } }" })))
      const complete = (event: number) => Array.from({ length }, (_, index) => ({ id: `${event}-${index}` }))
      expect(results).toEqual([
        { data: { rows: complete(1) } },
        { errors: [{ message: "Internal error", path: ["rows", length - 1, "id"], locations: [{ line: 1, column: 23 }] }], data: { rows: [...complete(2).slice(0, -1), null] } },
        { data: { rows: complete(3) } }
      ])
    }).pipe(Effect.scoped, Effect.provide(quiet)))

  it.effect("has a limit of inputs of its own", () =>
    Effect.gen(function*() {
      const sum = Gql.subscription({
        args: { of: Gql.list(Gql.Int) },
        output: Gql.Int,
        subscribe: () => Effect.succeed(Stream.make(1, 2, 3, 4, 5)),
        resolve: (tick, { of }) => Effect.succeed(tick + (of?.length ?? 0))
      })
      const compiled = yield* Gql.compile(Gql.schema({ query, subscription: { sum } }), { limits: { inputs: 30 } })
      const request = { document: "subscription ($one: Int) { sum(of: [$one, 2, 3, 4, 5, 6, 7, 8, 9, 10]) }", variables: { one: 1 } }
      const { results } = yield* collect(yield* started(Gql.subscribe(compiled, request)))
      expect(results.map(({ data }) => data?.["sum"])).toEqual([11, 12, 13, 14, 15])
    }).pipe(Effect.scoped))

  it.effect("that takes too long is stopped, and the next one comes", () =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const waits = yield* Deferred.make<void>()
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.succeed(Stream.make(1, 2, 3)),
        resolve: (tick) => tick !== 2 ? Effect.succeed(tick) : Deferred.succeed(waits, undefined).pipe(Effect.andThen(Effect.never), Effect.onInterrupt(() => trace.note("stopped")))
      })
      const stream = yield* started(Gql.subscribe(yield* compile(ticks), { document }, { timeout: "5 seconds" }))
      const fiber = yield* Effect.forkChild(collect(stream))
      yield* Deferred.await(waits)
      yield* TestClock.adjust("5 seconds")

      expect(yield* Fiber.join(fiber)).toEqual({
        results: [{ data: { ticks: 1 } }, { errors: [{ message: "The operation was stopped, because it took longer than 5s" }], data: null }, { data: { ticks: 3 } }],
        exit: Exit.void
      })
      expect(trace.events).toEqual(["stopped"])
    }).pipe(Effect.scoped))

  it.effect("cannot change the arguments of the next one, whoever has the variables", () =>
    Effect.gen(function*() {
      const seen: Array<string> = []
      const change = (value: unknown, tick: number) => {
        seen.push(JSON.stringify(value))
        Reflect.set(value as object, "changed", tick)
      }
      const ticks = Gql.subscription({
        args: { any: Gql.scalar("Any", { codec: Schema.Json }) },
        output: Gql.Int,
        subscribe: ({ any }) => Effect.sync(() => {
          change(any, 0)
          return Stream.make(1, 2)
        }),
        resolve: (tick, { any }) => Effect.sync(() => {
          change(any, tick)
          return tick
        })
      })
      const compiled = yield* compile(ticks)
      const variables = { any: { given: [1] } }
      const stream = yield* started(Gql.subscribe(compiled, { document: "subscription ($any: Any) { ticks(any: $any) }", variables }))
      expect(variables).toEqual({ any: { given: [1] } })
      variables.any.given.push(2)
      yield* collect(stream)

      expect(seen).toEqual([`{"given":[1]}`, `{"given":[1]}`, `{"given":[1]}`])
    }).pipe(Effect.scoped))

  it.effect("keeps its variables when the application uses their object for another subscriber, also inside an instance of a class", () =>
    Effect.gen(function*() {
      class Box extends Schema.Class<Box>("Box")({ inner: Schema.Json }) {}
      const ticks = Gql.subscription({
        args: { box: Gql.scalar("Box", { codec: Box }) },
        output: Gql.String,
        subscribe: () => Effect.succeed(Stream.make(1, 2)),
        resolve: (_, { box }) => Effect.succeed(JSON.stringify(box?.inner))
      })
      const compiled = yield* compile(ticks)
      const variables = { box: { inner: { user: "ada" } } }
      const subscribe = Gql.subscribe(compiled, { document: "subscription ($box: Box) { ticks(box: $box) }", variables })
      const ada = yield* started(subscribe)
      variables.box.inner.user = "grace"
      const grace = yield* started(subscribe)

      expect(values((yield* collect(ada)).results)).toEqual([`{"user":"ada"}`, `{"user":"ada"}`])
      expect(values((yield* collect(grace)).results)).toEqual([`{"user":"grace"}`, `{"user":"grace"}`])
    }).pipe(Effect.scoped))

  it.effect("cannot change what the codec of a scalar keeps for itself, which stays as it is", () =>
    Effect.gen(function*() {
      const levels = { names: ["low", "high"] }
      const codec = Schema.String.pipe(Schema.decodeTo(Schema.Json, { decode: SchemaGetter.transform(() => levels), encode: SchemaGetter.transform(() => "levels") }))
      const seen: Array<string> = []
      const ticks = Gql.subscription({
        args: { levels: Gql.scalar("Levels", { codec }) },
        output: Gql.Int,
        subscribe: () => Effect.succeed(Stream.make(1, 2)),
        resolve: (tick, args) => Effect.sync(() => {
          seen.push(JSON.stringify(args.levels))
          Reflect.set(Reflect.get(args.levels as object, "names") as object, 0, "changed")
          return tick
        })
      })
      yield* collect(yield* started(Gql.subscribe(yield* compile(ticks), { document: "subscription ($levels: Levels) { ticks(levels: $levels) }", variables: { levels: "all" } })))
      expect(seen).toEqual([`{"names":["low","high"]}`, `{"names":["low","high"]}`])
      expect(levels).toEqual({ names: ["low", "high"] })
      expect([levels, levels.names].map((part) => Object.isFrozen(part))).toEqual([false, false])
    }).pipe(Effect.scoped))

  it.effect("gets the variables without a new copy, so a large one costs each event nothing", () =>
    Effect.gen(function*() {
      const seen: Array<unknown> = []
      const Filter = Gql.input("Filter", { ids: Gql.nonNull(Gql.list(Gql.Int)) })
      const ticks = Gql.subscription({
        args: { filter: Filter },
        output: Gql.Int,
        subscribe: () => Effect.succeed(Stream.make(1, 2, 3)),
        resolve: (tick, { filter }) => Effect.sync(() => {
          seen.push(filter)
          return tick
        })
      })
      const variables = { filter: { ids: [1, 2] } }
      yield* collect(yield* started(Gql.subscribe(yield* compile(ticks), { document: "subscription ($filter: Filter) { ticks(filter: $filter) }", variables })))
      expect(seen).toEqual([variables.filter, variables.filter, variables.filter])
      expect(new Set(seen).size).toBe(1)
      expect(Object.isFrozen(variables.filter)).toBe(false)
    }).pipe(Effect.scoped))

  it.effect("cannot change a variable inside a literal for the next one", () =>
    Effect.gen(function*() {
      const seen: Array<string> = []
      const ticks = Gql.subscription({
        args: { any: Gql.scalar("Any", { codec: Schema.Json }) },
        output: Gql.Int,
        subscribe: () => Effect.succeed(Stream.make(1, 2)),
        resolve: (tick, { any }) => Effect.sync(() => {
          seen.push(JSON.stringify(any))
          Reflect.set(Reflect.get(any as object, "part") as object, "changed", tick)
          return tick
        })
      })
      const variables = { part: { given: 1 } }
      yield* collect(yield* started(Gql.subscribe(yield* compile(ticks), { document: "subscription ($part: Any) { ticks(any: { part: $part }) }", variables })))
      expect(seen).toEqual([`{"part":{"given":1}}`, `{"part":{"given":1}}`])
    }).pipe(Effect.scoped))

  it.effect("has the variables that were decoded at the start, also when their codec would now refuse them", () =>
    Effect.gen(function*() {
      let decoded = 0
      const Ticket = Schema.String.check(Schema.makeFilter(() => ++decoded === 1))
      const ticks = Gql.subscription({
        args: { ticket: Gql.nonNull(Gql.scalar("Ticket", { codec: Ticket })) },
        output: Gql.String,
        subscribe: () => Effect.succeed(Stream.make(1, 2)),
        resolve: (tick, { ticket }) => Effect.succeed(`${ticket} ${tick}`)
      })
      const stream = yield* started(Gql.subscribe(yield* compile(ticks), { document: "subscription ($ticket: Ticket!) { ticks(ticket: $ticket) }", variables: { ticket: "a" } }))
      expect((yield* collect(stream)).results).toEqual([{ data: { ticks: "a 1" } }, { data: { ticks: "a 2" } }])
      expect(decoded).toBe(1)
    }).pipe(Effect.scoped))
})

describe("the end of a subscription", () => {
  const whole = ["source opens", "stream opens", "tick 1", "tick 2", "tick 3", "stream closes", "source closes"]

  it.effect("comes with the end of the source, and releases it once", () =>
    Effect.gen(function*() {
      const { ticks, trace } = counting()
      const { exit, results } = yield* collect(yield* started(Gql.subscribe(yield* compile(ticks), { document })))

      expect(values(results)).toEqual([1, 2, 3])
      expect(exit).toEqual(Exit.void)
      // This is before the scope of the test closes, and what the stream has goes before what the source has.
      expect(trace.events).toEqual(whole)
      return trace
    }).pipe(Effect.scoped, Effect.tap((trace) => Effect.sync(() => expect(trace.events).toEqual(whole)))))

  it.effect.each(failures)("is a typed failure when the source fails with %s, after the results before it", ([, failure, message]) =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.as(trace.resource("source"), Stream.concat(Stream.make(1, 2), Stream.fromEffect(failure))),
        resolve: (tick) => Effect.succeed(tick),
        errors: ({ reason }) => ({ message: reason })
      })
      const { exit, results } = yield* collect(yield* started(Gql.subscribe(yield* compile(ticks), { document })))

      expect(values(results)).toEqual([1, 2])
      expect(exit).toEqual(Exit.fail(new Gql.SubscriptionError({ errors: [{ message, locations: [{ line: 1, column: 16 }] }] })))
      expect(JSON.stringify(exit)).not.toContain(secret)
      expect(trace.events).toEqual(["source opens", "source closes"])
    }).pipe(Effect.scoped, Effect.provide(quiet)))

  it.effect("comes when the consumer has enough, and no other event runs", () =>
    Effect.gen(function*() {
      const { ticks, trace } = counting()
      const stream = yield* started(Gql.subscribe(yield* compile(ticks), { document }))
      expect(yield* Stream.runCollect(Stream.take(stream, 2))).toHaveLength(2)
      expect(trace.events).toEqual(["source opens", "stream opens", "tick 1", "tick 2", "stream closes", "source closes"])
    }).pipe(Effect.scoped))

  it.effect("comes when the consumer fails, and keeps its error", () =>
    Effect.gen(function*() {
      const { ticks, trace } = counting()
      const stream = yield* started(Gql.subscribe(yield* compile(ticks), { document }))
      const exit = yield* Effect.exit(Stream.runForEach(stream, () => Effect.fail("full")))
      expect(exit).toEqual(Exit.fail("full"))
      expect(trace.events).toEqual(["source opens", "stream opens", "tick 1", "stream closes", "source closes"])
    }).pipe(Effect.scoped))

  it.effect("comes when the scope closes before the stream runs", () =>
    Effect.gen(function*() {
      const { ticks, trace } = counting()
      const compiled = yield* compile(ticks)
      const stream = yield* Effect.scoped(started(Gql.subscribe(compiled, { document })))
      expect(trace.events).toEqual(["source opens", "source closes"])

      const { exit, results } = yield* collect(stream)
      expect(results).toEqual([])
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toEqual(new Error("The stream of a subscription can run once, while the scope of `subscribe` is open"))
      expect(trace.events).toEqual(["source opens", "source closes"])
    }))

  it.effect("does not come when the consumer interrupts one pull, but the event of that pull ends", () =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const runs = yield* Deferred.make<void>()
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.as(trace.resource("source"), Stream.make(1)),
        resolve: () => Effect.scoped(Effect.andThen(trace.resource("tick"), Effect.andThen(Deferred.succeed(runs, undefined), Effect.never)))
      })
      const pull = yield* Stream.toPull(yield* started(Gql.subscribe(yield* compile(ticks), { document })))
      const fiber = yield* Effect.forkChild(pull)
      yield* Deferred.await(runs)
      yield* Fiber.interrupt(fiber)
      expect(trace.events).toEqual(["source opens", "tick opens", "tick closes"])
    }).pipe(Effect.scoped))

  it.effect("comes when the scope closes while an event runs, which is interrupted first", () =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const runs = yield* Deferred.make<void>()
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.as(trace.resource("source"), Stream.unwrap(Effect.as(trace.resource("stream"), Stream.make(1, 2, 3)))),
        resolve: (tick) =>
          tick === 1 ? Effect.succeed(tick) : Effect.scoped(Effect.andThen(trace.resource(`tick ${tick}`), Effect.andThen(Deferred.succeed(runs, undefined), Effect.never)))
      })
      const scope = yield* Scope.make()
      const stream = yield* started(Scope.provide(Gql.subscribe(yield* compile(ticks), { document }), scope))
      const fiber = yield* Effect.forkChild(collect(stream))
      yield* Deferred.await(runs)
      yield* Scope.close(scope, Exit.void)

      expect(trace.events).toEqual(["source opens", "stream opens", "tick 2 opens", "tick 2 closes", "stream closes", "source closes"])
      const { exit, results } = yield* Fiber.join(fiber)
      expect(values(results)).toEqual([1])
      expect(Exit.isFailure(exit) && Exit.hasInterrupts(exit)).toBe(true)
      expect(trace.count("source closes")).toBe(1)
    }))

  it.effect("comes when the scope closes while the stream waits for an event", () =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const waits = yield* Deferred.make<void>()
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.as(trace.resource("source"), Stream.fromEffect(Effect.andThen(Deferred.succeed(waits, undefined), Effect.never))),
        resolve: () => Effect.succeed(1)
      })
      const scope = yield* Scope.make()
      const stream = yield* started(Scope.provide(Gql.subscribe(yield* compile(ticks), { document }), scope))
      const fiber = yield* Effect.forkChild(collect(stream))
      yield* Deferred.await(waits)
      yield* Scope.close(scope, Exit.void)
      const { exit } = yield* Fiber.join(fiber)
      expect(Exit.isFailure(exit) && Exit.hasInterrupts(exit)).toBe(true)
      expect(trace.events).toEqual(["source opens", "source closes"])
    }))

  it.effect("comes when the consumer closes the scope between two results", () =>
    Effect.gen(function*() {
      const { ticks, trace } = counting()
      const scope = yield* Scope.make()
      const stream = yield* started(Scope.provide(Gql.subscribe(yield* compile(ticks), { document }), scope))
      const exit = yield* Effect.exit(Stream.runForEach(stream, () => Scope.close(scope, Exit.void)))
      expect(Exit.isFailure(exit) && Exit.hasInterrupts(exit)).toBe(true)
      expect(trace.events).toEqual(["source opens", "stream opens", "tick 1", "stream closes", "source closes"])
    }))

  it.effect("is final: the stream does not run a second time", () =>
    Effect.gen(function*() {
      const { ticks, trace } = counting()
      const stream = yield* started(Gql.subscribe(yield* compile(ticks), { document }))
      yield* collect(stream)
      const { exit, results } = yield* collect(stream)
      expect(results).toEqual([])
      expect(Exit.isFailure(exit) && Exit.hasDies(exit)).toBe(true)
      expect(trace.events).toEqual(whole)
    }).pipe(Effect.scoped))

  // Each of these gets to a point that the test knows of, and is interrupted there.
  it.effect("comes with an interruption while it waits for an event", () =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const waits = yield* Deferred.make<void>()
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.as(trace.resource("source"), Stream.concat(Stream.make(1), Stream.fromEffect(Effect.andThen(Deferred.succeed(waits, undefined), Effect.never)))),
        resolve: (tick) => Effect.succeed(tick)
      })
      const fiber = yield* Effect.forkChild(collect(yield* started(Gql.subscribe(yield* compile(ticks), { document }))))
      yield* Deferred.await(waits)
      yield* Fiber.interrupt(fiber)
      expect(trace.events).toEqual(["source opens", "source closes"])
    }).pipe(Effect.scoped))

  it.effect("comes with an interruption while an event runs, which is interrupted first", () =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const runs = yield* Deferred.make<void>()
      const Tick = Gql.object("Tick", Schema.Struct({}), {
        slow: Gql.field({
          output: Gql.Int,
          resolve: () => Effect.scoped(Effect.andThen(trace.resource("resolver"), Effect.andThen(Deferred.succeed(runs, undefined), Effect.never)))
        })
      })
      const ticks = Gql.subscription({ output: Tick, subscribe: () => Effect.as(trace.resource("source"), Stream.make(1, 2)), resolve: () => Effect.succeed({}) })
      const fiber = yield* Effect.forkChild(collect(yield* started(Gql.subscribe(yield* compile(ticks), { document: "subscription { ticks { slow } }" }))))
      yield* Deferred.await(runs)
      yield* Fiber.interrupt(fiber)
      expect(trace.events).toEqual(["source opens", "resolver opens", "resolver closes", "source closes"])
    }).pipe(Effect.scoped))

  it.effect("comes with an interruption while the source is created", () =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const creates = yield* Deferred.make<void>()
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.andThen(trace.resource("source"), Effect.andThen(Deferred.succeed(creates, undefined), Effect.never)),
        resolve: () => Effect.succeed(1)
      })
      const compiled = yield* compile(ticks)
      const fiber = yield* Effect.forkChild(Gql.subscribe(compiled, { document }))
      yield* Deferred.await(creates)
      yield* Fiber.interrupt(fiber)
      // The scope of the test is still open.
      expect(trace.events).toEqual(["source opens", "source closes"])
    }).pipe(Effect.scoped))

  it.effect("comes at the deadline while the source is created, with an answer for the client", () =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const creates = yield* Deferred.make<void>()
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.andThen(trace.resource("source"), Effect.andThen(Deferred.succeed(creates, undefined), Effect.never)),
        resolve: () => Effect.succeed(1)
      })
      const compiled = yield* compile(ticks)
      const fiber = yield* Effect.forkChild(Gql.subscribe(compiled, { document }, { timeout: "5 seconds" }))
      yield* Deferred.await(creates)
      yield* TestClock.adjust("5 seconds")
      expect(yield* Fiber.join(fiber)).toEqual(Result.fail({ errors: [{ message: "The subscription did not start, because that took longer than 5s" }] }))
      expect(trace.events).toEqual(["source opens", "source closes"])
    }).pipe(Effect.scoped))
})

describe("the timeout of subscribe", () => {
  it.effect.each([0, "0 seconds", -5, Number.NaN] as const)("of %s is refused before the source exists", (timeout) =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.as(trace.note("creates"), Stream.make(1)),
        resolve: Effect.succeed
      })
      const exit = yield* Effect.exit(Gql.subscribe(yield* compile(ticks), { document }, { timeout }))
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause) && Cause.pretty(exit.cause)).toContain("The `timeout` of `subscribe` is not longer than zero")
      expect(trace.events).toEqual([])
    }).pipe(Effect.scoped))

  it.effect("can be Infinity, for no limit", () =>
    Effect.gen(function*() {
      const ticks = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.make(1)), resolve: Effect.succeed })
      const stream = yield* started(Gql.subscribe(yield* compile(ticks), { document }, { timeout: "Infinity" }))
      expect(yield* collect(stream)).toEqual({ results: [{ data: { ticks: 1 } }], exit: Exit.void })
    }).pipe(Effect.scoped))
})

describe("a slow consumer", () => {
  it.effect("slows down the source, which is asked for an event when the last result is taken", () =>
    Effect.gen(function*() {
      let made = 0
      let resolved = 0
      const ahead: Array<readonly [number, number]> = []
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.succeed(Stream.fromEffectRepeat(Effect.sync(() => ++made))),
        resolve: (tick) => Effect.sync(() => {
          resolved++
          return tick
        })
      })
      const stream = yield* started(Gql.subscribe(yield* compile(ticks), { document }))
      let taken = 0
      yield* Stream.runForEach(Stream.take(stream, 1_000), () => Effect.suspend(() => {
        taken++
        // Whatever could run ahead gets the time to do so.
        return Effect.andThen(Effect.yieldNow, Effect.sync(() => {
          ahead.push([made - taken, resolved - taken])
        }))
      }))
      expect(taken).toBe(1_000)
      expect(new Set(ahead.map(String))).toEqual(new Set(["0,0"]))
    }).pipe(Effect.scoped))
})

class GetName extends Request.TaggedClass("GetName")<{ readonly id: string }, string> {}
class Names extends Context.Service<Names, Cache.Cache<GetName, string>>()("test/Names") {}
class Expired extends Schema.TaggedError<Expired>()("Expired", {}) {}
class Viewer extends Context.Service<Viewer, { readonly id: string; readonly number: number }>()("test/Viewer") {}

/** A layer that numbers each viewer that it makes. */
const numbered = () => {
  const trace = makeTrace()
  let last = 0
  const layer = Layer.effect(Viewer, Effect.suspend(() => {
    const number = ++last
    return Effect.as(trace.resource(`viewer ${number}`), { id: "ada", number })
  }))
  return { layer, trace }
}

describe("the services of a subscription", () => {
  const numbers = Gql.subscription({
    output: Gql.list(Gql.Int),
    subscribe: () => Viewer.use(({ number }) => Effect.succeed(Stream.fromIterable([number, number]))),
    resolve: (source) => Viewer.use(({ number }) => Effect.succeed([source, number]))
  })

  it.effect("are made for the source, and again for each event", () =>
    Effect.gen(function*() {
      const { layer, trace } = numbered()
      const stream = yield* started(Gql.subscribe(yield* compile(numbers), { document }, { services: layer }))
      const { results } = yield* collect(stream)

      expect(values(results)).toEqual([[1, 2], [1, 3]])
      expect(trace.events).toEqual([
        "viewer 1 opens", "viewer 2 opens", "viewer 2 closes", "viewer 3 opens", "viewer 3 closes", "viewer 1 closes"
      ])
    }).pipe(Effect.scoped))

  it.effect("are there for the source while it runs, and not only when it is created", () =>
    Effect.gen(function*() {
      const { layer } = numbered()
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.succeed(Stream.fromEffect(Viewer.use(({ number }) => Effect.succeed(number)))),
        resolve: (tick) => Effect.succeed(tick)
      })
      const { exit, results } = yield* collect(yield* started(Gql.subscribe(yield* compile(ticks), { document }, { services: layer })))
      expect(exit).toEqual(Exit.void)
      expect(values(results)).toEqual([1])
    }).pipe(Effect.scoped))

  it.effect("are not those that the application made with the same layer", () =>
    Effect.gen(function*() {
      const { layer } = numbered()
      const program = Effect.gen(function*() {
        const own = (yield* Viewer).number
        const { results } = yield* collect(yield* started(Gql.subscribe(yield* compile(numbers), { document }, { services: layer })))
        return [own, ...values(results)]
      })
      expect(yield* Effect.provide(program, layer)).toEqual([1, [2, 3], [2, 4]])
    }).pipe(Effect.scoped))

  it.effect("have loaders that remember nothing of another event or another subscriber", () =>
    Effect.gen(function*() {
      const batches: Array<ReadonlyArray<string>> = []
      let version = 0
      const resolver = RequestResolver.make<GetName>((entries) => Effect.sync(() => {
        version++
        batches.push(entries.map(({ request }) => request.id))
        for (const entry of entries) entry.completeUnsafe(Exit.succeed(`${entry.request.id} v${version}`))
      }))
      const name = (id: string) => Names.use((names) => Cache.get(names, new GetName({ id })))
      const Tick = Gql.object("Tick", Schema.Struct({}), { name: Gql.field({ args: { id: Gql.nonNull(Gql.ID) }, output: Gql.String, resolve: (_, { id }) => name(id) }) })
      const ticks = Gql.subscription({ output: Tick, subscribe: () => Effect.as(name("source"), Stream.make(1, 2)), resolve: () => Effect.succeed({}) })
      const compiled = yield* compile(ticks)
      // Every value is made once, and used by both subscribers.
      const operation = yield* Gql.prepare(compiled, { document: `subscription { ticks { a: name(id: "a") again: name(id: "a") b: name(id: "b") } }` })
      const subscribe = Gql.subscribe(compiled, { operation }, { services: Layer.effect(Names, Gql.loader(resolver)) })
      const first = yield* collect(yield* started(subscribe))
      const second = yield* collect(yield* started(subscribe))

      expect([...values(first.results), ...values(second.results)]).toEqual([
        { a: "a v2", again: "a v2", b: "b v2" }, { a: "a v3", again: "a v3", b: "b v3" },
        { a: "a v5", again: "a v5", b: "b v5" }, { a: "a v6", again: "a v6", b: "b v6" }
      ])
      expect(batches).toEqual([["source"], ["a", "b"], ["a", "b"], ["source"], ["a", "b"], ["a", "b"]])
    }).pipe(Effect.scoped))

  it.effect("keep two viewers apart that subscribe to the same events at the same time", () =>
    Effect.gen(function*() {
      class Session extends Context.Service<Session, string>()("test/Session") {}
      const events = Array.from({ length: 50 }, (_, index) => index)
      const Tick = Gql.object("Tick", Schema.Number, { seen: Gql.field({ output: Gql.String, resolve: (tick) => Viewer.use(({ id }) => Effect.as(Effect.yieldNow, `${id} ${tick}`)) }) })
      const ticks = Gql.subscription({ output: Tick, subscribe: () => Effect.succeed(Stream.fromIterable(events)), resolve: (tick) => Effect.succeed(tick) })
      const services = Layer.effect(Viewer, Session.use((id) => Effect.succeed({ id, number: 0 })))
      const compiled = yield* compile(ticks)
      const operation = yield* Gql.prepare(compiled, { document: "subscription { ticks { seen } }" })
      const shared = Effect.flatMap(started(Gql.subscribe(compiled, { operation }, { services })), collect)
      const all = yield* Effect.forEach(["ada", "bob"], (id) => Effect.provideService(shared, Session, id), { concurrency: 2 })

      for (const [index, id] of ["ada", "bob"].entries()) {
        expect(values(all[index]?.results ?? [])).toEqual(events.map((tick) => ({ seen: `${id} ${tick}` })))
      }
    }).pipe(Effect.scoped))

  /** A viewer whose session can end while it is subscribed. */
  const session = Effect.gen(function*() {
    const isValid = yield* Ref.make(true)
    const trace = makeTrace()
    const services = Layer.effect(Viewer, Effect.gen(function*() {
      if (!(yield* Ref.get(isValid))) return yield* new Expired()
      return { id: "ada", number: 0 }
    }))
    const queue = yield* Queue.unbounded<number>()
    const ticks = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.as(trace.resource("source"), Stream.fromQueue(queue)), resolve: (tick) => Viewer.use(() => Effect.succeed(tick)) })
    return { compiled: yield* compile(ticks), end: Ref.set(isValid, false), queue, services, trace }
  })

  it.effect("refuse a viewer at the start with their own error, before there is a source", () =>
    Effect.gen(function*() {
      const { compiled, end, services, trace } = yield* session
      yield* end
      expect(yield* Effect.flip(Gql.subscribe(compiled, { document }, { services }))).toEqual(new Expired())
      expect(trace.events).toEqual([])
    }).pipe(Effect.scoped))

  it.effect("end the subscription of a viewer whose session ends, before the next event runs", () =>
    Effect.gen(function*() {
      const { compiled, end, queue, services, trace } = yield* session
      const stream = yield* started(Gql.subscribe(compiled, { document }, { services }))
      yield* Queue.offerAll(queue, [1, 2])
      const seen: Array<Gql.ExecutionResult> = []
      const exit = yield* Effect.exit(Stream.runForEach(stream, (result) => Effect.andThen(Effect.sync(() => seen.push(result)), end)))

      expect(values(seen)).toEqual([1])
      expect(exit).toEqual(Exit.fail(new Expired()))
      expect(trace.events).toEqual(["source opens", "source closes"])
    }).pipe(Effect.scoped))

  it.effect("let a resolver refuse one event and allow the next", () =>
    Effect.gen(function*() {
      const denied = new Set<number>()
      const ticks = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.succeed(Stream.make(1, 2, 3)),
        resolve: (tick) => Effect.suspend(() => denied.has(tick) ? Effect.fail(new Broken({ reason: "Not yours" })) : Effect.succeed(tick)),
        errors: ({ reason }) => ({ message: reason })
      })
      const stream = yield* started(Gql.subscribe(yield* compile(ticks), { document }))
      const results: Array<Gql.ExecutionResult> = []
      yield* Stream.runForEach(stream, (result) => Effect.sync(() => {
        results.push(result)
        // Access changes while the client is subscribed.
        if (results.length === 1) denied.add(2)
      }))
      expect(results.map(({ data, errors }) => errors?.[0]?.message ?? data?.["ticks"])).toEqual([1, "Not yours", 3])
    }).pipe(Effect.scoped))
})

// The types say what a stream still needs, which a scope of the library is not.
const typed = (needsScope: Effect.Effect<unknown, never, Scope.Scope>) => needsScope
it.effect("needs only a scope when nothing else is missing", () =>
  Effect.scoped(typed(Effect.flatMap(compile(counting().ticks), (compiled) => Gql.subscribe(compiled, { document })).pipe(Effect.orDie))))
