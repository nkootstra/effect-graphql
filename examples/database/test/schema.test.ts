import * as Gql from "@nkootstra/effect-graphql"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Ref } from "effect"
import { SqlClient } from "effect/sql"
import { Accounts } from "../src/accounts.ts"
import { Database } from "../src/database.ts"
import { schema, UserLoader } from "../src/schema.ts"

/** Runs a document with a loader of its own, as the HTTP route does. */
const run = (document: string) =>
  Effect.gen(function*() {
    const compiled = yield* Gql.compile(schema)
    return yield* Gql.execute(compiled, { document }).pipe(Effect.provide(UserLoader.layer, { local: true }))
  })

/** The real application with a new database for each test. */
const Application = Accounts.layer.pipe(Layer.provideMerge(Database))

const credits = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  return yield* sql`SELECT name, credits FROM users ORDER BY id`
})

describe("the authors of posts", () => {
  it.effect("are read from the database in one query", () =>
    Effect.gen(function*() {
      const accounts = yield* Accounts
      const reads = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
      const counted = Accounts.of({
        ...accounts,
        findMany: (ids) => Effect.andThen(Ref.update(reads, (all) => [...all, ids]), accounts.findMany(ids))
      })

      expect(yield* run("{ posts { title author { name } } }").pipe(Effect.provideService(Accounts, counted))).toEqual({
        data: {
          posts: [
            { title: "Notes", author: { name: "Ada" } },
            { title: "Compilers", author: { name: "Grace" } },
            { title: "More notes", author: { name: "Ada" } }
          ]
        }
      })
      expect(yield* Ref.get(reads)).toEqual([["1", "2"]])
    }).pipe(Effect.provide(Application)))
})

describe("giving credits", () => {
  it.effect("changes both users, and a later field sees the new numbers", () =>
    Effect.gen(function*() {
      const result = yield* run("mutation { first: giveCredits(from: 1, to: 2, credits: 3) { credits } second: giveCredits(from: 1, to: 2, credits: 1) { credits } }")

      expect(result).toEqual({ data: { first: { credits: 7 }, second: { credits: 6 } } })
      expect(yield* credits).toEqual([{ name: "Ada", credits: 6 }, { name: "Grace", credits: 4 }])
    }).pipe(Effect.provide(Application)))

  it.effect("can take all that a user has", () =>
    Effect.gen(function*() {
      expect(yield* run("mutation { giveCredits(from: 1, to: 2, credits: 10) { credits } }")).toEqual({ data: { giveCredits: { credits: 0 } } })
      expect(yield* credits).toEqual([{ name: "Ada", credits: 0 }, { name: "Grace", credits: 10 }])
    }).pipe(Effect.provide(Application)))

  it.effect("undoes the first write when the second one fails", () =>
    Effect.gen(function*() {
      const result = yield* run("mutation { giveCredits(from: 1, to: 9, credits: 3) { credits } }")

      expect(result).toMatchObject({
        data: { giveCredits: null },
        errors: [{ message: "There is no user 9", extensions: { code: "USER_NOT_FOUND" } }]
      })
      expect(yield* credits).toEqual([{ name: "Ada", credits: 10 }, { name: "Grace", credits: 0 }])
    }).pipe(Effect.provide(Application)))

  it.effect.each([
    { from: 1, credits: 11, code: "NOT_ENOUGH_CREDITS" },
    { from: 1, credits: 0, code: "NOT_POSITIVE" },
    { from: 9, credits: 1, code: "USER_NOT_FOUND" }
  ])("is refused with $code and changes nothing", ({ code, credits: wanted, from }) =>
    Effect.gen(function*() {
      const result = yield* run(`mutation { giveCredits(from: ${from}, to: 2, credits: ${wanted}) { credits } }`)

      expect(result.errors?.map(({ extensions }) => extensions)).toEqual([{ code }])
      expect(yield* credits).toEqual([{ name: "Ada", credits: 10 }, { name: "Grace", credits: 0 }])
    }).pipe(Effect.provide(Application)))
})
