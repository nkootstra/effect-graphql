import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as Gql from "../../src/index.ts"

const print = <R>(schema: Gql.SchemaDefinition<R>) => Effect.map(Gql.compile(schema), Gql.toSDL)
const one = Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) })

/** Declares the same schema again each time. */
const declare = () => {
  const Owner = Gql.directive("owner", {
    description: "Who to ask",
    args: { team: Gql.nonNull(Gql.String), level: Gql.withDefault(Gql.Int, 1) },
    locations: ["SCHEMA", "OBJECT", "FIELD_DEFINITION", "ARGUMENT_DEFINITION", "ENUM", "ENUM_VALUE", "INPUT_OBJECT", "INPUT_FIELD_DEFINITION", "INTERFACE", "UNION", "SCALAR", "DIRECTIVE_DEFINITION"],
    repeatable: true
  })
  const owned = { appliedDirectives: [Gql.apply(Owner, { team: "a \"b\"" })] }
  const Tag = Gql.directive("tag", { ...owned, deprecated: "Unused", locations: ["FIELD"] })
  const Role = Gql.enum("Role", { ADMIN: "internal-admin", GUEST: "internal-guest" }, { ...owned, values: { GUEST: { ...owned, description: "Not known", deprecated: "Use ADMIN" } } })
  const Day = Gql.scalar("Day", { ...owned, codec: Schema.String, specifiedBy: "https://example.com/day" })
  const By = Gql.oneOf("By", { id: Gql.annotate(Gql.ID, owned), day: Day }, owned)
  const Filter = Gql.input("Filter", { roles: Gql.withDefault(Gql.list(Gql.nonNull(Role)), ["internal-admin"]), by: By })
  const Node = Gql.interface("Node", { id: Gql.signature({ output: Gql.nonNull(Gql.ID) }) }, owned)
  const Row = Schema.Struct({ id: Schema.String, passwordHash: Schema.String })
  const User = Gql.object("User", Row, { id: Gql.property("id", Gql.nonNull(Gql.ID)) }, { ...owned, description: "Someone\nwho signs in", implements: [Node] })
  const Found = Gql.union("Found", [User], owned)
  return Gql.schema({
    ...owned,
    description: "All of it",
    directives: [Tag],
    query: {
      find: Gql.field({
        ...owned,
        description: "Finds one",
        deprecated: "Use search",
        args: { filter: Gql.annotate(Gql.withDefault(Filter, { roles: ["internal-guest"], by: { id: "1" } }), { ...owned, description: "What to find" }), first: Gql.Int },
        output: Gql.list(Found),
        resolve: () => Effect.succeed([])
      }),
      node: Gql.field({ args: { id: Gql.ID, first: Gql.Int }, output: Node, resolve: () => Effect.succeed(null) })
    }
  })
}

describe("toSDL", () => {
  it.effect("writes everything that is declared, and nothing else of the domain", () =>
    Effect.gen(function*() {
      const text = yield* print(declare())
      expect(text).toBe(`"All of it"
schema @owner(team: "a \\"b\\"") {
  query: Query
}

"Who to ask"
directive @owner(team: String!, level: Int = 1) repeatable on SCHEMA | OBJECT | FIELD_DEFINITION | ARGUMENT_DEFINITION | ENUM | ENUM_VALUE | INPUT_OBJECT | INPUT_FIELD_DEFINITION | INTERFACE | UNION | SCALAR | DIRECTIVE_DEFINITION

directive @tag @deprecated(reason: "Unused") @owner(team: "a \\"b\\"") on FIELD

type Query {
  "Finds one"
  find(
    "What to find"
    filter: Filter = { roles: [GUEST], by: { id: "1" } } @owner(team: "a \\"b\\"")
    first: Int
  ): [Found] @deprecated(reason: "Use search") @owner(team: "a \\"b\\"")
  node(id: ID, first: Int): Node
}

union Found @owner(team: "a \\"b\\"") = User

input Filter {
  roles: [Role!] = [ADMIN]
  by: By
}

interface Node @owner(team: "a \\"b\\"") {
  id: ID!
}

"""
Someone
who signs in
"""
type User implements Node @owner(team: "a \\"b\\"") {
  id: ID!
}

enum Role @owner(team: "a \\"b\\"") {
  ADMIN
  "Not known"
  GUEST @deprecated(reason: "Use ADMIN") @owner(team: "a \\"b\\"")
}

input By @oneOf @owner(team: "a \\"b\\"") {
  id: ID @owner(team: "a \\"b\\"")
  day: Day
}

scalar Day @specifiedBy(url: "https://example.com/day") @owner(team: "a \\"b\\"")
`)
      expect(yield* print(declare())).toBe(text)
    }))

  it.effect("writes the arguments of an applied directive as a client would", () =>
    Effect.gen(function*() {
      const Role = Gql.enum("Role", { ADMIN: "internal-admin", GUEST: 2 })
      const Big = Gql.scalar("Big", { codec: Schema.BigIntFromString, literal: (value) => value.kind === "Int" ? value.text : undefined })
      const Filter = Gql.input("Filter", { roles: Gql.list(Role), size: Big })
      const Any = Gql.scalar("Any", { codec: Schema.Json })
      const Note = Gql.directive("note", { args: { role: Role, roles: Gql.list(Role), by: Filter, any: Any, text: Gql.String, ratio: Gql.Float }, locations: ["FIELD_DEFINITION"], repeatable: true })
      const noted = Gql.field({
        appliedDirectives: [
          Gql.apply(Note, { role: "internal-admin", roles: [2, null, "internal-admin"], by: { roles: [2], size: 2n ** 70n } }),
          Gql.apply(Note, { role: null, any: { a: ["ADMIN", null, true] }, text: "one\n\"two\"", ratio: 1e21 })
        ],
        output: Gql.Int,
        resolve: () => Effect.succeed(1)
      })
      expect((yield* print(Gql.schema({ query: { noted } }))).split("\n")).toContain(
        `  noted: Int @note(role: ADMIN, roles: [GUEST, null, ADMIN], by: { roles: [GUEST], size: 1180591620717411303424 }) @note(role: null, any: { a: ["ADMIN", null, true] }, text: "one\\n\\"two\\"", ratio: 1e21)`
      )
    }))

  it.effect("names the type of a query only when another type has a name that means something", () =>
    Effect.gen(function*() {
      expect(yield* print(Gql.schema({ query: { one } }))).toBe("type Query {\n  one: Int\n}\n")
      for (const name of ["Mutation", "Subscription"]) {
        const Other = Gql.object(name, Schema.Struct({}), { one })
        expect(yield* print(Gql.schema({ query: { other: Gql.field({ output: Other, resolve: () => Effect.succeed({}) }) } })))
          .toBe(`schema {\n  query: Query\n}\n\ntype Query {\n  other: ${name}\n}\n\ntype ${name} {\n  one: Int\n}\n`)
      }
    }))

  it.effect("leaves out nothing because of its length", () =>
    Effect.gen(function*() {
      const names = Array.from({ length: 5_000 }, (_, index) => `f${index}`)
      const text = yield* print(Gql.schema({ query: Object.fromEntries(names.map((name) => [name, one])) }))
      expect(text.match(/^ {2}f\d+: Int$/gm)).toHaveLength(5_000)
    }))

  it.effect("cannot meet text that no document can have", () =>
    Effect.gen(function*() {
      const lone = "\ud800"
      const Day = Gql.scalar("Day", { codec: Schema.String, specifiedBy: lone })
      const error = yield* Effect.flip(Gql.compile(Gql.schema({
        description: lone,
        query: { day: Gql.field({ deprecated: lone, output: Day, resolve: () => Effect.succeed("") }) }
      })))
      expect(error.diagnostics).toEqual([
        { path: "schema", message: "has a description that is not valid Unicode" },
        { path: "Query.day", message: "has a deprecation reason that is not valid Unicode" },
        { path: "Day", message: "has a URL that is not valid Unicode" }
      ])
    }))
})
