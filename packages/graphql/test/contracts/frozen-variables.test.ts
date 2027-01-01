import { describe, expect, it } from "@effect/vitest"
import { Effect, Logger, Schema, SchemaGetter } from "effect"
import * as Gql from "../../src/index.ts"

/** What it decodes is a text, also when the client sends an object. */
const Size = Gql.scalar("Size", {
  codec: Schema.Json.pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform((json) => `${JSON.stringify(json).length}`), encode: SchemaGetter.transform((text) => text) }))
})

class Box extends Schema.Class<Box>("Box")({ items: Schema.Array(Schema.Int) }) {}

const first = (given: object) => Object.values(given)[0] as unknown

/** What the field `changes` does to its argument, as code without types can. Its sibling `reads` runs after it. */
const declare = (change: (value: unknown) => unknown) => {
  const args = {
    ids: Gql.list(Gql.Int),
    filter: Gql.input("Filter", { ids: Gql.list(Gql.Int) }),
    any: Gql.scalar("Any", { codec: Schema.Json }),
    box: Gql.scalar("Box", { codec: Box }),
    size: Size,
    id: Gql.ID
  }
  return Gql.compile(Gql.schema({
    query: {
      changes: Gql.field({ args, output: Gql.String, resolve: (_, given) => Effect.sync(() => JSON.stringify(change(first(given)))) }),
      reads: Gql.field({ args, output: Gql.String, resolve: (_, given) => Effect.sync(() => JSON.stringify(first(given))) })
    }
  }))
}
const append = (value: unknown) => {
  (value as Array<number>).push(4)
  return value
}
const quiet = Effect.provide(Logger.layer([]))
const refused = { message: "Internal error", path: ["changes"] }

describe("a variable that several fields use", () => {
  it.effect.each<readonly [name: string, argument: string, type: string, value: unknown, change: (value: never) => unknown]>([
    ["a list", "ids", "[Int]", [1, 2, 3], append],
    ["a list in an input object", "filter", "Filter", { ids: [1, 2, 3] }, ({ ids }: { readonly ids: unknown }) => append(ids)],
    ["an input object", "filter", "Filter", { ids: [1, 2, 3] }, (filter: object) => Object.assign(filter, { ids: [] })],
    ["the value of a scalar", "any", "Any", { deep: [1, 2, 3] }, ({ deep }: { readonly deep: unknown }) => append(deep)]
  ])("cannot be changed by one of them: %s", ([, argument, type, value, change]) =>
    Effect.gen(function*() {
      const compiled = yield* declare(change as (value: unknown) => unknown)
      const variables = { value }
      const given = JSON.stringify(value)
      const result = yield* Gql.execute(compiled, { document: `query ($value: ${type}) { changes(${argument}: $value) reads(${argument}: $value) }`, variables })

      expect(result.data).toEqual({ changes: null, reads: given })
      expect(result.errors).toMatchObject([refused])
      // The value of the application itself is another one.
      expect(Object.isFrozen(value)).toBe(false)
      expect(JSON.stringify(variables.value)).toBe(given)
    }).pipe(quiet))

  it.effect("cannot be changed when the variables before it are only texts and numbers", () =>
    Effect.gen(function*() {
      const compiled = yield* declare(append)
      const result = yield* Gql.execute(compiled, {
        document: "query ($id: ID, $ids: [Int]) { changes(ids: $ids) reads(ids: $ids) id: reads(id: $id) }",
        variables: { id: "a", ids: [1, 2, 3] }
      })
      expect(result).toMatchObject({ data: { changes: null, reads: "[1,2,3]", id: '"a"' }, errors: [refused] })
    }).pipe(quiet))

  it.effect("cannot be changed inside the value of a scalar, when its own type decodes it to a text", () =>
    Effect.gen(function*() {
      const compiled = yield* declare((value) => append((value as { readonly part: { readonly deep: unknown } }).part.deep))
      const result = yield* Gql.execute(compiled, {
        document: "query ($value: Size) { changes(any: { part: $value }) reads(any: { part: $value }) size: reads(size: $value) }",
        variables: { value: { deep: [1, 2, 3] } }
      })
      expect(result).toMatchObject({ data: { changes: null, reads: '{"part":{"deep":[1,2,3]}}', size: '"16"' }, errors: [refused] })
    }).pipe(quiet))

  it.effect("has the same value in each run of a prepared operation, also when that is its default", () =>
    Effect.gen(function*() {
      const compiled = yield* declare(append)
      const operation = yield* Gql.prepare(compiled, { document: "query ($value: [Int] = [1, 2, 3]) { changes(ids: $value) reads(ids: $value) }" })
      for (const _ of [1, 2]) {
        expect((yield* Gql.execute(compiled, { operation })).data).toEqual({ changes: null, reads: "[1,2,3]" })
      }
    }).pipe(quiet))

  it.effect("can be copied and then changed", () =>
    Effect.gen(function*() {
      const compiled = yield* declare((value) => append([...value as ReadonlyArray<number>]))
      const result = yield* Gql.execute(compiled, { document: "query ($value: [Int]) { changes(ids: $value) reads(ids: $value) }", variables: { value: [1, 2, 3] } })
      expect(result).toEqual({ data: { changes: "[1,2,3,4]", reads: "[1,2,3]" } })
    }))

  it.effect("is not frozen where a codec made an instance of a class", () =>
    Effect.gen(function*() {
      const frozen: Array<boolean> = []
      const compiled = yield* declare((value) => {
        frozen.push(Object.isFrozen(value))
        return value instanceof Box
      })
      const result = yield* Gql.execute(compiled, { document: "query ($value: Box) { changes(box: $value) }", variables: { value: { items: [1] } } })
      expect(result).toEqual({ data: { changes: "true" } })
      expect(frozen).toEqual([false])
    }))
})
