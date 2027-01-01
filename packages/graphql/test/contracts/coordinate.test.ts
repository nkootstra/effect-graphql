import { describe, expect, it } from "@effect/vitest"
import { Effect, Option, Schema } from "effect"
import * as Gql from "../../src/index.ts"

const Owner = Gql.directive("owner", {
  description: "Who to ask",
  deprecated: "Use team",
  args: { team: Gql.annotate(Gql.nonNull(Gql.String), { description: "Their name" }) },
  locations: ["OBJECT"]
})
const Role = Gql.enum("Role", { ADMIN: "boss", GUEST: "visitor" }, {
  values: { GUEST: { description: "Not known", deprecated: "Use ADMIN" } }
})
const Day = Gql.scalar("Day", { codec: Schema.String, description: "A date" })
const Filter = Gql.input("Filter", { role: Gql.annotate(Role, { description: "Only these", deprecated: "Use roles" }) })
const Node = Gql.interface("Node", { id: Gql.signature({ description: "Of the row", args: { short: Gql.Boolean }, output: Gql.ID }) })
const User = Gql.object("User", Schema.Struct({ id: Schema.String }), {
  id: Gql.field({ args: { short: Gql.Boolean }, output: Gql.ID, resolve: () => Effect.succeed("1") })
}, { description: "Someone", implements: [Node], appliedDirectives: [Gql.apply(Owner, { team: "a" })] })
const Found = Gql.union("Found", [User])

const schema = Gql.schema({
  query: {
    find: Gql.field({
      description: "Finds one",
      deprecated: "Use search",
      args: { filter: Gql.annotate(Gql.withDefault(Filter, {}), { description: "What to find", deprecated: "Use text" }), day: Day },
      output: Found,
      resolve: () => Effect.succeed(null)
    })
  }
})

const resolve = (coordinate: string) => Effect.flatMap(Effect.orDie(Gql.compile(schema)), (compiled) => Gql.resolveCoordinate(compiled, coordinate))

describe("resolveCoordinate", () => {
  it.effect.each<[coordinate: string, element: Gql.SchemaElement]>([
    ["User", { kind: "Type", type: "User", description: "Someone" }],
    ["Found", { kind: "Type", type: "Found" }],
    ["Day", { kind: "Type", type: "Day", description: "A date" }],
    ["Query.find", { kind: "Field", type: "Query", field: "find", description: "Finds one", deprecated: "Use search" }],
    ["User.id", { kind: "Field", type: "User", field: "id" }],
    ["Node.id", { kind: "Field", type: "Node", field: "id", description: "Of the row" }],
    ["Filter.role", { kind: "InputField", type: "Filter", field: "role", description: "Only these", deprecated: "Use roles" }],
    ["Role.ADMIN", { kind: "EnumValue", type: "Role", value: "ADMIN" }],
    ["Role.GUEST", { kind: "EnumValue", type: "Role", value: "GUEST", description: "Not known", deprecated: "Use ADMIN" }],
    ["Query.find(filter:)", { kind: "FieldArgument", type: "Query", field: "find", argument: "filter", description: "What to find", deprecated: "Use text" }],
    ["Node.id(short:)", { kind: "FieldArgument", type: "Node", field: "id", argument: "short" }],
    ["@owner", { kind: "Directive", directive: "owner", description: "Who to ask", deprecated: "Use team" }],
    ["@owner(team:)", { kind: "DirectiveArgument", directive: "owner", argument: "team", description: "Their name" }]
  ])("finds %s, with what the schema says about it", ([coordinate, element]) =>
    Effect.gen(function*() {
      expect(yield* resolve(coordinate)).toEqual(Option.some(element))
    }))

  it.effect.each([
    "Nobody",
    "_",
    "User.name",
    "Node.name",
    "Filter.name",
    // The value that the application uses for it, which no client sees.
    "Role.boss",
    "Query.find(name:)",
    "@nothing",
    "@owner(name:)",
    // Every object of JavaScript has a member with this name.
    "constructor",
    "User.constructor",
    "Role.constructor",
    "Query.find(constructor:)",
    "@constructor"
  ])("finds nothing for %s, which lacks only its last name", (coordinate) =>
    Effect.gen(function*() {
      expect(yield* resolve(coordinate)).toEqual(Option.none())
    }))

  it.effect.each<[coordinate: string, reason: string]>([
    ["Nobody.name", "no type \"Nobody\""],
    ["Nobody.name(id:)", "no type \"Nobody\""],
    ["User.name(id:)", "no field \"name\""],
    ["Node.name(id:)", "no field \"name\""],
    ["Found.id", "\"Found\" has no fields or values"],
    ["Found.id(short:)", "\"Found\" has no fields with arguments"],
    ["Day.id", "\"Day\" has no fields or values"],
    ["Role.ADMIN(id:)", "\"Role\" has no fields with arguments"],
    ["Filter.role(id:)", "\"Filter\" has no fields with arguments"],
    ["@nothing(id:)", "no directive \"@nothing\""]
  ])("refuses %s, because what is before its last name has no such part", ([coordinate, reason]) =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(resolve(coordinate))
      expect(error).toMatchObject({ _tag: "InvalidCoordinateError", phase: "resolve" })
      expect(error.message).toContain(reason)
    }))

  it.effect.each([
    "", ".", "@", "User.", ".id", "1User", "User.1id", "Usér", "User-id", "$User", "User$",
    // Without case, Unicode counts this letter as an "s".
    "\u017Ftring",
    " User", "User ", "User .id", "User\n", "\uFEFFUser", "User,", "User#id",
    "User.id.name", "User(id:)", "User.id()", "User.id(short)", "User.id(short:", "User.id(short: )", "User.id(short:true)", "User.id(short:)(a:)",
    "@ owner", "@owner.team", "@owner(team)", "@owner(team:).name", "@@owner", "User@owner"
  ])("refuses %j, which is not a coordinate", (coordinate) =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(resolve(coordinate))
      expect(error).toMatchObject({ _tag: "InvalidCoordinateError", phase: "parse" })
      expect(error.message).toContain("is not a schema coordinate")
    }))

  it.effect("keeps a description and a reason that are empty", () =>
    Effect.gen(function*() {
      const empty = { description: "", deprecated: "" }
      const one = Gql.field({ ...empty, output: Gql.Int, resolve: () => Effect.succeed(1) })
      const compiled = yield* Gql.compile(Gql.schema({ query: { one } }))
      expect(yield* Gql.resolveCoordinate(compiled, "Query.one")).toEqual(Option.some({ kind: "Field", type: "Query", field: "one", ...empty }))
    }))

  it.effect("finds the types and directives that every service has", () =>
    Effect.gen(function*() {
      expect(yield* resolve("String")).toMatchObject(Option.some({ kind: "Type", type: "String" }))
      expect(yield* resolve("@deprecated(reason:)")).toMatchObject(Option.some({ kind: "DirectiveArgument", directive: "deprecated", argument: "reason" }))
    }))

  it.effect("has no introspection, because that is no part of the schema of the application", () =>
    Effect.gen(function*() {
      expect(yield* resolve("__Type")).toEqual(Option.none())
      expect(yield* resolve("User.__typename")).toEqual(Option.none())
      expect(yield* resolve("Query.__schema")).toEqual(Option.none())
      expect(yield* Effect.flip(resolve("__Type.name"))).toMatchObject({ phase: "resolve" })
      expect(yield* Effect.flip(resolve("Query.__type(name:)"))).toMatchObject({ phase: "resolve" })
    }))

  it.effect("cuts off a long text in its message", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(resolve(`${"a".repeat(100_000)}!`))
      expect(error.phase).toBe("parse")
      expect(error.message.length).toBeLessThan(200)
    }))
})
