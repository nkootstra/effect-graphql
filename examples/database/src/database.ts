/** The tables. This file knows nothing about GraphQL. */
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"

const createTables = Layer.effectDiscard(Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, credits INTEGER NOT NULL CHECK (credits >= 0))`
  yield* sql`CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT NOT NULL, author_id TEXT NOT NULL REFERENCES users (id))`
  yield* sql`INSERT INTO users ${sql.insert([
    { id: "1", name: "Ada", credits: 10 },
    { id: "2", name: "Grace", credits: 0 }
  ])}`
  yield* sql`INSERT INTO posts ${sql.insert([
    { id: "1", title: "Notes", author_id: "1" },
    { id: "2", title: "Compilers", author_id: "2" },
    { id: "3", title: "More notes", author_id: "1" }
  ])}`
}))

/** A new database in memory, which is gone when the layer is released. A real application has a file or a server, and migrations. */
export const Database = createTables.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })))
