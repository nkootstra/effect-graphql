import { describe, expect, it } from "@effect/vitest"
import { Cache, Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Metric, Option, References, Request, RequestResolver, Result, Schema, Stream, Tracer } from "effect"
import { TestClock } from "effect/testing"
import * as Gql from "../../src/index.ts"
import { execute as executeOperation } from "../../src/internal/execution.ts"

class GetName extends Request.TaggedClass("GetName")<{ readonly id: string }, string> {}
class Names extends Context.Service<Names, Cache.Cache<GetName, string>>()("test/Names") {}

const secret = "password=hunter2"
const Named = Gql.object("Name", Schema.Struct({ name: Schema.String }), { name: Gql.property("name", Gql.String) })
const User = Gql.object("User", Schema.Struct({}), {
  broken: Gql.field({ output: Gql.String, resolve: () => Effect.die(new Error(secret)) }),
  wrong: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1.5) }),
  // The type of a member is not checked at runtime by the compiler, so this is what untyped code can return.
  unnamed: Gql.field({ output: Gql.union("Named", () => [Named]), resolve: () => Effect.succeed({} as never) })
})

const query = {
  slow: Gql.field({ output: Gql.Int, resolve: () => Effect.as(Effect.sleep("3 seconds"), 1) }),
  echo: Gql.field({ args: { text: Gql.nonNull(Gql.String) }, output: Gql.String, resolve: (_, { text }) => Effect.succeed(text) }),
  user: Gql.field({ output: User, resolve: () => Effect.succeed({}) }),
  required: Gql.field({ output: Gql.nonNull(Gql.String), resolve: () => Effect.die(new Error(secret)) }),
  items: Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed([1, 2, 3, 4, 5, 6, 7, 8, 9]) })
}
const mutation = { save: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) }
const subscription = { ticks: Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.empty), resolve: () => Effect.succeed(1) }) }
const compiled = Gql.compile(Gql.schema({ query, mutation, subscription }), { limits: { work: 8, listSize: 1 } })

/** Runs a test with metrics, a log and spans of its own. */
const observed = Effect.fnUntraced(function*<A, E, R>(effect: Effect.Effect<A, E, R>) {
  const spans: Array<Tracer.NativeSpan> = []
  const logs: Array<{ readonly message: unknown; readonly annotations: Readonly<Record<string, unknown>>; readonly cause: string }> = []
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  const logger = Logger.make<unknown, void>(({ cause, fiber, message }) => {
    logs.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations), cause: Cause.pretty(cause) })
  })
  const [result, metrics] = yield* Effect.all([effect, Metric.snapshot]).pipe(
    Effect.provideService(Metric.MetricRegistry, new Map()),
    Effect.provideService(Tracer.Tracer, tracer),
    Effect.provide(Logger.layer([logger]))
  )
  return { result, metrics, spans, logs }
})

/** What the metrics say, without the timings: the name, the labels and how many values there are. */
const counted = (metrics: ReadonlyArray<Metric.Metric.Snapshot>) =>
  Object.fromEntries(metrics.map((metric) => {
    const labels = Object.entries(metric.attributes ?? {}).filter(([name]) => name !== "time_unit").map(([name, value]) => `${name}=${value}`)
    return [[metric.id, ...labels.toSorted()].join(" "), "count" in metric.state ? metric.state.count : "value" in metric.state ? metric.state.value : undefined]
  }))

const run = Effect.fnUntraced(function*(request: Gql.Request) {
  return yield* Gql.execute(yield* compiled, request)
})

describe("the metrics of an operation", () => {
  it.effect.each<readonly [name: string, document: string, series: string, variables?: Gql.Variables]>([
    ["is stopped by the limit of its work", "{ items }", "graphql_operation_duration outcome=stopped type=query"],
    ["succeeds", "{ user { __typename } }", "graphql_operation_duration outcome=success type=query"],
    ["is a mutation", "mutation { save }", "graphql_operation_duration outcome=success type=mutation"],
    ["has an error beside its data", "{ user { broken } }", "graphql_operation_duration outcome=partial type=query"],
    ["has no data left", "{ required }", "graphql_operation_duration outcome=failed type=query"],
    ["cannot be read", "{", "graphql_requests_refused reason=parse"],
    ["does not fit the schema", "{ unknown }", "graphql_requests_refused reason=validate"],
    ["is not in the document", "query A { user { __typename } } query B { user { __typename } }", "graphql_requests_refused reason=select"],
    ["has a wrong variable", "query ($text: String!) { echo(text: $text) }", "graphql_requests_refused reason=variables"],
    ["is a subscription", "subscription { ticks }", "graphql_requests_refused reason=operation"],
    ["needs too much work", "{ a: items b: items c: items d: items e: items }", "graphql_requests_refused reason=work"]
  ])("count one that %s: %s", ([, document, series]) =>
    Effect.gen(function*() {
      const { metrics } = yield* observed(run({ document }))
      expect(counted(metrics)).toEqual({ [series]: 1 })
    }))

  it.effect("count a subscription that a variable lets use @stream as one with a wrong variable", () =>
    Effect.gen(function*() {
      const Numbers = Gql.object("Numbers", Schema.Struct({}), { all: Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed([1]) }) })
      const nested = Gql.subscription({ output: Numbers, subscribe: () => Effect.succeed(Stream.empty), resolve: () => Effect.succeed({}) })
      const schema = yield* Gql.compile(Gql.schema({ query, subscription: { nested }, directives: [Gql.stream] }))
      const document = "subscription ($on: Boolean!) { nested { all @stream(if: $on) } }"
      const { metrics } = yield* observed(Effect.scoped(Gql.subscribe(schema, { document, variables: { on: true } })))
      expect(counted(metrics)).toEqual({ "graphql_requests_refused reason=variables": 1 })
    }))

  it.effect("count each event of a subscription, and not the subscription", () =>
    Effect.gen(function*() {
      const events = Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.succeed(Stream.make(1, 2, 3)),
        resolve: (event) => event === 2 ? Effect.die(new Error(secret)) : Effect.succeed(event)
      })
      const schema = yield* Gql.compile(Gql.schema({ query, subscription: { events } }))
      const { metrics, spans } = yield* observed(Effect.scoped(Effect.flatMap(
        Gql.subscribe(schema, { document: "subscription Mine { events }" }),
        (started) => Result.isSuccess(started) ? Stream.runDrain(started.success) : Effect.die(new Error("It did not start"))
      )))
      expect(counted(metrics)).toEqual({
        "graphql_operation_duration outcome=partial type=subscription": 1,
        "graphql_operation_duration outcome=success type=subscription": 2,
        "graphql_subscriptions_open": 0,
        "graphql_subscription_duration outcome=complete": 1
      })
      const [subscribe, ...others] = spans.filter(({ name }) => name === "GraphQL.subscribe")
      const operations = spans.filter(({ name }) => name === "GraphQL.operation")
      expect(others).toEqual([])
      expect(operations.map(({ attributes }) => attributes.get("graphql.operation.name"))).toEqual(["Mine", "Mine", "Mine"])
      // It ends when the subscription has started, so a span does not stay open for as long as a client does.
      expect(subscribe?.status).toMatchObject({ _tag: "Ended" })
      expect(operations.map(({ parent }) => Option.getOrUndefined(parent)?.spanId)).not.toContain(subscribe?.spanId)
    }))

  it.effect.each<readonly [string, string, (stream: Stream.Stream<Gql.ExecutionResult, unknown>) => Effect.Effect<unknown, unknown>, Stream.Stream<number, string>]>([
    ["its source ends", "complete", Stream.runDrain, Stream.make(1)],
    ["its consumer has enough", "interrupted", (stream) => Stream.runDrain(Stream.take(stream, 1)), Stream.make(1, 2)],
    ["its consumer is interrupted", "interrupted", (stream) => Effect.timeoutOption(Stream.runDrain(stream), 0), Stream.never],
    ["its stream never runs", "interrupted", () => Effect.void, Stream.never],
    ["its consumer fails", "failed", (stream) => Stream.runForEach(stream, () => Effect.fail("full")), Stream.make(1)],
    ["its source fails", "failed", Stream.runDrain, Stream.fail(secret)],
    ["its source dies", "failed", Stream.runDrain, Stream.die(secret)],
    ["its services die", "defect", Stream.runDrain, Stream.make(1)]
  ])("count a subscription as open until %s", ([, outcome, consume, source]) =>
    Effect.gen(function*() {
      const events = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(source), resolve: Effect.succeed, errors: Gql.mask })
      const schema = yield* Gql.compile(Gql.schema({ query, subscription: { events } }))
      let built = 0
      const services = Layer.effectDiscard(Effect.suspend(() => ++built > 1 && outcome === "defect" ? Effect.die(new Error(secret)) : Effect.void))
      const { metrics, result } = yield* observed(Effect.gen(function*() {
        const opened = yield* Effect.scoped(Effect.gen(function*() {
          const started = yield* Gql.subscribe(schema, { document: "subscription { events }" }, { services })
          if (Result.isFailure(started)) return yield* Effect.die(new Error("It did not start"))
          const during = counted(yield* Metric.snapshot)
          yield* TestClock.adjust("1 minute")
          yield* Effect.exit(consume(started.success))
          return during
        }))
        return opened
      }))
      expect(result).toEqual({ graphql_subscriptions_open: 1 })
      // An exporter says that a counter never goes down.
      expect(metrics.find(({ id }) => id === "graphql_subscriptions_open")?.type).toBe("Gauge")
      expect(counted(metrics)).toMatchObject({ graphql_subscriptions_open: 0, [`graphql_subscription_duration outcome=${outcome}`]: 1 })
      expect(metrics.filter(({ id }) => id === "graphql_subscription_duration")).toMatchObject([{ state: { count: 1, sum: 60_000 } }])
    }))

  it.effect("count the start and the end of a subscription with the same attributes, also when another part of the application ends it", () =>
    Effect.gen(function*() {
      const events = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.make(1)), resolve: Effect.succeed })
      const schema = yield* Gql.compile(Gql.schema({ query, subscription: { events } }))
      const { metrics } = yield* observed(Effect.scoped(Effect.gen(function*() {
        const started = yield* Effect.provideService(Gql.subscribe(schema, { document: "subscription { events }" }), Metric.CurrentMetricAttributes, { tenant: "a" })
        yield* Stream.runDrain(yield* Effect.fromResult(started))
      })))
      expect(counted(metrics)).toMatchObject({ "graphql_subscriptions_open tenant=a": 0, "graphql_subscription_duration outcome=complete tenant=a": 1 })
      expect(counted(metrics)).not.toHaveProperty("graphql_subscriptions_open")
    }))

  it.effect("count no subscription as open after an interruption, wherever that comes in its start", () =>
    Effect.gen(function*() {
      const events = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.never), resolve: () => Effect.succeed(1) })
      const schema = yield* Gql.compile(Gql.schema({ query, subscription: { events } }))
      const operation = yield* Gql.prepare(schema, { document: "subscription { events }" })
      // The fiber gives way after each of its steps, so the interruption comes one step later each time.
      const interruptedAfter = (steps: number) =>
        Effect.gen(function*() {
          const fiber = yield* Effect.forkChild(Effect.scoped(Effect.andThen(Gql.subscribe(schema, { operation }), Effect.never)).pipe(
            Effect.provideService(References.MaxOpsBeforeYield, 1)
          ))
          yield* Effect.repeat(Effect.yieldNow, { times: steps })
          yield* Fiber.interrupt(fiber)
        })
      const { metrics } = yield* observed(Effect.forEach(Array.from({ length: 100 }, (_, steps) => steps), interruptedAfter, { concurrency: "unbounded" }))
      expect(counted(metrics)["graphql_subscriptions_open"]).toBe(0)
      // Some of these came before the start was over, and some after.
      const started = counted(metrics)["graphql_subscription_duration outcome=interrupted"]
      expect(started).toBeGreaterThan(0)
      expect(started).toBeLessThan(100)
    }))

  it.effect("do not count a subscription that did not start as open", () =>
    Effect.gen(function*() {
      const events = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.fail(secret), resolve: () => Effect.succeed(1), errors: Gql.mask })
      const schema = yield* Gql.compile(Gql.schema({ query, subscription: { events } }))
      const { metrics } = yield* observed(Effect.scoped(Gql.subscribe(schema, { document: "subscription { events }" })))
      expect(counted(metrics)).toEqual({})
    }))

  it.effect("have the time that the operation took", () =>
    Effect.gen(function*() {
      const fiber = yield* Effect.forkChild(observed(run({ document: "{ slow }" })))
      yield* TestClock.adjust("3 seconds")
      const { metrics } = yield* Fiber.join(fiber)
      expect(metrics).toMatchObject([{ id: "graphql_operation_duration", attributes: { time_unit: "milliseconds" }, state: { count: 1, sum: 3_000 } }])
    }))

  it.effect("count one that is interrupted", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const schema = yield* Gql.compile(Gql.schema({
        query: { wait: Gql.field({ output: Gql.Int, resolve: () => Effect.andThen(Deferred.succeed(started, undefined), Effect.never) }) }
      }))
      const { metrics } = yield* observed(Effect.gen(function*() {
        const fiber = yield* Effect.forkChild(Gql.execute(schema, { document: "{ wait }" }))
        yield* Deferred.await(started)
        yield* Fiber.interrupt(fiber)
      }))
      expect(counted(metrics)).toEqual({ "graphql_operation_duration outcome=interrupted type=query": 1 })
    }))

  it.effect("count one that dies, because its operation does not fit the schema", () =>
    Effect.gen(function*() {
      const schema = yield* compiled
      const { metrics } = yield* observed(Effect.exit(
        executeOperation(schema, { type: "query", selections: [{ responseKey: "nope", field: "nope" }] }, { concurrency: 1, inputs: { left: 1 }, work: 10 })
      ))
      expect(counted(metrics)).toEqual({ "graphql_operation_duration outcome=defect type=query": 1 })
    }))

  it.effect("do not grow with what clients send", () =>
    Effect.gen(function*() {
      const requests = Array.from({ length: 200 }, (_, index): ReadonlyArray<Gql.Request> => [
        { document: `query Name${index} { echo(text: "text${index}") alias${index}: user { broken } }` },
        { document: `{ unknown${index} }` },
        { document: `query Name${index}($text: Int!) { echo(text: "a") }`, variables: { text: `text${index}` } }
      ]).flat()
      const { metrics } = yield* observed(Effect.forEach(requests, run, { concurrency: 10 }))
      expect(counted(metrics)).toEqual({
        "graphql_operation_duration outcome=partial type=query": 200,
        "graphql_requests_refused reason=validate": 400
      })
    }))

  it.effect("have the size of each batch", () =>
    Effect.gen(function*() {
      const resolver = RequestResolver.make<GetName>((entries) =>
        Effect.sync(() => {
          for (const entry of entries) entry.completeUnsafe(Exit.succeed(entry.request.id))
        }))
      const name = Gql.field({
        args: { id: Gql.nonNull(Gql.ID) },
        output: Gql.String,
        resolve: (_, { id }) => Names.use((names) => Cache.get(names, new GetName({ id })))
      })
      const schema = yield* Gql.compile(Gql.schema({ query: { name } }))
      const { metrics } = yield* observed(
        Gql.execute(schema, { document: `{ a: name(id: "1") b: name(id: "2") c: name(id: "3") d: name(id: "1") }` }).pipe(
          Effect.provideServiceEffect(Names, Gql.loader(resolver))
        )
      )
      expect(metrics.find(({ id }) => id === "graphql_batch_size")).toMatchObject({ attributes: undefined, state: { count: 1, sum: 3 } })
    }))
})

describe("the spans of a request", () => {
  it.effect("say which operation ran and how it ended", () =>
    Effect.gen(function*() {
      const { spans } = yield* observed(run({ document: "query Mine { user { broken } }" }))
      const [execute, prepare, operation] = ["GraphQL.execute", "GraphQL.prepare", "GraphQL.operation"].map((name) => spans.find((span) => span.name === name))
      expect(prepare?.parent).toMatchObject({ value: { spanId: execute?.spanId } })
      expect(operation?.parent).toMatchObject({ value: { spanId: execute?.spanId } })
      expect(Object.fromEntries(operation?.attributes ?? [])).toEqual({
        "graphql.operation.name": "Mine",
        "graphql.operation.type": "query",
        "graphql.operation.outcome": "partial"
      })
    }))

  it.effect("have no document, variable or cause", () =>
    Effect.gen(function*() {
      const { spans } = yield* observed(run({ document: `query ($text: String!) { echo(text: $text) required }`, variables: { text: "a-variable" } }))
      const operation = spans.find(({ name }) => name === "GraphQL.operation")
      expect(Object.fromEntries(operation?.attributes ?? [])).toEqual({ "graphql.operation.type": "query", "graphql.operation.outcome": "failed" })
      const seen = spans.map(({ attributes, events, status }) => JSON.stringify([[...attributes], events, status], (_, value: unknown) => typeof value === "bigint" ? `${value}` : value)).join("\n")
      for (const text of ["echo", "a-variable", secret]) expect(seen).not.toContain(text)
    }))
})

describe("the log", () => {
  it.effect.each([
    ["broken", "A GraphQL field failed"],
    ["wrong", "A resolver returned a value that is not a valid Int"],
    ["unnamed", "A resolver returned a value that is not a valid Named"]
  ])("names the field of the schema that failed, and not its alias: %s", ([field, message]) =>
    Effect.gen(function*() {
      const { logs } = yield* observed(run({ document: `{ user { alias: ${field}${field === "unnamed" ? " { __typename }" : ""} } }` }))
      expect(logs).toMatchObject([{ message: expect.arrayContaining([message]), annotations: { "graphql.field": `User.${field}` } }])
    }))

  it.effect("has the span of the operation below a failure, and the place that called `execute`", () =>
    Effect.gen(function*() {
      const { logs } = yield* observed(run({ document: "{ required }" }))
      const lines = logs[0]?.cause.split("\n").map((line) => line.trim()) ?? []
      // The span is not at a place of the application, so it names none.
      expect(lines).toContain("at GraphQL.operation")
      expect(lines).toContainEqual(expect.stringMatching(/^at GraphQL\.execute \(.*telemetry\.test\.ts/))
    }))
})

const throwing = <A extends object>(value: A, key: PropertyKey) => Object.defineProperty(value, key, { get: () => {
  throw new Error(secret)
} })
const rowsOf = (length: number) => Array.from({ length }, (_, index) => ({ id: `${index}`, count: index }))

describe("a value that cannot be read or written", () => {
  const Row = Gql.object("Row", Schema.Struct({ id: Schema.String, count: Schema.Number }), { id: Gql.property("id", Gql.ID), count: Gql.property("count", Gql.Int) })

  it.effect.each([1, 2, 51].flatMap((length) => [
    { name: "a property that throws", length, path: ["id"], message: "Internal error", logged: "A GraphQL field failed", field: "Row.id", break: (rows: Array<object>, at: number) => throwing(rows[at] ?? {}, "id") },
    { name: "a property of the wrong type", length, path: ["count"], message: "The value of this field is not a valid Int", logged: "A resolver returned a value that is not a valid Int", field: "Row.count", break: (rows: Array<object>, at: number) => Object.assign(rows[at] ?? {}, { count: secret }) },
    { name: "an item that throws", length, path: [], message: "Internal error", logged: "A GraphQL field failed", field: "Query.rows", break: (rows: Array<object>, at: number) => throwing(rows, at) }
  ]))("is one log with its field, one error without the cause, and no span of its own: $name in a list of $length", ({ break: breakRow, field, length, logged, message, path }) =>
    Effect.gen(function*() {
      const rows = rowsOf(length)
      breakRow(rows, length - 1)
      const schema = yield* Gql.compile(Gql.schema({ query: { rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed(rows) }) } }))
      const { logs, metrics, result, spans } = yield* observed(Gql.execute(schema, { document: "{ rows { alias: id other: count } }" }))
      const alias = path.map((name) => name === "id" ? "alias" : "other")
      expect(result.errors).toMatchObject([{ message, path: ["rows", length - 1, ...alias] }])
      expect(JSON.stringify(result)).not.toContain(secret)
      expect(logs).toMatchObject([{ message: expect.arrayContaining([logged]), annotations: { "graphql.field": field } }])
      expect(spans.map(({ name }) => name).toSorted()).toEqual(["GraphQL.execute", "GraphQL.operation", "GraphQL.prepare"])
      expect(counted(metrics)).toEqual({ "graphql_operation_duration outcome=partial type=query": 1 })
    }))
})
