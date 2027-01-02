import * as Gql from "@nkootstra/effect-graphql"
import { Cache, Context, Effect, Exit, Layer, Match, Request, RequestResolver, Schema } from "effect"
import { Accounts, Post, User } from "./accounts.ts"

class GetUser extends Request.TaggedClass("GetUser")<{ readonly id: string }, User | null> {}

/** Reads the users that the fields of one operation need, in one query. Each operation has its own, because it remembers them. */
export class UserLoader extends Context.Service<UserLoader, Cache.Cache<GetUser, User | null>>()("example/UserLoader") {
  static readonly layer = Layer.effect(UserLoader, Effect.gen(function*() {
    const accounts = yield* Accounts
    return yield* Gql.loader(RequestResolver.make<GetUser>((entries) =>
      Effect.gen(function*() {
        const found = yield* accounts.findMany(entries.map(({ request }) => request.id))
        const byId = new Map(found.map((user) => [user.id, user]))
        for (const entry of entries) entry.completeUnsafe(Exit.succeed(byId.get(entry.request.id) ?? null))
      })
    ))
  }))
}

const findUser = (id: string) => UserLoader.use((loader) => Cache.get(loader, new GetUser({ id })))

class NotPositive extends Schema.TaggedError<NotPositive>()("NotPositive", {}) {}

const UserType = Gql.object("User", User, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  name: Gql.property("name", Gql.nonNull(Gql.String)),
  credits: Gql.property("credits", Gql.nonNull(Gql.Int))
})

const PostType = Gql.object("Post", Post, {
  title: Gql.property("title", Gql.nonNull(Gql.String)),
  author: Gql.field({ output: UserType, resolve: ({ authorId }) => findUser(authorId) })
})

export const schema = Gql.schema({
  query: {
    posts: Gql.field({
      output: Gql.nonNull(Gql.list(Gql.nonNull(PostType))),
      resolve: () => Accounts.use((accounts) => accounts.posts)
    }),
    user: Gql.field({ args: { id: Gql.nonNull(Gql.ID) }, output: UserType, resolve: (_, { id }) => findUser(id) })
  },
  mutation: {
    giveCredits: Gql.field({
      description: "Moves credits from one user to another, and returns the user who gave them.",
      args: { from: Gql.nonNull(Gql.ID), to: Gql.nonNull(Gql.ID), credits: Gql.nonNull(Gql.Int) },
      output: UserType,
      resolve: (_, { credits, from, to }) =>
        Effect.gen(function*() {
          if (credits <= 0) return yield* new NotPositive()
          yield* Accounts.use((accounts) => accounts.give(from, to, credits))
          // A field before this one can have read the users already.
          const loader = yield* UserLoader
          yield* Cache.invalidate(loader, new GetUser({ id: from }))
          yield* Cache.invalidate(loader, new GetUser({ id: to }))
          return yield* findUser(from)
        }),
      errors: (error) => Match.valueTags(error, {
        NotPositive: () => ({ message: "Give at least one credit", code: "NOT_POSITIVE" }),
        NotEnoughCredits: () => ({ message: "This user does not have that many credits", code: "NOT_ENOUGH_CREDITS" }),
        UserNotFound: ({ id }) => ({ message: `There is no user ${id}`, code: "USER_NOT_FOUND" })
      })
    })
  }
})
