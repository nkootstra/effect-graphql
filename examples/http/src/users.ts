/** The application before it had GraphQL. This file knows nothing about GraphQL or HTTP. */
import { Context, Effect, Layer, Schema } from "effect"

export const User = Schema.Struct({ id: Schema.String, name: Schema.String, email: Schema.String })
export interface User extends Schema.Schema.Type<typeof User> {}

export class Users extends Context.Service<Users, {
  readonly all: Effect.Effect<ReadonlyArray<User>>
  readonly find: (id: string) => Effect.Effect<User | null>
}>()("example/Users") {
  static readonly layer = Layer.sync(Users, () => {
    const users: ReadonlyArray<User> = [
      { id: "1", name: "Ada", email: "ada@example.com" },
      { id: "2", name: "Grace", email: "grace@example.com" }
    ]
    return Users.of({
      all: Effect.succeed(users),
      find: (id) => Effect.succeed(users.find((user) => user.id === id) ?? null)
    })
  })
}
