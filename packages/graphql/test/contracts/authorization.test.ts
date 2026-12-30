import { describe, expect, it } from "@effect/vitest"
import { Cache, Context, Effect, Exit, Request, RequestResolver, Schema } from "effect"
import * as Gql from "../../src/index.ts"

/** Who asks. Each operation gets its own. */
class Viewer extends Context.Service<Viewer, { readonly id: string; readonly tenant: string }>()("test/Viewer") {}
class NotAllowed extends Schema.TaggedError<NotAllowed>()("NotAllowed", { detail: Schema.String }) {}

const User = Schema.Struct({ id: Schema.String, name: Schema.String })
type User = typeof User.Type

const errors = () => ({ message: "You cannot see this" })
const allow = (id: string) =>
  Viewer.use((viewer) => viewer.id === id ? Effect.void : Effect.fail(new NotAllowed({ detail: `${viewer.id} of ${viewer.tenant} is not ${id}` })))
const as = (id: string, tenant = "acme") => Effect.provideService(Viewer, { id, tenant })

const makeApi = () => {
  const reads: Array<string> = []
  const writes: Array<string> = []
  const salaryOf = (id: string) => Effect.sync(() => reads.push(id))
  const salary = { resolve: ({ id }: User) => Effect.andThen(allow(id), salaryOf(id)), errors }
  const UserType = Gql.object("User", User, {
    name: Gql.property("name", Gql.nonNull(Gql.String)),
    salary: Gql.field({ output: Gql.Int, ...salary }),
    strictSalary: Gql.field({ output: Gql.nonNull(Gql.Int), ...salary })
  })
  const schema = Gql.schema({
    query: {
      users: Gql.field({
        output: Gql.list(UserType),
        resolve: () => Effect.succeed([{ id: "1", name: "Ada" }, { id: "2", name: "Grace" }])
      })
    },
    mutation: {
      rename: Gql.field({
        args: { id: Gql.nonNull(Gql.ID) },
        output: Gql.Boolean,
        resolve: (_, { id }) => Effect.andThen(allow(id), Effect.sync(() => writes.push(id) > 0)),
        errors
      })
    }
  })
  return { reads, schema, writes }
}

describe("a field that asks who the viewer is", () => {
  it.effect("denies one object with an approved message, and reads nothing for it", () =>
    Effect.gen(function*() {
      const { reads, schema } = makeApi()
      const compiled = yield* Gql.compile(schema)
      expect(yield* Gql.execute(compiled, { document: "{ users { name salary } }" }).pipe(as("1"))).toEqual({
        data: { users: [{ name: "Ada", salary: 1 }, { name: "Grace", salary: null }] },
        errors: [{ message: "You cannot see this", path: ["users", 1, "salary"], locations: [{ line: 1, column: 16 }] }]
      })
      expect(reads).toEqual(["1"])
    }))

  it.effect("removes the object when the field cannot be null", () =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(makeApi().schema)
      expect(yield* Gql.execute(compiled, { document: "{ users { name strictSalary } }" }).pipe(as("1"))).toEqual({
        data: { users: [{ name: "Ada", strictSalary: 1 }, null] },
        errors: [{ message: "You cannot see this", path: ["users", 1, "strictSalary"], locations: [{ line: 1, column: 16 }] }]
      })
    }))

  it.effect("writes nothing when it denies a mutation, and the next root field runs", () =>
    Effect.gen(function*() {
      const { schema, writes } = makeApi()
      const compiled = yield* Gql.compile(schema)
      expect(yield* Gql.execute(compiled, { document: `mutation { a: rename(id: "2") b: rename(id: "1") }` }).pipe(as("1"))).toEqual({
        data: { a: null, b: true },
        errors: [{ message: "You cannot see this", path: ["a"], locations: [{ line: 1, column: 12 }] }]
      })
      expect(writes).toEqual(["1"])
    }))
})

describe("a loader behind a field that asks who the viewer is", () => {
  class GetSecret extends Request.TaggedClass("GetSecret")<{ readonly id: string }, string> {}
  class Secrets extends Context.Service<Secrets, Cache.Cache<GetSecret, string>>()("test/Secrets") {}
  const secretOf = (id: string) => Secrets.use((secrets) => Cache.get(secrets, new GetSecret({ id })))

  it.effect("denies a key that the loader already has, and leaves a denied key out of the batch", () =>
    Effect.gen(function*() {
      const reads: Array<ReadonlyArray<string>> = []
      const resolver = RequestResolver.make<GetSecret>((entries) =>
        Effect.sync(() => {
          reads.push(entries.map(({ request }) => request.id))
          for (const { completeUnsafe, request } of entries) completeUnsafe(Exit.succeed(`secret of ${request.id}`))
        }))
      const args = { id: Gql.nonNull(Gql.ID) }
      const compiled = yield* Gql.compile(Gql.schema({
        query: {
          // Reads as the application itself, for the length only.
          size: Gql.field({ args, output: Gql.Int, resolve: (_, { id }) => Effect.map(secretOf(id), ({ length }) => length) }),
          secret: Gql.field({ args, output: Gql.String, resolve: (_, { id }) => Effect.andThen(allow(id), secretOf(id)), errors })
        }
      }))
      const run = (document: string) =>
        Gql.execute(compiled, { document }).pipe(Effect.provideServiceEffect(Secrets, Gql.loader(resolver)), as("1"))

      expect((yield* run(`{ size(id: "2") mine: secret(id: "1") theirs: secret(id: "2") }`)).data).toEqual({ size: 11, mine: "secret of 1", theirs: null })
      expect(reads.splice(0)).toEqual([["2", "1"]])
      expect((yield* run(`{ mine: secret(id: "1") theirs: secret(id: "2") }`)).data).toEqual({ mine: "secret of 1", theirs: null })
      expect(reads).toEqual([["1"]])
    }))
})

describe("a request that has everything its answer depends on", () => {
  class GetRow extends Request.TaggedClass("GetRow")<{
    readonly tenant: string
    readonly viewer: string
    readonly columns: string
    readonly id: string
  }, string, NotAllowed> {}
  class Rows extends Context.Service<Rows, Cache.Cache<GetRow, string, NotAllowed>>()("test/Rows") {}

  /** One read for each tenant, viewer and set of columns. The backend decides what this viewer may read there, as one with row-level security does. */
  const makeRows = () => {
    const reads: Array<string> = []
    const resolver = RequestResolver.makeGrouped<GetRow, Pick<GetRow, "tenant" | "viewer" | "columns">>({
      key: ({ request: { columns, tenant, viewer } }) => ({ columns, tenant, viewer }),
      resolver: (entries, { columns, tenant, viewer }) =>
        Effect.sync(() => {
          reads.push(`${tenant}/${viewer}/${columns}: ${entries.map(({ request }) => request.id).join()}`)
          for (const { completeUnsafe, request: { id } } of entries) {
            completeUnsafe(id === "hidden" ? Exit.fail(new NotAllowed({ detail: `${viewer} of ${tenant}` })) : Exit.succeed(`${tenant}/${viewer}/${columns}/${id}`))
          }
        })
    })
    return { reads, resolver }
  }
  /** A client can name another tenant only because the backend checks the viewer for each of them. */
  const row = Gql.field({
    args: { id: Gql.nonNull(Gql.ID), columns: Gql.withDefault(Gql.nonNull(Gql.String), "name"), tenant: Gql.String },
    output: Gql.String,
    resolve: (_, { columns, id, tenant }) =>
      Effect.gen(function*() {
        const viewer = yield* Viewer
        return yield* Cache.get(yield* Rows, new GetRow({ tenant: tenant ?? viewer.tenant, viewer: viewer.id, columns, id }))
      }),
    errors
  })

  it.effect("shares a read and a result only with requests that agree on tenant, viewer and columns", () =>
    Effect.gen(function*() {
      const { reads, resolver } = makeRows()
      const compiled = yield* Gql.compile(Gql.schema({ query: { row } }))
      const result = yield* Gql.execute(compiled, {
        document: `{
          a: row(id: "1") b: row(id: "2") again: row(id: "1")
          email: row(id: "1", columns: "name,email")
          other: row(id: "1", tenant: "zeta")
          hidden: row(id: "hidden")
        }`
      }).pipe(Effect.provideServiceEffect(Rows, Gql.loader(resolver)), as("ada"))
      expect(result).toEqual({
        data: {
          a: "acme/ada/name/1",
          b: "acme/ada/name/2",
          again: "acme/ada/name/1",
          email: "acme/ada/name,email/1",
          other: "zeta/ada/name/1",
          hidden: null
        },
        errors: [{ message: "You cannot see this", path: ["hidden"], locations: [{ line: 5, column: 11 }] }]
      })
      expect(reads).toEqual(["acme/ada/name: 1,2,hidden", "acme/ada/name,email: 1", "zeta/ada/name: 1"])
    }))

  it.effect.each<readonly [string, (resolver: ReturnType<typeof makeRows>["resolver"]) => Effect.Effect<Effect.Effect<typeof Rows.Service>>]>([
    ["a loader that they share by mistake", (resolver) => Effect.map(Gql.loader(resolver), Effect.succeed)],
    ["loaders with one resolver that remembers results", (resolver) => Effect.map(RequestResolver.withCache(resolver, { capacity: 10 }), (shared) => Effect.suspend(() => Gql.loader(shared)))]
  ])("keeps viewers and tenants apart also in %s", ([, makeLoader]) =>
    Effect.gen(function*() {
      const { reads, resolver } = makeRows()
      const compiled = yield* Gql.compile(Gql.schema({ query: { row } }))
      const run = Gql.execute(compiled, { document: `{ row(id: "1") }` }).pipe(Effect.provideServiceEffect(Rows, yield* makeLoader(resolver)))
      expect(yield* Effect.all([run.pipe(as("ada")), run.pipe(as("grace")), run.pipe(as("ada", "zeta"))], { concurrency: "unbounded" })).toEqual([
        { data: { row: "acme/ada/name/1" } },
        { data: { row: "acme/grace/name/1" } },
        { data: { row: "zeta/ada/name/1" } }
      ])
      expect(reads).toEqual(["acme/ada/name: 1", "acme/grace/name: 1", "zeta/ada/name: 1"])
    }))
})
