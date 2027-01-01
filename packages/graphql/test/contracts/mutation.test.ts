import { describe, expect, it } from "@effect/vitest"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import * as Gql from "../../src/index.ts"

class Rejected extends Schema.TaggedError<Rejected>()("Rejected", { reason: Schema.String }) {}

const reject = () => Effect.fail(new Rejected({ reason: "No room" }))
const errors = ({ reason }: Rejected) => ({ message: reason })

const Empty = Schema.Struct({})
const query = { ok: Gql.field({ output: Gql.String, resolve: () => Effect.succeed("ok") }) }

/** Writes down what happens, in the order in which it happens. */
const makeTrace = () => {
  const events: Array<string> = []
  return {
    events,
    note: (event: string) => Effect.sync(() => {
      events.push(event)
    }),
    /** Notes when the effect starts, and how it ends. */
    around: <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        events.push(`${name} starts`)
        return effect
      }).pipe(
        Effect.onExit((exit) => Effect.sync(() => {
          events.push(`${name} ${Exit.isSuccess(exit) ? "ends" : "stops"}`)
        }))
      )
  }
}

const execute = <R>(schema: Gql.SchemaDefinition<R>, document: string, options?: Gql.CompileOptions) =>
  Effect.flatMap(Gql.compile(schema, options), (compiled) => Gql.execute(compiled, { document }))

// Each needs the other one to have started.
const meet = (own: Deferred.Deferred<void>, other: Deferred.Deferred<void>) =>
  Gql.field({ output: Gql.Int, resolve: () => Deferred.succeed(own, undefined).pipe(Effect.andThen(Deferred.await(other)), Effect.as(1)) })

/** A store in which each write is visible to the next one. */
const makeStore = () => {
  const written: Array<number> = []
  const write = Gql.field({
    args: { n: Gql.nonNull(Gql.Int) },
    output: Gql.list(Gql.nonNull(Gql.Int)),
    resolve: (_, { n }) => Effect.sync(() => {
      written.push(n)
      return [...written]
    })
  })
  return {
    written,
    mutation: {
      write,
      optional: Gql.field({ output: Gql.Int, resolve: reject, errors }),
      required: Gql.field({ output: Gql.nonNull(Gql.Int), resolve: reject, errors })
    }
  }
}

describe("the root fields of a mutation", () => {
  /** `slow` can only end after `deepest`, which is below its sibling and gives other fibers a turn first. */
  const makeSteps = Effect.gen(function*() {
    const trace = makeTrace()
    const reached = yield* Deferred.make<void>()
    const leaf = (name: string, work: Effect.Effect<unknown> = Effect.void, then: Effect.Effect<unknown> = Effect.void) =>
      Gql.field({ output: Gql.Int, resolve: () => trace.around(name, work).pipe(Effect.andThen(then), Effect.as(1)) })
    const Deep = Gql.object("Deep", Empty, { deepest: leaf("deepest", Effect.repeat(Effect.yieldNow, { times: 5 }), Deferred.succeed(reached, undefined)) })
    const Step = Gql.object("Step", Empty, {
      slow: leaf("slow", Deferred.await(reached)),
      quick: Gql.field({ output: Deep, resolve: () => Effect.succeed({}) })
    })
    const mutation = {
      first: Gql.field({ output: Step, resolve: () => trace.around("first", Effect.succeed({})) }),
      second: leaf("second")
    }
    return { mutation, trace }
  })

  // With 2, the limit alone gives this order too. That case is there for a field that would wait for its own children.
  for (const concurrency of [2, 16, 1_000_000]) {
    it.effect(`start after everything below the one before has ended, with ${concurrency} resolvers at the same time`, () =>
      Effect.gen(function*() {
        const { mutation, trace } = yield* makeSteps
        const result = yield* execute(Gql.schema({ query, mutation }), "mutation { first { slow quick { deepest } } second }", { concurrency })

        expect(result).toEqual({ data: { first: { slow: 1, quick: { deepest: 1 } }, second: 1 } })
        expect(trace.events).toEqual([
          "first starts", "first ends", "slow starts", "deepest starts", "deepest ends", "slow ends", "second starts", "second ends"
        ])
      }))
  }

  it.effect("run together in a query, where the same resolvers do not wait", () =>
    Effect.gen(function*() {
      const { mutation, trace } = yield* makeSteps
      yield* execute(Gql.schema({ query: mutation }), "{ first { slow quick { deepest } } second }")

      expect(trace.events.indexOf("second starts")).toBeLessThan(trace.events.indexOf("slow ends"))
    }))

  it.effect("let the fields below them run at the same time", () =>
    Effect.gen(function*() {
      const [left, right] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const Pair = Gql.object("Pair", Empty, { left: meet(left, right), right: meet(right, left) })
      const mutation = { pair: Gql.field({ output: Pair, resolve: () => Effect.succeed({}) }) }

      expect(yield* execute(Gql.schema({ query, mutation }), "mutation { pair { left right } }")).toEqual({ data: { pair: { left: 1, right: 1 } } })
    }))

  it.effect("do not wait for each other forever when one resolver may run at a time", () =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const Step = Gql.object("Step", Empty, { done: Gql.field({ output: Gql.Int, resolve: () => Effect.as(trace.note("done"), 1) }) })
      const add = Gql.field({ args: { n: Gql.nonNull(Gql.Int) }, output: Step, resolve: (_, { n }) => Effect.as(trace.note(`add ${n}`), {}) })
      const result = yield* execute(Gql.schema({ query, mutation: { add } }), "mutation { b: add(n: 1) { done } a: add(n: 2) { done } }", { concurrency: 1 })

      expect(JSON.stringify(result)).toBe(`{"data":{"b":{"done":1},"a":{"done":1}}}`)
      expect(trace.events).toEqual(["add 1", "done", "add 2", "done"])
    }))

  it.effect("go on after one that fails where null is allowed", () =>
    Effect.gen(function*() {
      const { mutation, written } = makeStore()
      expect(yield* execute(Gql.schema({ query, mutation }), "mutation { a: write(n: 1) optional b: write(n: 2) }")).toEqual({
        errors: [{ message: "No room", path: ["optional"], locations: [{ line: 1, column: 27 }] }],
        data: { a: [1], optional: null, b: [1, 2] }
      })
      expect(written).toEqual([1, 2])
    }))

  it.effect("do not start after one that makes all of the data null, and what is written stays", () =>
    Effect.gen(function*() {
      const { mutation, written } = makeStore()
      expect(yield* execute(Gql.schema({ query, mutation }), "mutation { a: write(n: 1) required b: write(n: 2) }")).toEqual({
        errors: [{ message: "No room", path: ["required"], locations: [{ line: 1, column: 27 }] }],
        data: null
      })
      expect(written).toEqual([1])
    }))

  it.effect("start after the siblings that a failure cancelled have cleaned up", () =>
    Effect.gen(function*() {
      const trace = makeTrace()
      const started = yield* Deferred.make<void>()
      const Step = Gql.object("Step", Empty, {
        waits: Gql.field({
          output: Gql.Int,
          resolve: () => Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.andThen(Effect.yieldNow, trace.note("cleaned up")))
          )
        }),
        fails: Gql.field({ output: Gql.nonNull(Gql.Int), resolve: () => Effect.andThen(Deferred.await(started), reject()), errors })
      })
      const mutation = {
        first: Gql.field({ output: Step, resolve: () => Effect.succeed({}) }),
        second: Gql.field({ output: Gql.Int, resolve: () => Effect.as(trace.note("second"), 2) })
      }
      const result = yield* execute(Gql.schema({ query, mutation }), "mutation { first { waits fails } second }")

      expect(result.data).toEqual({ first: null, second: 2 })
      expect(trace.events).toEqual(["cleaned up", "second"])
    }))
})

const interruptDuring = (isInterruptible: boolean) =>
  Effect.gen(function*() {
    const trace = makeTrace()
    const [started, finish] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    const work = trace.around("first", Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(finish)))
    const mutation = {
      first: Gql.field({ output: Gql.Int, resolve: () => Effect.as(isInterruptible ? work : Effect.uninterruptible(work), 1) }),
      second: Gql.field({ output: Gql.Int, resolve: () => Effect.as(trace.around("second", Effect.void), 2) })
    }
    const request = yield* Effect.forkChild(execute(Gql.schema({ query, mutation }), "mutation { first second }"))
    yield* Deferred.await(started)
    const interruption = yield* Effect.forkChild(Fiber.interrupt(request), { startImmediately: true })
    if (!isInterruptible) yield* Deferred.succeed(finish, undefined)
    yield* Fiber.join(interruption)
    return trace.events
  })

describe("interrupting a mutation", () => {
  it.effect("stops the root field that runs, and starts no other one", () =>
    Effect.gen(function*() {
      expect(yield* interruptDuring(true)).toEqual(["first starts", "first stops"])
    }))

  it.effect("lets a write end that cannot be interrupted, and then starts no other one", () =>
    Effect.gen(function*() {
      expect(yield* interruptDuring(false)).toEqual(["first starts", "first ends"])
    }))
})

describe("a schema with mutations", () => {
  class Store extends Context.Service<Store, { readonly write: Effect.Effect<number> }>()("test/Store") {}
  const write = Gql.field({ description: "Writes one.", output: Gql.Int, resolve: () => Store.use((store) => store.write) })

  it.effect("tells clients which type a mutation starts with", () =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(Gql.schema({ query, mutation: { write } }))
      const document = "{ __schema { queryType { name } mutationType { name fields { name description } } subscriptionType { name } } }"
      expect((yield* Effect.provide(Gql.execute(compiled, { document }), Layer.succeed(Store, { write: Effect.succeed(1) }))).data).toEqual({
        __schema: { queryType: { name: "Query" }, mutationType: { name: "Mutation", fields: [{ name: "write", description: "Writes one." }] }, subscriptionType: null }
      })
      expect(Gql.toSDL(compiled)).toBe("type Query {\n  ok: String\n}\n\ntype Mutation {\n  \"Writes one.\"\n  write: Int\n}\n")
    }))

  it.effect("names both types in its text when it says something about itself", () =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(Gql.schema({ description: "About", query, mutation: { write } }))
      expect(Gql.toSDL(compiled)).toMatch(/^"About"\nschema \{\n {2}query: Query\n {2}mutation: Mutation\n\}\n/)
    }))

  it.effect("cannot have another type with that name, or a mutation without fields", () =>
    Effect.gen(function*() {
      const Other = Gql.object("Mutation", Empty, query)
      const other = Gql.field({ output: Other, resolve: () => Effect.succeed({}) })
      expect((yield* Effect.flip(Gql.compile(Gql.schema({ query: { other }, mutation: { write } })))).diagnostics)
        .toEqual([{ path: "Query.other", message: "refers to a second type with the name \"Mutation\"" }])
      expect((yield* Effect.flip(Gql.compile(Gql.schema({ query, mutation: {} })))).diagnostics)
        .toEqual([{ path: "Mutation", message: "has no fields" }])
    }))

  it.effect("runs a prepared mutation each time that it is asked to", () =>
    Effect.gen(function*() {
      const written: Array<number> = []
      const compiled = yield* Gql.compile(Gql.schema({ query, mutation: { write } }))
      const operation = yield* Gql.prepare(compiled, { document: "query Read { ok } mutation Write { write }", operationName: "Write" })
      const run = Effect.provide(Gql.execute(compiled, { operation }), Layer.succeed(Store, { write: Effect.sync(() => written.push(1)) }))
      expect([yield* run, yield* run]).toEqual([{ data: { write: 1 } }, { data: { write: 2 } }])
    }))
})
