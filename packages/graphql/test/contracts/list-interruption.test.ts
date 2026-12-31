import { describe, expect, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import * as Gql from "../../src/index.ts"

const turns = (count: number) => Effect.repeat(Effect.yieldNow, { times: count })
const idsOf = (length: number) => Array.from({ length }, (_, index) => ({ id: `${index}` }))

/** Rows with a property, and a resolver that blocks until `isBlocked` is false. */
const makeApi = (length: number, onRead: () => void) => {
  const state = { isBlocked: true, entered: 0, released: 0, onBlocked: () => {} }
  const rows = Array.from({ length }, (_, index) => ({
    get id() {
      onRead()
      return `${index}`
    }
  }))
  const blocks = <A>(value: A) => Effect.suspend(() => {
    if (!state.isBlocked) return Effect.succeed(value)
    state.entered++
    state.onBlocked()
    return Effect.onExit(Effect.never, () => Effect.andThen(Effect.yieldNow, Effect.sync(() => {
      state.released++
    })))
  })
  const Row = Gql.object("Row", Schema.Struct({ id: Schema.String }), {
    id: Gql.property("id", Gql.ID),
    waits: Gql.field({ output: Gql.ID, resolve: ({ id }) => blocks(id) })
  })
  const query = { rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed(rows) }), waits: Gql.field({ output: Gql.ID, resolve: () => blocks("root") }) }
  return { schema: Gql.schema({ query }), state }
}

describe("interrupting a request with a list", () => {
  // A request lets others go first after about 1,000 objects and selections. Each of these rows is one of both.
  const mostReads = 500

  it.effect.each([1, 16].flatMap((concurrency) => [[1, 1], [2, 1], [50, 25], [51, 1], [51, 50], [51, 51], [101, 99], [3_000, 1], [3_000, 1_501]].map(([length = 0, at = 0]) => ({ concurrency, length, at }))))(
    "inside getter $at of $length ends it once, and the operation still works, with $concurrency resolvers at a time",
    ({ at, concurrency, length }) =>
      Effect.gen(function*() {
        let reads = 0
        let interrupt: (() => void) | undefined
        const { schema } = makeApi(length, () => {
          reads++
          if (reads === at) interrupt?.()
        })
        const compiled = yield* Gql.compile(schema, { concurrency })
        const operation = yield* Gql.prepare(compiled, "{ rows { id } }")
        let released = 0
        const request = Effect.scoped(Effect.andThen(Effect.acquireRelease(Effect.void, () => Effect.sync(() => released++)), Gql.execute(compiled, { operation })))
        const fiber = yield* Effect.forkChild(request)
        interrupt = () => fiber.interruptUnsafe()
        const exit = yield* Fiber.await(fiber)

        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        expect(released).toBe(1)
        expect(reads - at).toBeLessThanOrEqual(mostReads)
        const atTheEnd = reads
        yield* turns(20)
        expect(reads).toBe(atTheEnd)
        expect(JSON.stringify(yield* request)).toBe(JSON.stringify({ data: { rows: idsOf(length) } }))
        expect(reads).toBe(atTheEnd + length)
      })
  )

  it.effect.each([1, 16].flatMap((concurrency) => ["waits", "id waits"].map((selection) => ({ concurrency, selection }))))(
    "releases each blocked resolver once, and starts no other one, with $concurrency at a time: $selection",
    ({ concurrency, selection }) =>
      Effect.gen(function*() {
        const { schema, state } = makeApi(101, () => {})
        const compiled = yield* Gql.compile(schema, { concurrency })
        const operation = yield* Gql.prepare(compiled, `{ rows { ${selection} } }`)
        for (let round = 1; round <= 3; round++) {
          const allBlocked = yield* Deferred.make<void>()
          state.onBlocked = () => {
            if (state.entered === round * concurrency) Deferred.doneUnsafe(allBlocked, Effect.void)
          }
          const fiber = yield* Effect.forkChild(Gql.execute(compiled, { operation }))
          yield* Deferred.await(allBlocked)
          yield* turns(20)
          yield* Fiber.interrupt(fiber)
          expect([state.entered, state.released]).toEqual([round * concurrency, round * concurrency])
        }
        yield* turns(20)
        expect(state.entered).toBe(3 * concurrency)
        state.isBlocked = false
        const expected = idsOf(101).map(({ id }) => selection === "waits" ? { waits: id } : { id, waits: id })
        expect(yield* Gql.execute(compiled, { operation })).toEqual({ data: { rows: expected } })
      })
  )

  it.effect.each([1, 2, 51])("of %i that waits for its first permit reads no property", (length) =>
    Effect.gen(function*() {
      let reads = 0
      const { schema, state } = makeApi(length, () => {
        reads++
      })
      const compiled = yield* Gql.compile(schema, { concurrency: 1 })
      const operation = yield* Gql.prepare(compiled, "query ($first: Boolean!) { rows @include(if: $first) { id } waits rows { id } }")
      // The list is there before the other field blocks, and its properties need the permit that this field has.
      const blocked = yield* Deferred.make<void>()
      state.onBlocked = () => {
        Deferred.doneUnsafe(blocked, Effect.void)
      }
      const fiber = yield* Effect.forkChild(Gql.execute(compiled, { operation, variables: { first: false } }))
      yield* Deferred.await(blocked)
      yield* turns(20)
      yield* Fiber.interrupt(fiber)
      yield* turns(20)
      expect([reads, state.entered, state.released]).toEqual([0, 1, 1])
      state.isBlocked = false
      expect(yield* Gql.execute(compiled, { operation, variables: { first: true } })).toEqual({ data: { rows: idsOf(length), waits: "root" } })
    }))
})

/** Counts how many of these resolvers run at the same time. Each lets others start before it ends. */
const makeCounted = (length: number) => {
  const events: Array<string> = []
  let running = 0
  let most = 0
  const counted = <A>(name: string, value: A) => Effect.gen(function*() {
    events.push(`${name} starts`)
    running++
    most = Math.max(most, running)
    yield* turns(3)
    running--
    events.push(`${name} ends`)
    return value
  })
  const Row = Gql.object("Row", Schema.Struct({ id: Schema.String }), {
    id: Gql.property("id", Gql.ID),
    slow: Gql.field({ output: Gql.ID, resolve: ({ id }) => counted("slow", id) })
  })
  const rows = Gql.field({ args: { name: Gql.nonNull(Gql.String) }, output: Gql.list(Row), resolve: (_, { name }) => counted(name, idsOf(length)) })
  return { schema: Gql.schema({ query: { rows }, mutation: { rows } }), events, most: () => most }
}

describe("the resolvers below a list", () => {
  const cases = ["query", "mutation"].flatMap((operation) => ["slow", "id slow"].flatMap((selection) => [[1, 1], [2, 2], [16, 16], [1_000, 101]].map(([concurrency = 0, most = 0]) => ({ operation, selection, concurrency, most }))))
  it.effect.each(cases)("run $most at a time when $concurrency may: $operation, $selection", ({ concurrency, most: expected, operation, selection }) =>
    Effect.gen(function*() {
      const { most, schema } = makeCounted(101)
      const { data } = yield* Gql.execute(yield* Gql.compile(schema, { concurrency }), { document: `${operation} { rows(name: "a") { ${selection} } }` })
      expect(data?.["rows"]).toHaveLength(101)
      expect(most()).toBe(expected)
    }))

  it.effect.each([1, 2, 51])("all end before the next root field of a mutation starts, for a list of %i", (length) =>
    Effect.gen(function*() {
      for (const concurrency of [1, 16]) {
        const { events, schema } = makeCounted(length)
        yield* Gql.execute(yield* Gql.compile(schema, { concurrency }), { document: `mutation { a: rows(name: "first") { slow } b: rows(name: "second") { slow } }` })
        const second = events.indexOf("second starts")
        const [before, after] = [events.slice(0, second), events.slice(second)].map((part) => part.filter((event) => event === "slow ends").length)
        expect([before, after]).toEqual([length, length])
        expect(events.slice(0, 2)).toEqual(["first starts", "first ends"])
      }
    }))
})
