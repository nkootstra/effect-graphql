import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Result, Schema, SchemaGetter, Stream } from "effect"
import * as Gql from "../../src/index.ts"

const run = <R>(schema: Gql.SchemaDefinition<R>, document: string, variables: Gql.Variables = {}) =>
  Effect.flatMap(Gql.compile(schema), (compiled) => Gql.execute(compiled, { document, variables }))

/** Everything that a client can read about the types and the directives. */
const everything = `{
  __schema {
    description
    types {
      name kind description specifiedByURL isOneOf
      fields(includeDeprecated: true) { name description deprecationReason type { ...T } args(includeDeprecated: true) { ...I } }
      interfaces { name } possibleTypes { name }
      enumValues(includeDeprecated: true) { name description deprecationReason }
      inputFields(includeDeprecated: true) { ...I }
    }
    directives(includeDeprecated: true) { name description deprecationReason args(includeDeprecated: true) { ...I } }
  }
}
fragment T on __Type { name kind ofType { name kind ofType { name kind } } }
fragment I on __InputValue { name description defaultValue deprecationReason type { ...T } }`

describe("introspection", () => {
  it.effect("shows what is declared, and nothing else of the domain", () =>
    Effect.gen(function*() {
      const Row = Schema.Struct({ id: Schema.String, passwordHash: Schema.String, role: Schema.Literals(["internal-admin"]) })
      const User = Gql.object("User", Row, { id: Gql.property("id", Gql.ID), role: Gql.property("role", Gql.enum("Role", { ADMIN: "internal-admin" })) })
      const user = Gql.field({
        args: { role: Gql.withDefault(Gql.enum("Filter", { ALL: "internal-all" }), "internal-all") },
        output: User,
        resolve: () => Effect.succeed({ id: "1", passwordHash: "secret", role: "internal-admin" as const })
      })
      const result = yield* run(Gql.schema({ query: { user } }), everything)
      expect(result.errors).toBeUndefined()
      const text = JSON.stringify(result)
      expect(text).toContain(`"defaultValue":"ALL"`)
      expect(text).toContain(`"name":"ADMIN"`)
      expect(text).not.toMatch(/passwordHash|internal|secret/)
    }))

  it.effect("writes each kind of default as the language does", () =>
    Effect.gen(function*() {
      const Any = Gql.scalar("Any", { codec: Schema.Json })
      const Role = Gql.enum("Role", { ADMIN: 1, GUEST: 2 })
      const In = Gql.input("In", { roles: Gql.list(Role), text: Gql.withDefault(Gql.String, "x"), any: Any })
      const args = {
        int: Gql.withDefault(Gql.Int, -7),
        zero: Gql.withDefault(Gql.Float, -0),
        large: Gql.withDefault(Gql.Float, 1e21),
        small: Gql.withDefault(Gql.Float, 1.5e-7),
        unsafe: Gql.withDefault(Any, 2 ** 60),
        id: Gql.withDefault(Gql.ID, "12"),
        text: Gql.withDefault(Gql.String, "a \"b\"\n\\ \u0007 é \u{1F600}"),
        nothing: Gql.withDefault(Gql.String, null),
        role: Gql.withDefault(Role, 1),
        roles: Gql.withDefault(Gql.list(Gql.list(Role)), [[1, 2], [], [null], null]),
        input: Gql.withDefault(In, { roles: [2], text: "y", any: { roles: ["ADMIN"], n: null, on: false } }),
        // The names of an enum are only names where the type says so.
        any: Gql.withDefault(Any, ["ADMIN", {}, { a: [1.5] }]),
        none: Gql.Int
      }
      const field = Gql.field({ args, output: Gql.Int, resolve: () => Effect.succeed(1) })
      const { data } = yield* run(Gql.schema({ query: { field } }), `{ __type(name: "Query") { fields { args { name defaultValue } } } }`)
      expect(data).toEqual({ __type: { fields: [{ args: Object.entries({
        int: "-7",
        zero: "-0",
        large: "1e21",
        small: "1.5e-7",
        unsafe: "1152921504606847000.0",
        id: `"12"`,
        text: `"a \\"b\\"\\n\\\\ \\u0007 é \u{1F600}"`,
        nothing: "null",
        role: "ADMIN",
        roles: "[[ADMIN, GUEST], [], [null], null]",
        input: `{ roles: [GUEST], text: "y", any: { roles: ["ADMIN"], n: null, on: false } }`,
        any: `["ADMIN", {}, { a: [1.5] }]`,
        none: null
      }).map(([name, defaultValue]) => ({ name, defaultValue })) }] } })
    }))

  it.effect("accepts a default that leaves out fields with a default of their own", () =>
    Effect.gen(function*() {
      const In = Gql.input("In", { a: Gql.withDefault(Gql.nonNull(Gql.Int), 1), b: Gql.Int })
      const field = Gql.field({ args: { x: Gql.withDefault(In, { b: 2 } as unknown as { readonly a: number; readonly b: number }) }, output: Gql.String, resolve: (_, { x }) => Effect.succeed(JSON.stringify([x?.a, x?.b])) })
      const { data } = yield* run(Gql.schema({ query: { field } }), `{ field __type(name: "Query") { fields { args { defaultValue } } } }`)
      expect(data).toEqual({ field: "[1,2]", __type: { fields: [{ args: [{ defaultValue: "{ b: 2 }" }] }] } })
    }))

  it.effect("is only at the start of a query", () =>
    Effect.gen(function*() {
      const User = Gql.object("User", Schema.Struct({ id: Schema.String }), { id: Gql.property("id", Gql.ID) })
      const schema = Gql.schema({ query: { user: Gql.field({ output: User, resolve: () => Effect.succeed({ id: "1" }) }) } })
      const { errors } = yield* run(schema, `{ user { __schema { description } __type(name: "User") { name } } }`)
      expect(errors?.map(({ message }) => message)).toEqual([`The type "User" has no field "__schema"`, `The type "User" has no field "__type"`])
    }))

  it.effect("shares a request with resolvers, and needs no service of them", () =>
    Effect.gen(function*() {
      class Users extends Context.Service<Users, { readonly name: string }>()("Users") {}
      const schema = Gql.schema({ query: { name: Gql.field({ output: Gql.String, resolve: () => Effect.map(Users, ({ name }) => name) }) } })
      const document = "query ($type: String!) { name kind: __type(name: $type) { kind ...F } } fragment F on __Type { fields { name type { name } } }"
      const result = yield* run(schema, document, { type: "Query" }).pipe(Effect.provideService(Users, { name: "Ada" }))
      expect(result).toEqual({ data: { name: "Ada", kind: { kind: "OBJECT", fields: [{ name: "name", type: { name: "String" } }] } } })
    }))

  it.effect("cannot be changed by what the application does to its declaration later", () =>
    Effect.gen(function*() {
      const value = [1]
      const query: Record<string, Gql.Field<unknown>> = {
        a: Gql.field({ args: { x: Gql.withDefault(Gql.list(Gql.Int), value) }, output: Gql.Int, resolve: () => Effect.succeed(1) })
      }
      const compiled = yield* Gql.compile(Gql.schema({ query }))
      const read = Gql.execute(compiled, { document: `{ __type(name: "Query") { fields { name args { defaultValue } } } }` })
      const before = yield* read
      value.push(2)
      query["b"] = Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) })
      expect(yield* read).toEqual(before)
      expect(before).toEqual({ data: { __type: { fields: [{ name: "a", args: [{ defaultValue: "[1]" }] }] } } })
    }))

  it.effect.each<readonly [name: string]>([["__Type"], ["__Schema"], ["__TypeKind"]])("keeps its names for itself: %s", ([name]) =>
    Effect.gen(function*() {
      const Own = Gql.object(name, Schema.Struct({}), { a: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) })
      const Outer = Gql.object("Outer", Schema.Struct({}), { own: Gql.field({ output: Own, resolve: () => Effect.succeed({}) }) })
      const [direct, nested] = [Own, Outer].map((output) => Gql.schema({ query: { q: Gql.field({ output: output as typeof Outer, resolve: () => Effect.succeed({}) }) } }))
      for (const schema of [direct, nested]) {
        const { message } = yield* Effect.flip(Gql.compile(schema as Gql.SchemaDefinition<never>))
        expect(message).toBe(`${name}: "${name}" is reserved, because it starts with "__"`)
      }
    }))

  it.effect("give a default as a literal that its scalar reads as the same value", () =>
    Effect.gen(function*() {
      const Big = Gql.scalar("Big", { codec: Schema.BigIntFromString, literal: (value) => value.kind === "Int" ? value.text : undefined })
      const Amount = Gql.scalar("Amount", { codec: Schema.String, literal: (value) => value.kind === "Float" || value.kind === "String" ? value.text : undefined })
      const Color = Gql.scalar("Color", { codec: Schema.String, literal: (value) => value.kind === "Enum" ? value.name : undefined })
      const Decimal = Gql.scalar("Decimal", { codec: Schema.String, literal: (value) => value.kind === "Float" ? value.text : undefined })
      const args = {
        amount: Gql.withDefault(Amount, "1.50"),
        bigs: Gql.withDefault(Gql.list(Big), [42n, null, -(10n ** 30n)]),
        color: Gql.withDefault(Color, "RED"),
        decimal: Gql.withDefault(Decimal, "1.50")
      }
      const echo = Gql.field({ args, output: Gql.String, resolve: (_, { amount, bigs, color, decimal }) => Effect.succeed([amount, ...bigs ?? [], color, decimal].join(" ")) })
      const schema = Gql.schema({ query: { echo } })
      const { data } = yield* run(schema, `{ __type(name: "Query") { fields { args { name defaultValue } } } }`)
      expect(data).toEqual({ __type: { fields: [{ args: [
        { name: "amount", defaultValue: `"1.50"` },
        { name: "bigs", defaultValue: "[42, null, -1000000000000000000000000000000]" },
        { name: "color", defaultValue: "RED" },
        { name: "decimal", defaultValue: "1.50" }
      ] }] } })
      const written = `amount: "1.50", bigs: [42, null, -1000000000000000000000000000000], color: RED, decimal: 1.50`
      expect(yield* run(schema, `{ a: echo b: echo(${written}) }`)).toEqual({ data: { a: "1.50 42  -1000000000000000000000000000000 RED 1.50", b: "1.50 42  -1000000000000000000000000000000 RED 1.50" } })
    }))

  it.effect.each<readonly [name: string, literal: (value: Gql.Literal) => unknown]>([
    ["refuses it", () => undefined],
    ["reads another value", () => "other"],
    ["throws", () => { throw new Error("Not ready") }]
  ])("has no default that its scalar does not read back, because the function %s", ([, literal]) =>
    Effect.gen(function*() {
      const Odd = Gql.scalar("Odd", { codec: Schema.String, literal: literal as () => string })
      const field = Gql.field({ args: { odd: Gql.withDefault(Odd, "42s") }, output: Gql.Int, resolve: () => Effect.succeed(1) })
      const { message } = yield* Effect.flip(Gql.compile(Gql.schema({ query: { field } })))
      expect(message).toBe(`Query.field(odd:): has a default that the GraphQL language cannot express, because the scalar "Odd" does not read "42s" as the same value`)
    }))

  it.effect("has no default that its scalar reads as another value with the same JSON", () =>
    Effect.gen(function*() {
      const codec = Schema.String.pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.passthrough(), encode: SchemaGetter.transform((text: string) => text.toLowerCase()) }))
      const Loud = Gql.scalar("Loud", { codec, literal: (value) => value.kind === "String" ? value.text.toUpperCase() : undefined })
      const field = Gql.field({ args: { x: Gql.withDefault(Loud, "abc") }, output: Gql.Int, resolve: () => Effect.succeed(1) })
      const { message } = yield* Effect.flip(Gql.compile(Gql.schema({ query: { field } })))
      expect(message).toContain(`the scalar "Loud" does not read "abc" as the same value`)
    }))

  it.effect.each<readonly [name: string, grow: (part: Array<unknown>) => Array<unknown>]>([
    ["contains itself", (part) => {
      part.push(part)
      return part
    }],
    ["has a part in 2 ** 60 places", (part) => Array.from({ length: 60 }).reduce<Array<unknown>>((inner) => [inner, inner], part)]
  ])("has a default whose value %s", ([, grow]) =>
    Effect.gen(function*() {
      const Graph = Schema.declare((value): value is Array<unknown> => Array.isArray(value))
      const codec = Schema.String.pipe(Schema.decodeTo(Graph, { decode: SchemaGetter.transform((text: string) => grow([text])), encode: SchemaGetter.transform(() => "a") }))
      const Knot = Gql.scalar("Knot", { codec, literal: (value) => value.kind === "String" ? value.text : undefined })
      const field = Gql.field({ args: { x: Gql.withDefault(Knot, []) }, output: Gql.Int, resolve: () => Effect.succeed(1) })
      expect(yield* run(Gql.schema({ query: { field } }), `{ __type(name: "Query") { fields { args { defaultValue } } } }`)).toEqual({ data: { __type: { fields: [{ args: [{ defaultValue: `"a"` }] }] } } })
    }))

  it.effect("has a default whose value never equals another one", () =>
    Effect.gen(function*() {
      const Reader = Schema.declare((value): value is () => string => typeof value === "function")
      const codec = Schema.String.pipe(Schema.decodeTo(Reader, { decode: SchemaGetter.transform((text: string) => () => text), encode: SchemaGetter.transform((read) => read()) }))
      const Lazy = Gql.scalar("Lazy", { codec, literal: (value) => value.kind === "String" ? value.text : undefined })
      const field = Gql.field({ args: { x: Gql.withDefault(Lazy, () => "a") }, output: Gql.Int, resolve: () => Effect.succeed(1) })
      expect(yield* run(Gql.schema({ query: { field } }), `{ __type(name: "Query") { fields { args { defaultValue } } } }`)).toEqual({ data: { __type: { fields: [{ args: [{ defaultValue: `"a"` }] }] } } })
    }))

  it.effect("has a default of a scalar with its own literals that is deeper than calls can be", () =>
    Effect.gen(function*() {
      const depth = 5_000
      const nest = (open: string, close: string) => `${open.repeat(depth)}1${close.repeat(depth)}`
      for (const [text, written] of [[nest("[", "]"), nest("[", "]")], [nest(`{"a":`, "}"), nest("{ a: ", " }")]] as const) {
        const value = JSON.parse(text) as Schema.Json
        const seen: Array<string> = []
        const Data = Gql.scalar("Data", { codec: Schema.Json, literal: ({ kind }) => {
          seen.push(kind)
          return value
        } })
        const field = Gql.field({ args: { x: Gql.withDefault(Data, value) }, output: Gql.Int, resolve: () => Effect.succeed(1) })
        const { data } = yield* run(Gql.schema({ query: { field } }), `{ __type(name: "Query") { fields { args { defaultValue } } } }`)
        expect(data).toEqual({ __type: { fields: [{ args: [{ defaultValue: written }] }] } })
        expect(seen).toEqual([text.startsWith("[") ? "List" : "Object"])
      }
    }))

  it.effect("has only texts that a response can have", () =>
    Effect.gen(function*() {
      const field = Gql.field({ description: "\uD800", output: Gql.Int, resolve: () => Effect.succeed(1) })
      const { message } = yield* Effect.flip(Gql.compile(Gql.schema({ query: { field } })))
      expect(message).toBe("Query.field: has a description that is not valid Unicode")
    }))

  it.effect("refuses fragments that no operation uses, however deep they go together", () =>
    Effect.gen(function*() {
      const deep = Array.from({ length: 60 }, (_, index) => `fragment F${index} on __Schema { ${"... { ".repeat(45)}${index === 59 ? "description" : `...F${index + 1}`} ${"} ".repeat(45)}}`)
      const { errors = [] } = yield* run(Gql.schema({ query: { x: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) } }), `{ x } fragment A on Query { __schema { ...F0 } } ${deep.join(" ")}`)
      expect(errors[0]?.message).toBe(`No operation uses the fragment "A"`)
    }))

  it.effect.each<readonly [name: string, document: string, ...places: ReadonlyArray<string>]>([
    ["the arguments of fields", "{ __schema { types { fields { args { type { ofType { ofType { name } } } } } } } }"],
    ["lists beside each other", "{ __schema { types { fields { name } interfaces { name } enumValues { name } inputFields { name } } directives { args { name } locations } } }"],
    ["fields of an application with these names", "{ ...F } fragment F on Query { fields { fields { fields { fields { name } } } } }"],
    ["three lists", `{ a: __type(name: "Query") { fields { type { fields { type { fields { name } } } } } } }`, "1:3"],
    ["a list without fields", "{ __schema { directives { args { type { fields { args { name } } } } } } }", "1:3"],
    ["other lists", `{ ... { __type(name: "Query") { interfaces { possibleTypes { enumValues { name } inputFields { name } } } } } }`, "1:9"],
    ["lists in fragments", "{ ...Q } fragment Q on Query { __schema { queryType { ...A } } } fragment A on __Type { fields { type { ...B ...B } } } fragment B on __Type { ... { interfaces { fields { name } } } }", "1:32"]
  ])("limits lists inside each other, because types refer to each other: %s", ([, document, ...places]) =>
    Effect.gen(function*() {
      const Row = Schema.Struct({})
      const Nested: Gql.ObjectType<typeof Row.Type> = Gql.object("Nested", Row, () => ({ name: Gql.field({ output: Gql.String, resolve: () => Effect.succeed("x") }), fields: nested }))
      const nested = Gql.field({ output: Nested, resolve: () => Effect.succeed({}) })
      const { data, errors = [] } = yield* run(Gql.schema({ query: { fields: nested } }), document)
      expect(errors.map(({ locations = [] }) => locations.map(({ column, line }) => `${line}:${column}`).join(" "))).toEqual(places)
      for (const { message } of errors) expect(message).toMatch(/^"__(type|schema)" selects more than 2 lists inside each other/)
      expect(data === undefined).toBe(places.length > 0)
    }))
})

describe("introspection that is turned off", () => {
  const User = Gql.object("User", Schema.Struct({ id: Schema.String }), { id: Gql.property("id", Gql.ID) })
  const schema = Gql.schema({
    query: { user: Gql.field({ output: User, resolve: () => Effect.succeed({ id: "1" }) }) },
    subscription: { users: Gql.subscription({ output: User, subscribe: () => Effect.succeed(Stream.empty), resolve: () => Effect.succeed({ id: "1" }) }) }
  })

  it.effect.each<readonly [name: string, document: string, ...places: ReadonlyArray<readonly [field: string, column: number]>]>([
    ["a field", "{ user { id } __schema { description } }", ["__schema", 15]],
    ["an alias", `{ user: __type(name: "User") { name } }`, ["__type", 3]],
    ["a fragment", "{ ...F } fragment F on Query { __schema { description } }", ["__schema", 32]],
    ["a fragment inside a fragment, which is left out", "{ ... on Query { ... @include(if: false) { __schema { description } } } }", ["__schema", 44]],
    ["an operation that does not run", "query A { user { id } } query B { __schema { description } }", ["__schema", 35]],
    ["a document for a subscription", "subscription A { users { id } } query B { __schema { description } }", ["__schema", 43]],
    ["a field that has a directive", "{ user { id } __schema @include(if: true) { description } }", ["__schema", 15]],
    ["a variable", "query A($name: String!) { __type(name: $name) { name } }", ["__type", 27]],
    ["two fields", `{ __schema { description } __type(name: "User") { name } }`, ["__schema", 3], ["__type", 28]],
    // The rules for one field say nothing about what is inside, or about the argument that is not there.
    ["a field with other mistakes", "{ __type { nope fields { type { fields { type { fields { name } } } } } } }", ["__type", 3]]
  ])("refuses a document that asks for it with %s", ([, document, ...places]) =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(schema, { introspection: false })
      const errors = places.map(([field, column]) => ({
        message: `"${field}" is not available, because introspection is turned off`,
        locations: [{ line: 1, column }]
      }))

      const refused = yield* Effect.flip(Gql.prepare(compiled, { document, operationName: "A" }))
      expect({ phase: refused.phase, errors: refused.errors }).toEqual({ phase: "validate", errors })
      expect(yield* Gql.execute(compiled, { document, operationName: "A", variables: { name: "User" } })).toEqual({ errors })
      const started = yield* Effect.scoped(Gql.subscribe(compiled, { document, operationName: "A" }))
      expect(Result.isFailure(started) && started.failure).toEqual({ errors })
    }))

  it.effect("leaves `__typename`", () =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(schema, { introspection: false })
      expect(yield* Gql.execute(compiled, { document: "{ __typename user { __typename } }" })).toEqual({ data: { __typename: "Query", user: { __typename: "User" } } })
    }))

  it.effect.each([{}, { introspection: undefined }, { introspection: true }])("is a choice, and %j leaves it on", (options) =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(schema, options)
      expect(yield* Gql.execute(compiled, { document: `{ __type(name: "User") { name } }` })).toEqual({ data: { __type: { name: "User" } } })
    }))
})
