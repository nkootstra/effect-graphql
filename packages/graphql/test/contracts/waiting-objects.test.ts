import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import * as Gql from "../../src/index.ts"

/**
 * On each of 4 levels, the objects of type A and B have their own selections,
 * and each of these takes most of the room at its depth. So objects wait at
 * every depth at the same time.
 */
const levels = 4
const document = (() => {
  let selections = "...Many __typename"
  for (let level = 0; level < levels; level++) selections = `...Many ... on A { broken } both { ${selections} } ... on A { ${"both { ".repeat(level + 1)} leaf ${"} ".repeat(level + 1)} }`
  return `{ both { ${selections} } } fragment Many on Both { ${"both { __typename } ".repeat(13_000)} }`
})()

const Level = Schema.Struct({ depth: Schema.Number })
type Level = typeof Level.Type

/** `broken` belongs to type A only, and is not nullable. */
const declare = (concurrency: number, options: {
  readonly broken?: Effect.Effect<number, Error>
  readonly both?: (depth: number) => Effect.Effect<void, Error>
}) => {
  const { both: before = () => Effect.void, broken = Effect.succeed(1) } = options
  const Both: Gql.InterfaceType<"Both"> = Gql.interface("Both", () => ({ both: Gql.signature({ output: Gql.list(Both) }), leaf: Gql.signature({ output: Gql.Int }) }))
  const both: Gql.Field<Level, never> = Gql.field({
    output: Gql.list(Both),
    errors: Gql.mask,
    resolve: ({ depth }: Level) => Effect.as(before(depth), [Gql.as(A, { depth: depth + 1 }), Gql.as(B, { depth: depth + 1 })])
  })
  const leaf = Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) })
  const A: Gql.ObjectType<Level, never, "Both"> = Gql.object("A", Level, () => ({ both, leaf, broken: Gql.field({ output: Gql.nonNull(Gql.Int), errors: Gql.mask, resolve: () => broken }) }), { implements: [Both] })
  const B: Gql.ObjectType<Level, never, "Both"> = Gql.object("B", Level, () => ({ both, leaf }), { implements: [Both] })
  const root = Gql.field({ output: Gql.list(Both), resolve: () => Effect.succeed([Gql.as(A, { depth: 1 }), Gql.as(B, { depth: 1 })]) })
  return Gql.compile(Gql.schema({ query: { both: root }, types: [A, B] }), { concurrency, limits: { bytes: 10_000_000, tokens: 1_000_000, selections: 1_000_000, work: Number.MAX_SAFE_INTEGER } })
}

/** The result, or undefined when the request still runs after many turns. */
const resultOf = Effect.fn(function*(request: Effect.Effect<Gql.ExecutionResult>) {
  const fiber = yield* Effect.forkChild(request)
  for (let turn = 0; turn < 20_000 && fiber.pollUnsafe() === undefined; turn++) yield* Effect.yieldNow
  const exit = fiber.pollUnsafe()
  yield* Fiber.interrupt(fiber)
  return exit !== undefined && Exit.isSuccess(exit) ? exit.value : undefined
})

const turns = (count: number) => Effect.repeat(Effect.yieldNow, { times: count })
const count = (result: Gql.ExecutionResult | undefined, pattern: RegExp) => JSON.stringify(result?.data)?.match(pattern)?.length

// A request with this document takes a while, and longer on a busy machine.
describe("objects that wait for room", { timeout: 30_000 }, () => {
  it.effect.each([1, 2, 16, 10_000])("all finish when they wait at every depth, with a concurrency of %i", (concurrency) =>
    Effect.gen(function*() {
      let now = 0
      let most = 0
      const schema = yield* declare(concurrency, {
        both: (depth) => depth !== levels ? turns(3) : Effect.gen(function*() {
          now++
          most = Math.max(most, now)
          yield* turns(3)
          now--
        })
      })
      const result = yield* resultOf(Gql.execute(schema, { document }))
      expect(result?.errors).toBeUndefined()
      expect(count(result, /"broken":1/g)).toBe(1 + 2 + 4 + 8)
      // There are 16 of these objects, and each takes more than half of the room.
      expect(most).toBe(1)
    }))

  it.effect.each([
    ["fails", Effect.fail(new Error("failed"))],
    ["dies", Effect.die(new Error("died"))]
  ] as const)("get the room of one whose resolver %s", ([, broken]) =>
    Effect.gen(function*() {
      const schema = yield* declare(16, { both: (depth) => depth === 3 ? Effect.andThen(turns(3), broken) : turns(3) })
      const result = yield* resultOf(Gql.execute(schema, { document }))
      expect(result?.errors).toHaveLength(8)
      expect(count(result, /"broken":1/g)).toBe(1 + 2 + 4)
    }))

  it.effect("get the room of one that is cancelled because a field beside it may not be null", () =>
    Effect.gen(function*() {
      const stuck: Array<number> = []
      let after = 0
      const schema = yield* declare(16, { broken: Effect.suspend(() => Effect.andThen(turns(after), Effect.fail(new Error("failed")))), both: () => turns(2) })
      const operation = yield* Gql.prepare(schema, { document })
      for (; after < 15; after += 3) {
        const result = yield* resultOf(Gql.execute(schema, { operation }))
        // Each object of type A is null, and those of type B go on to the last level.
        if (JSON.stringify(result?.data).match(/null/g)?.length !== levels) stuck.push(after)
      }
      expect(stuck).toEqual([])
    }))

  it.effect("stop at a deadline, and do not hold up the next request", () =>
    Effect.gen(function*() {
      let isSlow = true
      const schema = yield* declare(16, { both: (depth) => Effect.suspend(() => isSlow && depth === 3 ? Effect.never : Effect.void) })
      const request = yield* Effect.forkChild(Effect.exit(Effect.timeout(Gql.execute(schema, { document }), "1 second")))
      yield* turns(500)
      expect(request.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 second")
      expect(Exit.isFailure(yield* Fiber.join(request))).toBe(true)
      isSlow = false
      expect((yield* resultOf(Gql.execute(schema, { document })))?.errors).toBeUndefined()
    }))
})
