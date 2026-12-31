import { describe, expect, it } from "@effect/vitest"
import { Effect, Logger, Result, Schema, Stream } from "effect"
import * as Gql from "../../src/index.ts"

const secret = "password=hunter2"

class NotAllowed extends Schema.TaggedError<NotAllowed>()("NotAllowed", { id: Schema.String }) {}
const denied = Effect.fail(new NotAllowed({ id: secret }))
const errors = () => ({ message: "No", code: "NOT_ALLOWED" })
const extensions = { code: "NOT_ALLOWED" }

const never = Gql.field({ output: Gql.nonNull(Gql.Int), resolve: () => denied, errors })
const one = Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) })
const Item = Gql.object("Item", Schema.Struct({ id: Schema.Number }), {
  id: Gql.field({ output: Gql.nonNull(Gql.Int), resolve: ({ id }) => id === 2 ? denied : Effect.succeed(id), errors })
})
const items = Gql.field({ output: Gql.list(Item), resolve: () => Effect.succeed([{ id: 1 }, { id: 2 }]) })

const execute = <R>(schema: Gql.SchemaDefinition<R>, document: string, options?: Gql.CompileOptions) =>
  Effect.flatMap(Gql.compile(schema, options), (compiled) => Gql.execute(compiled, { document }))

describe("the code of an error", () => {
  it.effect.each<readonly [string, string, Gql.ExecutionResult]>([
    ["a field that can be null", "{ a: maybe }", {
      errors: [{ message: "No", path: ["a"], locations: [{ line: 1, column: 3 }], extensions }],
      data: { a: null }
    }],
    ["an item of a list", "{ items { id } }", {
      errors: [{ message: "No", path: ["items", 1, "id"], locations: [{ line: 1, column: 11 }], extensions }],
      data: { items: [{ id: 1 }, null] }
    }],
    ["a field that makes all data null", "{ one never }", {
      errors: [{ message: "No", path: ["never"], locations: [{ line: 1, column: 7 }], extensions }],
      data: null
    }],
    ["a mutation, whose next field runs", "mutation { maybe one }", {
      errors: [{ message: "No", path: ["maybe"], locations: [{ line: 1, column: 12 }], extensions }],
      data: { maybe: null, one: 1 }
    }]
  ])("reaches the client from %s", ([, document, expected]) =>
    Effect.gen(function*() {
      const maybe = Gql.field({ output: Gql.Int, resolve: () => denied, errors })
      expect(yield* execute(Gql.schema({ query: { maybe, never, one, items }, mutation: { maybe, one } }), document)).toEqual(expected)
    }))

  it.effect("reaches the client from an event of a subscription, and from its source", () =>
    Effect.gen(function*() {
      const locations = [{ line: 1, column: 16 }]
      const absent = Gql.subscription({ output: Gql.Int, subscribe: () => denied, resolve: () => Effect.succeed(1), errors })
      const compiled = yield* Gql.compile(Gql.schema({
        query: { one },
        subscription: {
          event: Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.make(1, 2)), resolve: (event) => event === 1 ? denied : Effect.succeed(event), errors }),
          ends: Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.fromEffect(denied)), resolve: () => Effect.succeed(1), errors }),
          absent
        }
      }))
      const start = (field: string) => Gql.subscribe(compiled, { document: `subscription { ${field} }` })
      const run = (field: string) => Effect.flatMap(start(field), (started) => Result.isSuccess(started) ? Stream.runCollect(started.success) : Effect.die(started.failure))

      expect(yield* run("event")).toEqual([
        { errors: [{ message: "No", path: ["event"], locations, extensions }], data: { event: null } },
        { data: { event: 2 } }
      ])
      // Not compared with another `SubscriptionError`, which would lose the same keys.
      expect(yield* Effect.flip(run("ends"))).toMatchObject({ _tag: "SubscriptionError", errors: [{ message: "No", locations, extensions }] })
      expect(yield* start("absent")).toEqual(Result.fail({ errors: [{ message: "No", locations, extensions }] }))
    }).pipe(Effect.scoped))

  it.effect.each<readonly [string, Gql.Field<unknown>]>([
    ["a defect", Gql.field({ output: Gql.Int, resolve: () => Effect.die(Object.assign(new Error(secret), { code: secret })), errors })],
    ["a defect next to a declared error", Gql.field({ output: Gql.Int, resolve: () => Effect.ensuring(denied, Effect.die(secret)), errors })],
    ["a masked error", Gql.field({ output: Gql.Int, resolve: () => denied, errors: Gql.mask })],
    ["a policy that throws", Gql.field({ output: Gql.Int, resolve: () => denied, errors: () => { throw Object.assign(new Error(secret), { code: secret }) } })]
  ])("is not there for %s", ([, field]) =>
    Effect.gen(function*() {
      expect(yield* execute(Gql.schema({ query: { field } }), "{ field }")).toEqual({
        errors: [{ message: "Internal error", path: ["field"], locations: [{ line: 1, column: 3 }] }],
        data: { field: null }
      })
    }).pipe(Effect.provide(Logger.layer([]))))

  it.effect.each([20, null, { secret }])("is left out when it is %o, and the message stays", (code) =>
    Effect.gen(function*() {
      const field = Gql.field({ output: Gql.Int, resolve: () => denied, errors: () => ({ message: "No", code: code as unknown as string }) })
      const { errors: given } = yield* execute(Gql.schema({ query: { field } }), "{ field }")
      expect(given).toEqual([{ message: "No", path: ["field"], locations: [{ line: 1, column: 3 }] }])
    }))

  it.effect("is all that a policy can add to the message", () =>
    Effect.gen(function*() {
      const field = Gql.field({
        output: Gql.Int,
        resolve: () => denied,
        errors: ({ id }) => ({ message: "No", code: "NOT_ALLOWED", id, path: [id], locations: [], extensions: { id } }) as unknown as Gql.PublicError
      })
      const { errors: given } = yield* execute(Gql.schema({ query: { field } }), "{ field }")
      expect(given).toEqual([{ message: "No", path: ["field"], locations: [{ line: 1, column: 3 }], extensions }])
    }))

  it.effect("counts as work like the message does", () =>
    Effect.gen(function*() {
      const schema = Gql.schema({ query: { field: Gql.field({ output: Gql.Int, resolve: () => denied, errors: () => ({ message: "No", code: "X".repeat(300) }) }) } })
      // The field, and an error with a path of 1, 1 place and 3 times 100 characters.
      expect((yield* execute(schema, "{ field }", { limits: { work: 7 } })).errors).toMatchObject([{ extensions: { code: "X".repeat(300) } }])
      expect((yield* execute(schema, "{ field }", { limits: { work: 6 } })).errors).toEqual([{ message: "The operation was stopped, because it needs more work than the limit of 6" }])
    }))
})
