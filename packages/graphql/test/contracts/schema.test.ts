import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as Gql from "../../src/index.ts"
import { definition } from "../../src/internal/definition.ts"

const Domain = Schema.Struct({ id: Schema.String })
type Domain = typeof Domain.Type
const id = Gql.property("id", Gql.ID)
const returns = <R>(output: Gql.OutputType<Domain, R>) => Gql.field({ output, resolve: () => Effect.succeed({ id: "1" }) })

/** The problems that compilation reports. */
const problems = <R>(query: Readonly<Record<string, Gql.Field<unknown, R>>>) =>
  Gql.compile(Gql.schema({ query })).pipe(
    Effect.flip,
    Effect.map(({ message }) => message.split("\n"))
  )

describe("compile", () => {
  it.effect("accepts types that refer to themselves and to later types", () =>
    Effect.gen(function*() {
      const Person: Gql.ObjectType<Domain> = Gql.object("Person", Domain, () => ({
        id,
        friend: Gql.field({ args: { name: Gql.String }, output: Person, resolve: () => Effect.succeed({ id: "2" }) }),
        pet: Gql.field({ output: Gql.list(Gql.nonNull(Pet)), resolve: () => Effect.succeed([{ id: "3" }]) })
      }))
      const Pet: Gql.ObjectType<Domain> = Gql.object("Pet", Domain, () => ({ id, owner: returns(Person) }))

      const types = (yield* Gql.compile(Gql.schema({ query: { person: returns(Person) } })))[definition]
      expect([...types.keys()].toSorted()).toEqual(["ID", "Person", "Pet", "Query", "String"])
    }))

  it.effect("ignores later changes to the declaration", () =>
    Effect.gen(function*() {
      const query: Record<string, Gql.Field<unknown>> = { first: returns(Gql.object("A", Domain, { id })) }
      const types = (yield* Gql.compile(Gql.schema({ query })))[definition]
      query["second"] = returns(Gql.object("B", Domain, { id }))
      const compiled = types.get("Query")
      expect(compiled?.kind === "Object" && [...compiled.fields.keys()]).toEqual(["first"])
    }))

  it.effect.each<readonly [string, Readonly<Record<string, Gql.Field<unknown>>>, string]>([
    ["a query without fields", {}, "Query: has no fields"],
    ["an object without fields", { a: returns(Gql.object("Empty", Domain, {})) }, "Empty: has no fields"],
    ["two types with one name", {
      a: returns(Gql.object("Same", Domain, { id })),
      b: returns(Gql.nonNull(Gql.object("Same", Domain, { id })))
    }, `Query.b: refers to a second type with the name "Same"`],
    ["a second Query type", { a: returns(Gql.object("Query", Domain, { id })) }, `Query.a: refers to a second type with the name "Query"`],
    ["the name of a built-in scalar", { a: returns(Gql.object("Float", Domain, { id })) }, "Float: has the name of a built-in scalar"],
    ["an invalid type name", { a: returns(Gql.object("My Type", Domain, { id })) }, `My Type: "My Type" is not a valid name`],
    ["a reserved type name", { a: returns(Gql.object("__Type", Domain, { id })) }, `__Type: "__Type" is reserved, because it starts with "__"`],
    ["an invalid field name", { "1st": returns(Gql.object("A", Domain, { id })) }, `Query.1st: "1st" is not a valid name`],
    ["a reserved field name", { __typename: returns(Gql.object("A", Domain, { id })) }, `Query.__typename: "__typename" is reserved, because it starts with "__"`],
    ["an invalid argument name", {
      a: Gql.field({ args: { "x-y": Gql.String }, output: Gql.String, resolve: () => Effect.succeed("") })
    }, `Query.a(x-y:): "x-y" is not a valid name`],
    ["a reserved argument name", {
      a: Gql.field({ args: { __x: Gql.String }, output: Gql.String, resolve: () => Effect.succeed("") })
    }, `Query.a(__x:): "__x" is reserved, because it starts with "__"`],
    ["a field that cannot be read", {
      get a(): Gql.Field<unknown> {
        throw new Error("no field")
      }
    }, "Query: its fields cannot be read: Error: no field"],
    ["fields that throw something without a text", {
      a: returns(Gql.object("A", Domain, (): {} => {
        throw Object.create(null) as unknown
      }))
    }, "A: its fields cannot be read: {}"]
  ])("rejects %s", ([, query, problem]) =>
    Effect.gen(function*() {
      expect(yield* problems(query)).toEqual([problem])
    }))

  it.effect("rejects a reference to a type that does not exist yet", () =>
    Effect.gen(function*() {
      const Early = Gql.object("Early", Domain, () => ({ later: returns(Later) }))
      const found = yield* problems({ early: returns(Early) })
      const Later: Gql.ObjectType<Domain> = Gql.object("Later", Domain, { id })
      expect(found).toEqual([expect.stringMatching(/^Early: its fields cannot be read: .*Later/)])
    }))

  it.effect("rejects a value that is not a field, which the type of the record hides", () =>
    Effect.gen(function*() {
      const more = { id: returns(Gql.object("A", Domain, { id })), junk: 1, nothing: null, scalar: Gql.String }
      const query: { readonly id: Gql.Field<unknown> } = more
      expect(yield* problems(query)).toEqual(["Query.junk: is not a field", "Query.nothing: is not a field", "Query.scalar: is not a field"])
    }))

  it.effect("rejects an argument that is not an input type, which the type of the record hides", () =>
    Effect.gen(function*() {
      const more = { id: Gql.ID, junk: 1, nothing: null, object: Gql.object("A", Domain, { id }) }
      const args: { readonly id: Gql.ScalarType<string> } = more
      expect(yield* problems({ a: Gql.field({ args, output: Gql.String, resolve: () => Effect.succeed("") }) }))
        .toEqual(["Query.a(junk:): is not an input type", "Query.a(nothing:): is not an input type", "Query.a(object:): is not an input type"])
    }))

  it.effect("finds the type inside any number of lists", () =>
    Effect.gen(function*() {
      let type: Gql.OutputType<null> = Gql.String
      for (let depth = 0; depth < 50_000; depth++) type = Gql.list(type)
      const compiled = yield* Gql.compile(Gql.schema({ query: { a: Gql.field({ output: type, resolve: () => Effect.succeed(null) }) } }))
      expect([...compiled[definition].keys()]).toEqual(["Query", "String"])
    }))

  it.effect("rejects a type that is created again for each reference to itself", () =>
    Effect.gen(function*() {
      let created = 0
      const node = (): Gql.ObjectType<Domain> => {
        // Ends the test when compilation keeps following the references.
        if (++created > 10) throw new Error("compilation does not end")
        return Gql.object("Node", Domain, () => ({ next: returns(node()) }))
      }
      expect(yield* problems({ node: returns(node()) })).toEqual([`Node.next: refers to a second type with the name "Node"`])
    }))

  it.effect("reports every problem at once, with its place", () =>
    Effect.gen(function*() {
      const Nested = Gql.object("Nested", Domain, { "bad name": id, __id: id })
      const { diagnostics } = yield* Effect.flip(Gql.compile(Gql.schema({
        query: { ok: returns(Nested), empty: returns(Gql.object("Empty", Domain, {})), again: returns(Gql.object("Nested", Domain, { id })) }
      })))
      expect(diagnostics).toEqual([
        { path: "Query.again", message: `refers to a second type with the name "Nested"` },
        { path: "Nested.bad name", message: `"bad name" is not a valid name` },
        { path: "Nested.__id", message: `"__id" is reserved, because it starts with "__"` },
        { path: "Empty", message: "has no fields" }
      ])
    }))
})
