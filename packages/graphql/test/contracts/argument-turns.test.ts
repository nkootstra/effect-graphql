import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Schema } from "effect"
import * as Gql from "../../src/index.ts"

const Filter: Gql.InputObjectType<{ readonly subs?: ReadonlyArray<unknown> | null; readonly sizes: ReadonlyArray<number | null> | null }> = Gql.input("Filter", () => ({
  subs: Gql.list(Filter),
  sizes: Gql.withDefault(Gql.list(Gql.Int), [1, 2, 3, 4, 5, 6, 7, 8])
}))

/** A list of 1,000 objects. `calls` counts the resolvers of their fields, which run after the arguments are read. */
const declare = Effect.gen(function*() {
  let calls = 0
  const resolve = () => Effect.sync(() => ++calls)
  const Item = Gql.object("Item", Schema.Struct({}), {
    plain: Gql.field({ output: Gql.Int, resolve }),
    match: Gql.field({ args: { sizes: Gql.list(Gql.Float), filter: Filter }, output: Gql.Int, resolve })
  })
  const compiled = yield* Gql.compile(Gql.schema({
    query: {
      items: Gql.field({ output: Gql.list(Item), resolve: () => Effect.succeed(Array.from({ length: 1_000 }, () => ({}))) })
    }
  }))
  return { calls: () => calls, execute: (document: string) => Gql.execute(compiled, { document }) }
})

/** Runs a request, and counts how often another fiber runs meanwhile and the most fields that were read between two of its turns. */
const observe = Effect.fnUntraced(function*(field: string) {
  const { calls, execute } = yield* declare
  const request = yield* Effect.forkChild(execute(`{ items { ${field} } }`))
  let [turns, before, most] = [0, 0, 0]
  while (request.pollUnsafe() === undefined) {
    turns++
    yield* Effect.yieldNow
    most = Math.max(most, calls() - before)
    before = calls()
  }
  const { errors } = yield* Fiber.join(request)
  return { calls: calls(), errors, most, turns }
})

const numbers = Array.from({ length: 7 }, (_, index) => `a${index}: match(sizes: [0.${"1".repeat(17_000)}])`).join(" ")

describe("the turns of a request", () => {
  it.effect.each<readonly [name: string, field: string, calls: number, most: number]>([
    // A field with such a number has 19 values, of which 10 are free.
    ["numbers of 17,000 digits", numbers, 7_000, 150],
    ["input objects with defaults", `match(filter: { subs: [${"{} ".repeat(90)}] })`, 1_000, 10],
    ["a long list", `match(sizes: [${"1 ".repeat(990)}])`, 1_000, 10],
    // A turn has at most a few of the long lists, each with the 90 fields beside it.
    ["a long list beside fields without values", `${Array.from({ length: 90 }, (_, index) => `f${index}: match`).join(" ")} big: match(sizes: [${"1 ".repeat(990)}])`, 91_000, 400]
  ])("come after at most about 1,000 values of arguments: %s", ([, field, calls, most]) =>
    Effect.gen(function*() {
      const observed = yield* observe(field)
      expect(observed).toMatchObject({ calls, errors: undefined })
      expect(observed.most).toBeLessThanOrEqual(most)
    }), 30_000)

  it.effect("are as many with a few small arguments as without", () =>
    Effect.gen(function*() {
      const { turns } = yield* observe("plain")
      // The list is a value too, so this is 10.
      expect((yield* observe(`match(sizes: [${"1 ".repeat(9)}])`)).turns).toBe(turns)
      expect((yield* observe(`match(sizes: [${"1 ".repeat(100)}])`)).turns).toBeGreaterThan(turns)
    }))
})
