import { describe, expect, it } from "@effect/vitest"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Result, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as Gql from "../../src/index.ts"

const Empty = Schema.Struct({})

/** Resolvers that leave a fiber, which needs a few turns to clean up when it is interrupted. Then they do `after`. */
const makeApi = (after: Effect.Effect<unknown> = Effect.void) => {
  const events: Array<string> = []
  const note = (event: string) => Effect.sync(() => {
    events.push(event)
  })
  const leave = (name: string) => Effect.onInterrupt(Effect.never, () => Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 3 }), note(`${name} ended`))).pipe(
    Effect.forkChild({ startImmediately: true }),
    Effect.andThen(after),
    Effect.as(1)
  )
  const leaves = (name: string) => Gql.field({ output: Gql.Int, resolve: () => leave(name) })
  const Inner = Gql.object("Inner", Empty, { leaves: leaves("inner") })
  const Outer = Gql.object("Outer", Empty, { inner: Gql.field({ output: Inner, resolve: () => Effect.succeed({}) }) })
  const root = {
    leaves: leaves("root"),
    other: leaves("other"),
    required: Gql.field({ output: Gql.nonNull(Gql.Int), resolve: () => leave("required") }),
    outer: Gql.field({ output: Outer, resolve: () => Effect.succeed({}) }),
    list: Gql.field({ output: Gql.list(Inner), resolve: () => Effect.succeed([{}, {}]) })
  }
  const ticks = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.make(1, 2)), resolve: (tick) => leave(`event ${tick}`) })
  return { events, note, schema: Gql.schema({ query: root, mutation: root, subscription: { ticks } }) }
}
const operations = ["query", "mutation"]

/** Notes each result of the subscription. */
const runEvents = ({ note, schema }: ReturnType<typeof makeApi>, options?: { readonly timeout: "1 second" }) =>
  Effect.scoped(Effect.gen(function*() {
    const started = yield* Gql.subscribe(yield* Gql.compile(schema), { document: "subscription { ticks }" }, options)
    if (Result.isFailure(started)) return expect.fail(JSON.stringify(started.failure))
    yield* Stream.runForEach(started.success, ({ errors }) => note(errors === undefined ? "result" : "error"))
  }))

describe("a fiber that a resolver leaves", () => {
  it.effect.each(operations.flatMap((operation) => [
    { document: `${operation} { leaves }`, left: ["root ended"] },
    { document: `${operation} { leaves other }`, left: ["root ended", "other ended"] },
    { document: `${operation} { outer { inner { leaves } } }`, left: ["inner ended"] },
    { document: `${operation} { list { leaves } }`, left: ["inner ended", "inner ended"] }
  ]))("has ended when `execute` returns, also when the caller goes on: $document", ({ document, left }) =>
    Effect.gen(function*() {
      const { events, note, schema } = makeApi()
      const compiled = yield* Gql.compile(schema)
      yield* Effect.andThen(Gql.execute(compiled, { document }), note("returned"))
      yield* Effect.andThen(Gql.execute(compiled, { document }), note("returned"))
      expect(events).toEqual([...left, "returned", ...left, "returned"])
    }))

  it.effect("has ended before the next root field of a mutation starts", () =>
    Effect.gen(function*() {
      const events: Array<string> = []
      const note = (event: string) => Effect.sync(() => {
        events.push(event)
      })
      const step = Gql.field({
        output: Gql.Int,
        resolve: () => note("starts").pipe(
          Effect.andThen(Effect.forkChild(Effect.onInterrupt(Effect.never, () => note("ended")), { startImmediately: true })),
          Effect.as(1)
        )
      })
      const compiled = yield* Gql.compile(Gql.schema({ query: { step }, mutation: { step } }))
      yield* Gql.execute(compiled, { document: "mutation { a: step b: step }" })
      expect(events).toEqual(["starts", "ended", "starts", "ended"])
    }))

  it.effect.each(operations)("is waited for in a %s when it is uninterruptible", (operation) =>
    Effect.gen(function*() {
      const events: Array<string> = []
      const note = (event: string) => Effect.sync(() => {
        events.push(event)
      })
      const work = Effect.uninterruptible(Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 3 }), note("done")))
      const save = Gql.field({ output: Gql.Int, resolve: () => Effect.as(Effect.forkChild(work, { startImmediately: true }), 1) })
      const compiled = yield* Gql.compile(Gql.schema({ query: { save }, mutation: { save } }))
      yield* Effect.andThen(Gql.execute(compiled, { document: `${operation} { save }` }), note("returned"))
      expect(events).toEqual(["done", "returned"])
    }))

  it.effect.each(operations.flatMap((operation) => ["leaves", "required"].map((field) => ({ operation, field }))))(
    "has ended when `execute` returns after its resolver failed: $operation { $field }",
    ({ field, operation }) =>
      Effect.gen(function*() {
        const { events, note, schema } = makeApi(Effect.die("broken"))
        const compiled = yield* Gql.compile(schema)
        const { errors } = yield* Effect.tap(Gql.execute(compiled, { document: `${operation} { ${field} }` }), () => note("returned"))
        expect(errors).toHaveLength(1)
        expect(events).toEqual([field === "leaves" ? "root ended" : "required ended", "returned"])
      })
  )

  it.effect.each(operations)("has ended when a deadline of a %s has passed", (operation) =>
    Effect.gen(function*() {
      const isWaiting = yield* Deferred.make<void>()
      const { events, note, schema } = makeApi(Effect.andThen(Deferred.succeed(isWaiting, undefined), Effect.never))
      const compiled = yield* Gql.compile(schema)
      const request = yield* Gql.execute(compiled, { document: `${operation} { leaves }` }).pipe(
        Effect.timeoutOption("1 second"),
        Effect.andThen(note("returned")),
        Effect.forkChild
      )
      yield* Deferred.await(isWaiting)
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(request)
      expect(events).toEqual(["root ended", "returned"])
    }))

  it.effect.each(operations)("has ended when the interruption of a %s ends", (operation) =>
    Effect.gen(function*() {
      const isWaiting = yield* Deferred.make<void>()
      const { events, schema } = makeApi(Effect.andThen(Deferred.succeed(isWaiting, undefined), Effect.never))
      const request = yield* Effect.forkChild(Gql.execute(yield* Gql.compile(schema), { document: `${operation} { leaves }` }))
      yield* Deferred.await(isWaiting)
      yield* Fiber.interrupt(request)
      expect(events).toEqual(["root ended"])
    }))
})

describe("a fiber that a resolver leaves during an event", () => {
  it.effect.each([
    { name: "a value", after: Effect.void, result: "result" },
    { name: "an error", after: Effect.die("broken"), result: "error" }
  ])("has ended when the subscription gives $name", ({ after, result }) =>
    Effect.gen(function*() {
      const api = makeApi(after)
      yield* runEvents(api)
      expect(api.events).toEqual(["event 1 ended", result, "event 2 ended", result])
    }))

  it.effect("has ended when the subscription says that the event took too long", () =>
    Effect.gen(function*() {
      const api = makeApi(Effect.never)
      const running = yield* Effect.forkChild(runEvents(api, { timeout: "1 second" }))
      yield* TestClock.adjust("1 second")
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(running)
      expect(api.events).toEqual(["event 1 ended", "error", "event 2 ended", "error"])
    }))

  it.effect("has ended when the interruption of the subscription ends", () =>
    Effect.gen(function*() {
      const isWaiting = yield* Deferred.make<void>()
      const api = makeApi(Effect.andThen(Deferred.succeed(isWaiting, undefined), Effect.never))
      const running = yield* Effect.forkChild(runEvents(api))
      yield* Deferred.await(isWaiting)
      yield* Fiber.interrupt(running)
      expect(api.events).toEqual(["event 1 ended"])
    }))
})

it.effect("work in the scope of the layer of a service goes on after a mutation, until that scope closes", () =>
  Effect.gen(function*() {
    class Mailer extends Context.Service<Mailer, { readonly send: (to: string) => Effect.Effect<void> }>()("test/Mailer") {}
    const events: Array<string> = []
    const mayDeliver = yield* Deferred.make<void>()
    const isDelivered = yield* Deferred.make<void>()
    const deliver = (to: string) => Deferred.await(mayDeliver).pipe(
      Effect.andThen(Effect.sync(() => {
        events.push(`delivered to ${to}`)
      })),
      Effect.andThen(Deferred.succeed(isDelivered, undefined)),
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Effect.sync(() => {
        events.push("stopped")
      }))
    )
    const MailerLive = Layer.effect(Mailer, Effect.gen(function*() {
      const scope = yield* Effect.scope
      return { send: (to: string) => Effect.asVoid(Effect.forkIn(deliver(to), scope)) }
    }))
    const invite = Gql.field({ output: Gql.Int, resolve: () => Effect.as(Mailer.use((mailer) => mailer.send("ada")), 1) })
    const compiled = yield* Gql.compile(Gql.schema({ query: { invite }, mutation: { invite } }))

    const application = yield* Scope.make()
    const services = yield* Layer.buildWithScope(MailerLive, application)
    expect(yield* Effect.provideContext(Gql.execute(compiled, { document: "mutation { invite }" }), services)).toEqual({ data: { invite: 1 } })
    expect(events).toEqual([])
    yield* Deferred.succeed(mayDeliver, undefined)
    yield* Deferred.await(isDelivered)
    expect(events).toEqual(["delivered to ada"])
    yield* Scope.close(application, Exit.void)
    expect(events).toEqual(["delivered to ada", "stopped"])
  }))
