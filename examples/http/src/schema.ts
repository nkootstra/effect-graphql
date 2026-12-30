import * as Gql from "@nkootstra/effect-graphql"
import { Context, Effect, Schema } from "effect"
import { User, Users } from "./users.ts"

/** Who sent the request. Each request has its own. */
export class Viewer extends Context.Service<Viewer, { readonly id: string | undefined }>()("example/Viewer") {}

class NotTheOwner extends Schema.TaggedError<NotTheOwner>()("NotTheOwner", {}) {}

const UserType = Gql.object("User", User, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  name: Gql.property("name", Gql.nonNull(Gql.String)),
  email: Gql.field({
    output: Gql.String,
    resolve: (user) =>
      Effect.flatMap(Viewer, (viewer) => viewer.id === user.id ? Effect.succeed(user.email) : Effect.fail(new NotTheOwner())),
    errors: () => ({ message: "Users can only see their own email address" })
  })
})

export const schema = Gql.schema({
  query: {
    users: Gql.field({
      output: Gql.nonNull(Gql.list(Gql.nonNull(UserType))),
      resolve: () => Users.use((users) => users.all)
    }),
    user: Gql.field({
      args: { id: Gql.nonNull(Gql.ID) },
      output: UserType,
      resolve: (_, { id }) => Users.use((users) => users.find(id))
    }),
    viewer: Gql.field({
      output: UserType,
      resolve: () =>
        Effect.gen(function*() {
          const { id } = yield* Viewer
          return id === undefined ? null : yield* Users.use((users) => users.find(id))
        })
    })
  }
})
