/** The application before it had GraphQL. This file knows nothing about GraphQL or HTTP. */
import { Context, Effect, Layer, Schema } from "effect"

export const User = Schema.Struct({ id: Schema.String, name: Schema.String, email: Schema.String, buddyId: Schema.String })
export interface User extends Schema.Schema.Type<typeof User> {}

export class Users extends Context.Service<Users, {
  readonly all: Effect.Effect<ReadonlyArray<User>>
  /** The users that exist, in any order. */
  readonly findMany: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<User>>
  readonly rename: (id: string, name: string) => Effect.Effect<void>
}>()("example/Users") {
  static readonly layer = Layer.sync(Users, () => {
    let users: ReadonlyArray<User> = [
      { id: "1", name: "Ada", email: "ada@example.com", buddyId: "2" },
      { id: "2", name: "Grace", email: "grace@example.com", buddyId: "1" }
    ]
    return Users.of({
      all: Effect.sync(() => users),
      findMany: (ids) => Effect.sync(() => users.filter(({ id }) => ids.includes(id))),
      rename: (id, name) =>
        Effect.sync(() => {
          users = users.map((user) => user.id === id ? { ...user, name } : user)
        })
    })
  })
}
