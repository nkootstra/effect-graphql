/** Tests of the schema alone. Layers of the test take the place of the users and the viewer, so there is no server and no session. */
import * as Gql from "@nkootstra/effect-graphql"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Ref } from "effect"
import { schema } from "../src/schema.ts"
import { type User, Users } from "../src/users.ts"
import { Viewer } from "../src/viewer.ts"

const ada: User = { id: "1", name: "Ada", email: "ada@example.com", role: "admin" }
const grace: User = { id: "2", name: "Grace", email: "grace@example.com", role: "member" }

const run = (document: string) =>
  Effect.flatMap(Gql.compile(schema), (compiled) => Gql.execute(compiled, { document }))

const as = (viewer: User) => Effect.provideService(Viewer, viewer)

describe("the email address of a user", () => {
  // `Layer.mock` needs only the methods that the test expects. Another one fails with a defect that names it.
  const users = Layer.mock(Users, { all: Effect.succeed([ada, grace]) })

  it.effect("is for the user, and null with an error for another member", () =>
    Effect.gen(function*() {
      expect(yield* run("{ users { name email } }")).toEqual({
        data: { users: [{ name: "Ada", email: null }, { name: "Grace", email: "grace@example.com" }] },
        errors: [{
          message: "You cannot see this email address",
          path: ["users", 0, "email"],
          locations: [{ line: 1, column: 16 }],
          extensions: { code: "NOT_ALLOWED" }
        }]
      })
    }).pipe(as(grace), Effect.provide(users)))

  it.effect("is for an administrator too", () =>
    Effect.gen(function*() {
      expect(yield* run("{ users { email } }")).toEqual({ data: { users: [{ email: "ada@example.com" }, { email: "grace@example.com" }] } })
    }).pipe(as(ada), Effect.provide(users)))
})

/** Runs the document, and gives its result with the names that were written. */
const rename = (id: string) =>
  Effect.gen(function*() {
    const written = yield* Ref.make<ReadonlyArray<string>>([])
    const users = Layer.mock(Users, {
      rename: (user, name) => Ref.update(written, (all) => [...all, `${user}: ${name}`]),
      find: () => Effect.succeed({ ...grace, name: "G" })
    })
    const result = yield* run(`mutation { renameUser(id: ${id}, name: "G") { name } }`).pipe(Effect.provide(users))
    return { result, written: yield* Ref.get(written) }
  })

describe("renaming a user", () => {
  it.effect("writes the name for the user", () =>
    Effect.gen(function*() {
      expect(yield* rename("2")).toEqual({ result: { data: { renameUser: { name: "G" } } }, written: ["2: G"] })
    }).pipe(as(grace)))

  it.effect("writes nothing for another member", () =>
    Effect.gen(function*() {
      const { result, written } = yield* rename("1")

      expect(result).toMatchObject({ data: { renameUser: null }, errors: [{ extensions: { code: "NOT_ALLOWED" } }] })
      expect(written).toEqual([])
    }).pipe(as(grace)))
})
