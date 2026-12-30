import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as Gql from "../../src/index.ts"
import { definition } from "../../src/internal/definition.ts"

const Domain = Schema.Struct({ id: Schema.String })
type Domain = typeof Domain.Type
const id = Gql.property("id", Gql.ID)
const returns = <R>(output: Gql.OutputType<Domain, R>) => Gql.field({ output, resolve: () => Effect.succeed({ id: "1" }) })
const accepting = (args: Gql.Arguments) => Gql.field({ args, output: Gql.String, resolve: () => Effect.succeed("") })

const one = (output: Gql.OutputType<number>) => Gql.field({ output, resolve: () => Effect.succeed(1) })

const revoked = (): ReadonlyArray<number> => {
  const { proxy, revoke } = Proxy.revocable([1], {})
  revoke()
  return proxy
}

/** The problems that compilation reports. */
const problems = <R>(query: Readonly<Record<string, Gql.Field<unknown, R>>>) =>
  Gql.compile(Gql.schema({ query })).pipe(
    Effect.flip,
    Effect.map(({ message }) => message.split("\n"))
  )

/** The names of the types that the schema has, without those that every schema has for introspection. */
const namesOf = (compiled: Gql.CompiledSchema<never>) => [...compiled[definition].types.keys()].filter((name) => !name.startsWith("__"))

describe("compile", () => {
  it.effect("accepts types that refer to themselves and to later types", () =>
    Effect.gen(function*() {
      const Person: Gql.ObjectType<Domain> = Gql.object("Person", Domain, () => ({
        id,
        friend: Gql.field({ args: { name: Gql.String }, output: Person, resolve: () => Effect.succeed({ id: "2" }) }),
        pet: Gql.field({ output: Gql.list(Gql.nonNull(Pet)), resolve: () => Effect.succeed([{ id: "3" }]) })
      }))
      const Pet: Gql.ObjectType<Domain> = Gql.object("Pet", Domain, () => ({ id, owner: returns(Person) }))

      const compiled = yield* Gql.compile(Gql.schema({ query: { person: returns(Person) } }))
      expect(namesOf(compiled).toSorted()).toEqual(["Boolean", "ID", "Person", "Pet", "Query", "String"])
    }))

  it.effect("ignores later changes to the declaration", () =>
    Effect.gen(function*() {
      const query: Record<string, Gql.Field<unknown>> = { first: returns(Gql.object("A", Domain, { id })) }
      const types = (yield* Gql.compile(Gql.schema({ query })))[definition].types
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
    // JavaScript makes the value of this key the prototype of the record.
    ["a field that is the prototype of the record", { __proto__: returns(Gql.object("A", Domain, { id })), a: returns(Gql.object("B", Domain, { id })) }, `Query.__proto__: "__proto__" is reserved, because it starts with "__"`],
    ["an argument that is the prototype of the record", {
      a: Gql.field({ args: { __proto__: Gql.nonNull(Gql.String) }, output: Gql.String, resolve: () => Effect.succeed("") })
    }, `Query.a(__proto__:): "__proto__" is reserved, because it starts with "__"`],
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

  it.effect("finds the types and the kinds inside the lists of arguments", () =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(Gql.schema({ query: { a: accepting({ ids: Gql.nonNull(Gql.list(Gql.nonNull(Gql.list(Gql.Int)))) }) } }))
      expect(namesOf(compiled).toSorted()).toEqual(["Boolean", "Int", "Query", "String"])

      // The types refuse these, so they only get here through a record or a type that hides them.
      const objects = Gql.list(Gql.object("A", Domain, { id })) as unknown as Gql.InputType<unknown>
      expect(yield* problems({ a: accepting({ objects, inDefault: Gql.withDefault(objects, null) }) }))
        .toEqual(["Query.a(objects:): is not an input type", "Query.a(inDefault:): is not an input type"])
    }))

  it.effect("rejects nonNull around nonNull, which only code without types can declare", () =>
    Effect.gen(function*() {
      const twice = Gql.nonNull(Gql.nonNull(Gql.Int) as unknown as typeof Gql.Int)
      const untyped = Gql.nonNull({} as unknown as typeof Gql.Int)
      expect(yield* problems({ a: accepting({ x: twice, y: Gql.list(twice) }), b: one(twice), c: one(untyped) })).toEqual([
        "Query.a(x:): is not an input type",
        "Query.a(y:): is not an input type",
        "Query.b: does not have an output type",
        "Query.c: does not have an output type"
      ])
      const missing = undefined as unknown as typeof Gql.Int
      const args = { x: Gql.nonNull(missing), y: Gql.list(missing), z: Gql.withDefault(missing, 1) }
      expect(yield* problems({ a: accepting(args), b: one(missing), c: Gql.property("c", missing) as Gql.Field<unknown> })).toEqual([
        "Query.a(x:): is not an input type",
        "Query.a(y:): is not an input type",
        "Query.a(z:): is not an input type",
        "Query.b: does not have an output type",
        "Query.c: does not have an output type"
      ])
      // The arguments of a field with such an output are checked too.
      const both = Gql.field({ args: { x: twice }, output: twice, resolve: () => Effect.succeed(1) })
      expect(yield* problems({ both })).toEqual(["Query.both: does not have an output type", "Query.both(x:): is not an input type"])
    }))

  it.effect.each<readonly [string, Gql.ArgumentType<unknown>, string]>([
    ["is too large", Gql.withDefault(Gql.Int, 2 ** 31), "Int"],
    ["is not a number", Gql.withDefault(Gql.nonNull(Gql.Float), Number.NaN), "Float!"],
    ["has an item that does not fit", Gql.withDefault(Gql.nonNull(Gql.list(Gql.nonNull(Gql.Int))), [1, 1.5]), "[Int!]!"],
    ["is null for a non-null type", Gql.withDefault(Gql.nonNull(Gql.Int), null as unknown as number), "Int!"],
    ["is undefined", Gql.withDefault(Gql.Int, undefined as unknown as null), "Int"],
    ["has a position without a value", Gql.withDefault(Gql.list(Gql.Int), Array.from<number>({ length: 1 })), "[Int]"],
    ["cannot be read", Gql.withDefault(Gql.list(Gql.Int), Object.defineProperty([1], 0, {
      get: () => {
        throw new Error("private")
      }
    })), "[Int]"],
    ["shows another value to an iterator", Gql.withDefault(Gql.list(Gql.Int), Object.assign([1.5], { [Symbol.iterator]: () => [1].values() })), "[Int]"],
    ["is a proxy that is revoked", Gql.withDefault(Gql.list(Gql.Int), revoked()), "[Int]"],
    ["is one item for a list", Gql.withDefault(Gql.list(Gql.Int), 1 as unknown as null), "[Int]"]
  ])("rejects a default that %s", ([, type, name]) =>
    Effect.gen(function*() {
      expect(yield* problems({ a: accepting({ x: type }) })).toEqual([`Query.a(x:): has a default that is not a valid ${name}`])
    }))

  it.effect("keeps the default that was declared, also when the application changes it later", () =>
    Effect.gen(function*() {
      const value = [1]
      const types = (yield* Gql.compile(Gql.schema({ query: { a: accepting({ x: Gql.withDefault(Gql.list(Gql.Int), value) }) } })))[definition].types
      value.push(2)
      const query = types.get("Query")
      expect(query?.kind === "Object" && query.fields.get("a")?.args.get("x")?.defaultInput).toEqual({ value: [1], size: 2, text: "[1]" })
    }))

  it.effect("finds the type inside any number of lists", () =>
    Effect.gen(function*() {
      let type: Gql.OutputType<null> = Gql.String
      for (let depth = 0; depth < 50_000; depth++) type = Gql.list(type)
      const compiled = yield* Gql.compile(Gql.schema({ query: { a: Gql.field({ output: type, resolve: () => Effect.succeed(null) }) } }))
      expect(namesOf(compiled)).toEqual(["Query", "String", "Boolean"])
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
