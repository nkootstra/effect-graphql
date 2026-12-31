import * as Gql from "@nkootstra/effect-graphql"
import { Cache, Context, Effect, Exit, Layer, Request, RequestResolver, Schema, Stream } from "effect"
import { User, Users } from "./users.ts"

/** Who sent the request. Each request has its own. */
export class Viewer extends Context.Service<Viewer, { readonly id: string | undefined }>()("example/Viewer") {}

class GetUser extends Request.TaggedClass("GetUser")<{ readonly id: string }, User | null> {}

/** Reads the users that the fields of one request need, together. Each request has its own, because it remembers them. */
export class UserLoader extends Context.Service<UserLoader, Cache.Cache<GetUser, User | null>>()("example/UserLoader") {
  static readonly layer = Layer.effect(UserLoader, Effect.gen(function*() {
    const users = yield* Users
    return yield* Gql.loader(RequestResolver.make<GetUser>((entries) =>
      Effect.gen(function*() {
        const found = yield* users.findMany(entries.map(({ request }) => request.id))
        const byId = new Map(found.map((user) => [user.id, user]))
        for (const entry of entries) entry.completeUnsafe(Exit.succeed(byId.get(entry.request.id) ?? null))
      })
    ))
  }))
}

const findUser = (id: string) => UserLoader.use((loader) => Cache.get(loader, new GetUser({ id })))

/** Without a limit, one stored name could make every later response too large. */
const longestName = 100
class NameTooLong extends Schema.TaggedError<NameTooLong>()("NameTooLong", {}) {}

class NotTheOwner extends Schema.TaggedError<NotTheOwner>()("NotTheOwner", {}) {}

/** Fails for everyone but the user with this id. */
const onlyFor = (id: string) => Viewer.use((viewer) => viewer.id === id ? Effect.void : Effect.fail(new NotTheOwner()))

const UserType: Gql.ObjectType<User, Viewer | UserLoader> = Gql.object("User", User, () => ({
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  name: Gql.property("name", Gql.nonNull(Gql.String)),
  email: Gql.field({
    output: Gql.String,
    resolve: ({ email, id }) => Effect.as(onlyFor(id), email),
    errors: () => ({ message: "Users can only see their own email address" })
  }),
  buddy: Gql.field({ output: UserType, resolve: ({ buddyId }) => findUser(buddyId) })
}))

export const schema = Gql.schema({
  query: {
    users: Gql.field({
      output: Gql.nonNull(Gql.list(Gql.nonNull(UserType))),
      resolve: () => Users.use((users) => users.all)
    }),
    user: Gql.field({
      args: { id: Gql.nonNull(Gql.ID) },
      output: UserType,
      resolve: (_, { id }) => findUser(id)
    }),
    viewer: Gql.field({
      output: UserType,
      resolve: () =>
        Effect.gen(function*() {
          const { id } = yield* Viewer
          return id === undefined ? null : yield* findUser(id)
        })
    })
  },
  mutation: {
    renameUser: Gql.field({
      args: { id: Gql.nonNull(Gql.ID), name: Gql.nonNull(Gql.String) },
      output: UserType,
      resolve: (_, { id, name }) =>
        Effect.gen(function*() {
          yield* onlyFor(id)
          if ([...name].length > longestName) return yield* new NameTooLong()
          yield* Users.use((users) => users.rename(id, name))
          // An earlier field of this request can have read the user already.
          yield* Cache.invalidate(yield* UserLoader, new GetUser({ id }))
          return yield* findUser(id)
        }),
      errors: (error) => ({
        message: error instanceof NameTooLong ? `A name has at most ${longestName} characters` : "Users can only rename themselves"
      })
    })
  },
  subscription: {
    userRenamed: Gql.subscription({
      args: { id: Gql.ID },
      output: UserType,
      subscribe: ({ id }) =>
        Effect.map(Users.use((users) => users.renamed), Stream.filter((user) => id === undefined || id === null || user.id === id)),
      resolve: Effect.succeed
    })
  }
})
