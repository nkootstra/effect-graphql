/** The application: its users and their sessions. This file knows nothing about GraphQL or HTTP. */
import { Context, Effect, Layer, Schema } from "effect"

export const User = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  email: Schema.String,
  role: Schema.Literals(["admin", "member"])
})
export interface User extends Schema.Schema.Type<typeof User> {}

export class Users extends Context.Service<Users, {
  readonly all: Effect.Effect<ReadonlyArray<User>>
  readonly find: (id: string) => Effect.Effect<User | null>
  readonly rename: (id: string, name: string) => Effect.Effect<void>
}>()("example/Users") {
  static readonly layer = Layer.sync(Users, () => {
    let users: ReadonlyArray<User> = [
      { id: "1", name: "Ada", email: "ada@example.com", role: "admin" },
      { id: "2", name: "Grace", email: "grace@example.com", role: "member" }
    ]
    return {
      all: Effect.sync(() => users),
      find: (id) => Effect.sync(() => users.find((user) => user.id === id) ?? null),
      rename: (id, name) =>
        Effect.sync(() => {
          users = users.map((user) => user.id === id ? { ...user, name } : user)
        })
    }
  })
}

const userOfToken = new Map([["token-of-ada", "1"], ["token-of-grace", "2"]])

export class Sessions extends Context.Service<Sessions, {
  /** The id of the user with this token, or null when the session has ended or never existed. */
  readonly find: (token: string) => Effect.Effect<string | null>
}>()("example/Sessions") {
  /** Two sessions that never end, to try the example. A real application makes random tokens, and keeps only a hash of each. */
  static readonly layer = Layer.succeed(Sessions, {
    find: (token) => Effect.succeed(userOfToken.get(token) ?? null)
  })
}
