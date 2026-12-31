/** The application before it had GraphQL. This file knows nothing about GraphQL or HTTP. */
import { Context, Effect, Layer, PubSub, Schema, type Scope, Stream } from "effect"

export const User = Schema.Struct({ id: Schema.String, name: Schema.String, email: Schema.String, buddyId: Schema.String })
export interface User extends Schema.Schema.Type<typeof User> {}

export class Users extends Context.Service<Users, {
  readonly all: Effect.Effect<ReadonlyArray<User>>
  /** The users that exist, in any order. */
  readonly findMany: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<User>>
  readonly rename: (id: string, name: string) => Effect.Effect<void>
  /** The users that get another name from now on, until the scope closes. */
  readonly renamed: Effect.Effect<Stream.Stream<User>, never, Scope.Scope>
}>()("example/Users") {
  static readonly layer = Layer.effect(Users, Effect.gen(function*() {
    // Keeps the last 100 for each subscriber that is slow. Without a limit, one of these could fill the memory.
    const renamed = yield* PubSub.sliding<User>(100)
    let users: ReadonlyArray<User> = [
      { id: "1", name: "Ada", email: "ada@example.com", buddyId: "2" },
      { id: "2", name: "Grace", email: "grace@example.com", buddyId: "1" }
    ]
    return Users.of({
      all: Effect.sync(() => users),
      findMany: (ids) => Effect.sync(() => users.filter(({ id }) => ids.includes(id))),
      rename: (id, name) =>
        Effect.suspend(() => {
          users = users.map((user) => user.id === id ? { ...user, name } : user)
          return PubSub.publishAll(renamed, users.filter((user) => user.id === id))
        }),
      renamed: Effect.map(PubSub.subscribe(renamed), Stream.fromSubscription)
    })
  }))
}
