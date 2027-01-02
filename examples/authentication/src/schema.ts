/** Authorization: each field that needs it asks who the viewer is. */
import * as Gql from "@nkootstra/effect-graphql"
import { Effect, Schema } from "effect"
import { User, Users } from "./users.ts"
import { Viewer } from "./viewer.ts"

export class NotAllowed extends Schema.TaggedError<NotAllowed>()("NotAllowed", {}) {}

/** Fails for everyone but this user and the administrators. */
const onlyFor = (id: string) =>
  Viewer.use((viewer) => viewer.id === id || viewer.role === "admin" ? Effect.void : Effect.fail(new NotAllowed()))

const UserType = Gql.object("User", User, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  name: Gql.property("name", Gql.nonNull(Gql.String)),
  // Nullable, so that one address that the viewer may not see does not remove the whole user.
  email: Gql.field({
    output: Gql.String,
    resolve: ({ email, id }) => Effect.as(onlyFor(id), email),
    errors: () => ({ message: "You cannot see this email address", code: "NOT_ALLOWED" })
  })
})

export const schema = Gql.schema({
  query: {
    viewer: Gql.field({ output: Gql.nonNull(UserType), resolve: () => Viewer }),
    users: Gql.field({
      output: Gql.nonNull(Gql.list(Gql.nonNull(UserType))),
      resolve: () => Users.use((users) => users.all)
    })
  },
  mutation: {
    renameUser: Gql.field({
      args: { id: Gql.nonNull(Gql.ID), name: Gql.nonNull(Gql.String) },
      output: UserType,
      resolve: (_, { id, name }) =>
        Effect.gen(function*() {
          // Before the write, so that a user who is refused changes nothing.
          yield* onlyFor(id)
          const users = yield* Users
          yield* users.rename(id, name)
          return yield* users.find(id)
        }),
      errors: () => ({ message: "You cannot rename this user", code: "NOT_ALLOWED" })
    })
  }
})
