import { describe, expect, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import * as Gql from "../../src/index.ts"

const turns = (count: number) => Effect.repeat(Effect.yieldNow, { times: count })
const idsOf = (length: number) => Array.from({ length }, (_, index) => ({ id: `${index}` }))

/** Rows with a property, and a resolver that blocks until `isBlocked` is false. */
const makeApi = (length: number, onRead: () => void) => {
  const state = { isBlocked: true, entered: 0, released: 0, lists: 0, onBlocked: () => {} }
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
  const query = { rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.sync(() => {
    state.lists++
    return rows
  }) }) }
  return { schema: (others: { readonly waits?: Gql.Field<unknown, never> } = {}) => Gql.schema({ query: { ...query, ...others } }), state }
}

describe("interrupting a request with a list", () => {
  // A request lets others go first after about 1,000 objects and selections. This is that, with some room.
  const mostReads = 1_200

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
        const compiled = yield* Gql.compile(schema(), { concurrency })
        const operation = yield* Gql.prepare(compiled, { document: "{ rows { id } }" })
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

  it.effect.each([[1, 50], [50, 50], [51, 100], [120, 120]] as const)(
    "inside getter %i of 120, in the fiber that reads it, reads at most the rest of its group of 50",
    ([at, last]) =>
      Effect.gen(function*() {
        let reads = 0
        const { schema } = makeApi(120, () => {
          reads++
          if (reads === at) Fiber.getCurrent()?.interruptUnsafe()
        })
        const exit = yield* Effect.exit(Gql.execute(yield* Gql.compile(schema()), { document: "{ rows { id } }" }))
        yield* turns(20)
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        expect(reads).toBeGreaterThanOrEqual(at)
        expect(reads).toBeLessThanOrEqual(last)
      })
  )

  it.effect.each([1, 16].flatMap((concurrency) => ["waits", "id waits"].map((selection) => ({ concurrency, selection }))))(
    "releases each blocked resolver once, and starts no other one, with $concurrency at a time: $selection",
    ({ concurrency, selection }) =>
      Effect.gen(function*() {
        const { schema, state } = makeApi(101, () => {})
        const compiled = yield* Gql.compile(schema(), { concurrency })
        const operation = yield* Gql.prepare(compiled, { document: `{ rows { ${selection} } }` })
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

  it.effect.each([1, 2, 51])("of %i reads nothing more of its objects when they were waiting for the resolver of one of them", (length) =>
    Effect.gen(function*() {
      let reads = 0
      const { schema, state } = makeApi(length, () => {
        reads++
      })
      const compiled = yield* Gql.compile(schema(), { concurrency: 1 })
      const operation = yield* Gql.prepare(compiled, { document: "{ rows { waits id } }" })
      // The resolver of the first object has the only permit.
      const blocked = yield* Deferred.make<void>()
      state.onBlocked = () => {
        Deferred.doneUnsafe(blocked, Effect.void)
      }
      const fiber = yield* Effect.forkChild(Gql.execute(compiled, { operation }))
      yield* Deferred.await(blocked)
      yield* turns(20)
      expect([state.lists, state.entered]).toEqual([1, 1])
      const before = reads
      yield* Fiber.interrupt(fiber)
      yield* turns(20)
      expect([reads, state.lists, state.entered, state.released]).toEqual([before, 1, 1, 1])
      state.isBlocked = false
      expect(yield* Gql.execute(compiled, { operation })).toEqual({ data: { rows: idsOf(length).map(({ id }) => ({ waits: id, id })) } })
    }))
})

/** Counts how many of these resolvers run at the same time. Each lets others start before it ends, and those of the objects wait some time until `together` of them run. */
const makeCounted = (length: number, together = 1) => {
  const events: Array<string> = []
  let running = 0
  let most = 0
  const counted = <A>(name: string, value: A, enough = 1) => Effect.gen(function*() {
    events.push(`${name} starts`)
    running++
    most = Math.max(most, running)
    yield* Effect.repeat(Effect.yieldNow, { until: () => most >= enough, times: 200 })
    yield* turns(3)
    running--
    events.push(`${name} ends`)
    return value
  })
  const Row = Gql.object("Row", Schema.Struct({ id: Schema.String }), {
    id: Gql.property("id", Gql.ID),
    slow: Gql.field({ output: Gql.ID, resolve: ({ id }) => counted("slow", id, together) })
  })
  const rows = Gql.field({ args: { name: Gql.nonNull(Gql.String) }, output: Gql.list(Row), resolve: (_, { name }) => counted(name, idsOf(length)) })
  return { schema: Gql.schema({ query: { rows }, mutation: { rows } }), events, most: () => most }
}

describe("the resolvers below a list", () => {
  const cases = ["query", "mutation"].flatMap((operation) => ["slow", "id slow"].flatMap((selection) => [1, 2, 16].map((concurrency) => ({ operation, selection, concurrency }))))
  it.effect.each(cases)("run $concurrency at a time when so many may: $operation, $selection", ({ concurrency, operation, selection }) =>
    Effect.gen(function*() {
      const { most, schema } = makeCounted(101)
      const { data } = yield* Gql.execute(yield* Gql.compile(schema, { concurrency }), { document: `${operation} { rows(name: "a") { ${selection} } }` })
      expect(data?.["rows"]).toHaveLength(101)
      expect(most()).toBe(concurrency)
    }))

  it.effect.each(["query", "mutation"].flatMap((operation) => ["slow", "id slow"].map((selection) => ({ operation, selection }))))(
    "do not wait for a whole group of 50 to end, and are never more than the limit: $operation, $selection",
    ({ operation, selection }) =>
      Effect.gen(function*() {
        const { most, schema } = makeCounted(101, 51)
        const { data } = yield* Gql.execute(yield* Gql.compile(schema, { concurrency: 75 }), { document: `${operation} { rows(name: "a") { ${selection} } }` })
        expect(data?.["rows"]).toHaveLength(101)
        expect(most()).toBeGreaterThan(50)
        expect(most()).toBeLessThanOrEqual(75)
      })
  )

  it.effect.each(["id", "id again: id"])("may all have started when a later part of a list comes, whose properties then wait for one to end: %s", (selection) =>
    Effect.gen(function*() {
      let reads = 0
      const { schema, state } = makeApi(3_000, () => {
        reads++
      })
      const [blocked, unblock] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const waits = Gql.field({ output: Gql.ID, resolve: () => Effect.as(Effect.andThen(Deferred.succeed(blocked, undefined), Deferred.await(unblock)), "root") })
      state.isBlocked = false
      const compiled = yield* Gql.compile(schema({ waits }), { concurrency: 1 })
      const fiber = yield* Effect.forkChild(Gql.execute(compiled, { document: `{ rows { ${selection} } waits }` }))
      yield* Deferred.await(blocked)
      const before = reads
      yield* turns(20)
      expect(reads).toBe(before)
      expect(before).toBeLessThan(3_000)
      yield* Deferred.succeed(unblock, undefined)
      const { data, errors } = yield* Fiber.join(fiber)
      expect(errors).toBeUndefined()
      expect(data).toMatchObject({ waits: "root", rows: idsOf(3_000) })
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
