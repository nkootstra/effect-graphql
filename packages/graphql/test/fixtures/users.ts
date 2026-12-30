import { Context, Effect, Layer, Schema } from "effect"
import * as Gql from "../../src/index.ts"

export const User = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  internalNote: Schema.String
})
export type User = typeof User.Type

export class NameUnavailable extends Schema.TaggedError<NameUnavailable>()("NameUnavailable", { id: Schema.String }) {}

/** The backend of the fixture schema. It keeps names apart, so that reading one can fail. */
export class Users extends Context.Service<Users, {
  readonly all: Effect.Effect<ReadonlyArray<User>>
  readonly nameOf: (user: User) => Effect.Effect<string, NameUnavailable>
}>()("test/Users") {}

export const ada: User = { id: "1", name: "Ada", internalNote: "Prefers email" }
export const grace: User = { id: "2", name: "Grace", internalNote: "Prefers phone" }

/** A backend that has these users, and cannot read the names of `unavailable`. */
export const usersLayer = (users: ReadonlyArray<User>, unavailable: ReadonlyArray<User> = []) =>
  Layer.succeed(Users, {
    all: Effect.succeed(users),
    nameOf: (user) => unavailable.includes(user) ? Effect.fail(new NameUnavailable({ id: user.id })) : Effect.succeed(user.name)
  })

export const UserType = Gql.object("User", User, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  name: Gql.field({
    output: Gql.nonNull(Gql.String),
    resolve: (user) => Users.use((users) => users.nameOf(user)),
    errors: () => ({ message: "Name unavailable" })
  })
})

/** `type Query { users: <type> health: String! }` */
export const usersSchema = <R>(type: Gql.OutputType<ReadonlyArray<User>, R>) =>
  Gql.schema({
    query: {
      users: Gql.field({ output: type, resolve: () => Users.use((users) => users.all) }),
      health: Gql.field({ output: Gql.nonNull(Gql.String), resolve: () => Effect.succeed("ok") })
    }
  })
