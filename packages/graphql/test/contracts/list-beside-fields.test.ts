import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as Gql from "../../src/index.ts"

const Row = Gql.object("Row", Schema.Struct({ id: Schema.String, num: Schema.Int }), {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  num: Gql.property("num", Gql.Int)
})
const rowsOf = (length: number) => Array.from({ length }, (_, index) => ({ id: `${index}`, num: index }))

// An application should not change what it returned, but when it does, a client sees which of the two came first.
describe("a list of objects beside another field", () => {
  it.effect("lets a resolver that waits for the only permit go before its properties", () =>
    Effect.gen(function*() {
      const first = { id: "0", num: 0 }
      const rows = [first, { id: "1", num: 1 }]
      const query = {
        rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.as(Effect.yieldNow, rows) }),
        waits: Gql.field({ output: Gql.String, resolve: () => Effect.sync(() => {
          rows[1] = { id: "too late", num: 7 }
          first.num = 8
          return "done"
        }) })
      }
      const compiled = yield* Gql.compile(Gql.schema({ query }), { concurrency: 1 })
      const { data, errors } = yield* Gql.execute(compiled, { document: "{ rows { id num } waits }" })
      expect(errors).toBeUndefined()
      // The items were read before, and their properties after.
      expect(data).toEqual({ waits: "done", rows: [{ id: "0", num: 8 }, { id: "1", num: 1 }] })
    }))

  it.effect.each([[1, "{ rows { id } changes }"], [2, "{ rows { id } changes }"], [2, "{ changes rows { id } }"], [16, "{ rows { id } changes }"], [16, "{ changes rows { id } }"]] as const)(
    "has all of 201 objects from before a change that comes a turn later, with %i resolvers at a time: %s",
    ([concurrency, document]) =>
      Effect.gen(function*() {
        const rows = rowsOf(201)
        const query = {
          rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed(rows) }),
          changes: Gql.field({ output: Gql.String, resolve: () => Effect.andThen(Effect.yieldNow, Effect.sync(() => {
            for (const row of rows) row.id = "too late"
            return "done"
          })) })
        }
        const compiled = yield* Gql.compile(Gql.schema({ query }), { concurrency })
        const { data, errors } = yield* Gql.execute(compiled, { document })
        expect(errors).toBeUndefined()
        expect(data).toEqual({ changes: "done", rows: rowsOf(201).map(({ id }) => ({ id })) })
      })
  )

  it.effect("reports what is wrong far into it before a field that waits for the only permit fails and ends the request", () =>
    Effect.gen(function*() {
      const rows = rowsOf(201).map((row, index) => index === 120 || index === 180 ? { ...row, id: null as never } : row)
      const query = {
        rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed(rows) }),
        fails: Gql.field({ output: Gql.nonNull(Gql.String), resolve: () => Effect.andThen(Effect.yieldNow, Effect.die("no")) })
      }
      const compiled = yield* Gql.compile(Gql.schema({ query }), { concurrency: 1 })
      const { data, errors } = yield* Gql.execute(compiled, { document: "{ rows { id } fails }" })
      expect(data).toBeNull()
      // The order of errors from fields that run at the same time is no promise.
      expect(errors?.map(({ path }) => path?.join(".")).toSorted()).toEqual(["fails", "rows.120.id", "rows.180.id"])
    }))
})
