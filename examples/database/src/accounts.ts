/** The application: what it reads and writes, in SQL. This file knows nothing about GraphQL. */
import { Context, Effect, Layer, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"

export const User = Schema.Struct({ id: Schema.String, name: Schema.String, credits: Schema.Number })
export interface User extends Schema.Schema.Type<typeof User> {}

export const Post = Schema.Struct({ id: Schema.String, title: Schema.String, authorId: Schema.String })
export interface Post extends Schema.Schema.Type<typeof Post> {}

export class UserNotFound extends Schema.TaggedError<UserNotFound>()("UserNotFound", { id: Schema.String }) {}
export class NotEnoughCredits extends Schema.TaggedError<NotEnoughCredits>()("NotEnoughCredits", {}) {}

export class Accounts extends Context.Service<Accounts, {
  readonly posts: Effect.Effect<ReadonlyArray<Post>>
  /** The users that exist, in any order. */
  readonly findMany: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<User>>
  /** Moves credits from one user to another, or does nothing. */
  readonly give: (from: string, to: string, credits: number) => Effect.Effect<void, UserNotFound | NotEnoughCredits>
}>()("example/Accounts") {
  static readonly layer = Layer.effect(Accounts, Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient

    const posts = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Post,
      execute: () => sql`SELECT id, title, author_id AS "authorId" FROM posts ORDER BY id`
    })
    const findMany = SqlSchema.findAll({
      Request: Schema.Array(Schema.String),
      Result: User,
      execute: (ids) => sql`SELECT id, name, credits FROM users WHERE ${sql.in("id", ids)}`
    })

    // Nobody who calls this service can do something about a query that fails, so these are defects.
    return Accounts.of({
      posts: Effect.orDie(posts(undefined)),
      findMany: (ids) => Effect.orDie(findMany(ids)),
      give: (from, to, credits) =>
        Effect.gen(function*() {
          // The condition is in the write itself. A check before it could be out of date when the database has more connections.
          const taken = yield* sql`UPDATE users SET credits = credits - ${credits} WHERE id = ${from} AND credits >= ${credits} RETURNING id`
          if (taken.length === 0) {
            const [user] = yield* findMany([from])
            return yield* user === undefined ? new UserNotFound({ id: from }) : new NotEnoughCredits()
          }
          const given = yield* sql`UPDATE users SET credits = credits + ${credits} WHERE id = ${to} RETURNING id`
          // This failure undoes the first write too.
          if (given.length === 0) return yield* new UserNotFound({ id: to })
        }).pipe(sql.withTransaction, Effect.catchTag(["SqlError", "SchemaError"], Effect.die))
    })
  }))
}
