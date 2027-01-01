import { describe, expect, it } from "@effect/vitest"
import { Effect, Result, Schema } from "effect"
import * as Gql from "../../src/index.ts"
import { definition } from "../../src/internal/definition.ts"
import { parseDocument } from "../../src/internal/language/parser.ts"
import { makeLocator } from "../../src/internal/language/source.ts"
import { planOperation } from "../../src/internal/plan.ts"

const constant = (value: number) => Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(value) })
const User = Gql.object("User", Schema.Struct({ id: Schema.String }), { id: Gql.property("id", Gql.ID), a: constant(1), b: constant(2) })
const everywhere = ["QUERY", "FIELD", "FRAGMENT_DEFINITION", "FRAGMENT_SPREAD", "INLINE_FRAGMENT", "VARIABLE_DEFINITION"] as const
const Tag = Gql.directive("tag", { args: { name: Gql.nonNull(Gql.String), n: Gql.Int }, locations: everywhere, repeatable: true })
const Once = Gql.directive("once", { locations: everywhere })
const api = Gql.schema({
  query: {
    a: constant(1),
    b: constant(2),
    c: constant(3),
    user: Gql.field({ output: User, resolve: () => Effect.succeed({ id: "1" }) }),
    echo: Gql.field({ args: { n: Gql.Int }, output: Gql.Int, resolve: (_, { n }) => Effect.succeed(n ?? null) })
  },
  directives: [Tag, Once, Gql.directive("fieldOnly", { locations: ["FIELD"] })]
})
const execute = (document: string, variables: Gql.Variables = {}) => Effect.flatMap(Gql.compile(api), (schema) => Gql.execute(schema, { document, variables }))
const messages = (document: string) =>
  Effect.map(execute(document), ({ errors = [] }) => errors.map(({ locations = [], message }) => [...locations.map(({ column, line }) => `${line}:${column}`), message].join(" ")))

/** What a request for `a` gets when this argument is null and may not be. */
const nullFor = (argument: string, column: number) => ({ data: { a: null }, errors: [{ message: `Argument "${argument}" is required`, path: ["a"], locations: [{ line: 1, column }] }] })

describe("@skip and @include", () => {
  it.effect.each<readonly [document: string, json: string]>([
    ["{ a @skip(if: true) b @skip(if: false) }", `{"b":2}`],
    ["{ a @include(if: true) b @include(if: false) }", `{"a":1}`],
    ["{ a @skip(if: false) @include(if: true) b @skip(if: true) @include(if: true) c @include(if: false) @skip(if: false) }", `{"a":1}`],
    ["{ ... @skip(if: true) { a } ... @include(if: true) { b } ...F @skip(if: true) } fragment F on Query { c }", `{"b":2}`],
    // Leaving out one place leaves the other, also when a fragment is used again.
    ["{ ...F @skip(if: true) b ...F a @skip(if: true) } fragment F on Query { a c }", `{"b":2,"a":1,"c":3}`],
    ["{ user { a @skip(if: true) b } user { id } }", `{"user":{"b":2,"id":"1"}}`],
    ["{ a @skip(if: true) }", "{}"],
    ["{ user { a @skip(if: true) } }", `{"user":{}}`]
  ])("decide what is read: %s", ([document, json]) =>
    Effect.gen(function*() {
      expect(JSON.stringify(yield* execute(document))).toBe(`{"data":${json}}`)
    }))

  it.effect.each<readonly [place: string, document: string, whenTrue: object, whenFalse: object]>([
    ["in the operation", "query ($x: Boolean!) { a @skip(if: $x) b }", { b: 2 }, { a: 1, b: 2 }],
    ["below a field", "query ($x: Boolean!) { user { a @include(if: $x) b } }", { user: { a: 1, b: 2 } }, { user: { b: 2 } }],
    ["in a fragment", "query ($x: Boolean!) { ...F } fragment F on Query { ... { a @include(if: $x) b } }", { a: 1, b: 2 }, { b: 2 }]
  ])("read their variables for each request of an operation that is prepared once: %s", ([, document, whenTrue, whenFalse]) =>
    Effect.gen(function*() {
      const schema = yield* Gql.compile(api)
      const operation = yield* Gql.prepare(schema, { document })
      const run = (x: boolean) => Gql.execute(schema, { operation, variables: { x } })
      for (let round = 0; round < 2; round++) {
        expect(yield* run(true)).toEqual({ data: whenTrue })
        expect(yield* run(false)).toEqual({ data: whenFalse })
      }
    }))

  it.effect("are looked up once for a selection in a fragment, and not for each place that uses it", () =>
    Effect.gen(function*() {
      const { directives, types } = (yield* Gql.compile(api))[definition]
      const document = `{ ${Array.from({ length: 100 }, (_, index) => `u${index}: user { ...F }`).join(" ")} } fragment F on User { a @tag(name: "x") }`
      const parsed = parseDocument(document, { bytes: 10_000, tokens: 10_000, depth: 64, errors: 100, selections: 10_000 })
      if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
      const [operation] = parsed.success.operations
      const [fragment] = parsed.success.fragments
      const [selection] = fragment?.selectionSet.selections ?? []
      if (operation === undefined || fragment === undefined || selection === undefined) throw new Error("There is no selection")
      let reads = 0
      const counted = { ...selection, get directives() {
        reads++
        return selection.directives
      } }
      const fragments = new Map([["F", { ...fragment, selectionSet: { ...fragment.selectionSet, selections: [counted] } }]])
      const { bind } = planOperation(operation, fragments, { directives, types }, makeLocator(document))
      expect(bind(new Map(), { left: 0 }).map(({ selections }) => selections?.("User").length)).toEqual(Array.from({ length: 100 }, () => 1))
      expect(reads).toBe(1)
    }))

  it.effect("take a variable with a default, but not null", () =>
    Effect.gen(function*() {
      const document = "query ($x: Boolean = true) { a @skip(if: $x) b @include(if: $x) }"
      expect(yield* execute(document)).toEqual({ data: { b: 2 } })
      expect(yield* execute(document, { x: false })).toEqual({ data: { a: 1 } })
      expect(yield* execute(document, { x: null })).toEqual({ data: null, errors: [{ message: `The argument "if" of "@skip" may not be null`, locations: [{ line: 1, column: 42 }] }] })
    }))

  it.effect("give an error for the object whose fields a null decides about, and only when it is there", () =>
    Effect.gen(function*() {
      const calls: Array<string> = []
      const Item: Gql.ObjectType<object> = Gql.object("Item", Schema.Struct({}), () => ({
        n: Gql.field({ output: Gql.Int, resolve: () => Effect.sync(() => calls.push("n")) }),
        item: Gql.field({ output: Item, resolve: () => Effect.succeed({}) })
      }))
      const schema = yield* Gql.compile(Gql.schema({ query: {
        items: Gql.field({ output: Gql.list(Item), resolve: () => Effect.succeed([{}, null]) }),
        nothing: Gql.field({ output: Item, resolve: () => Effect.succeed(null) })
      } }))
      const run = (selections: string) => Gql.execute(schema, { document: `query ($x: Boolean = true) { ${selections} }`, variables: { x: null } })
      const message = `The argument "if" of "@include" may not be null`

      expect(yield* run("items { n item { n ... @include(if: $x) { n } } }")).toEqual({
        data: { items: [{ n: 1, item: null }, null] },
        errors: [{ message, path: ["items", 0, "item"], locations: [{ line: 1, column: 66 }] }]
      })
      expect(calls).toEqual(["n"])
      // Nobody asks for the value of a condition below something that is left out or null.
      expect(yield* run("nothing { n @include(if: $x) } items @skip(if: true) { n @include(if: $x) }")).toEqual({ data: { nothing: null } })
      expect(yield* run("items { n k: n @include(if: $x) @skip(if: true) }")).toEqual({ data: { items: [{ n: 2 }, null] } })
    }))

  it.effect("are not the only ones that refuse null from a variable: those of the application do too", () =>
    Effect.gen(function*() {
      const In = Gql.input("In", { n: Gql.nonNull(Gql.Int) })
      const Takes = Gql.directive("takes", { args: { n: Gql.withDefault(Gql.nonNull(Gql.Int), 1), in: In }, locations: ["FIELD"] })
      const schema = yield* Gql.compile(Gql.schema({ query: { a: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) }, directives: [Takes] }))
      const run = (args: string, type: string) => Gql.execute(schema, { document: `query ($n: ${type}) { a @takes(${args}) }`, variables: { n: null } })
      // Section 5.8.5 of the specification asks for this error.
      expect(yield* run("n: $n", "Int = 1")).toEqual(nullFor("@takes(n:)", 35))
      expect(yield* run("in: { n: $n }", "Int = 1")).toEqual(nullFor("@takes(in:).n", 41))
      // What does not depend on the value is checked before anything runs.
      expect(yield* run("in: { n: $n }", "Int")).toEqual({ errors: [expect.objectContaining({ message: expect.stringContaining("$n") as string })] })
    }))

  it.effect("start no resolver for what is left out", () =>
    Effect.gen(function*() {
      const calls: Array<string> = []
      const field = (name: string) => Gql.field({ output: Gql.Int, resolve: () => Effect.sync(() => calls.push(name)) })
      const schema = yield* Gql.compile(Gql.schema({ query: { a: field("a"), b: field("b") } }))
      yield* Gql.execute(schema, { document: "query ($x: Boolean!) { a @skip(if: $x) b @include(if: $x) }", variables: { x: true } })
      expect(calls).toEqual(["b"])
    }))
})

describe("directives in a document", () => {
  it.effect("can be at every place that they are for, and change nothing", () =>
    Effect.gen(function*() {
      const tag = `@tag(name: "x") @tag(name: "y", n: 1) @once`
      const document = `query A($n: Int = 5 ${tag}) ${tag} { a ${tag} ... ${tag} { b } ...F ${tag} } fragment F on Query ${tag} { echo(n: $n) }`
      expect(yield* execute(document)).toEqual({ data: { a: 1, b: 2, echo: 5 } })
    }))

  it.effect("use variables like fields do", () =>
    Effect.gen(function*() {
      const used = `query ($n: Int, $s: String!) @tag(name: $s) { a @tag(name: "x", n: $n) }`
      expect(yield* execute(used, { s: "x" })).toEqual({ data: { a: 1 } })
      expect(yield* messages("{ a @tag(name: $x) ...F @skip(if: $y) } fragment F on Query @tag(name: $z) { b }")).toEqual([
        `1:16 The operation does not define the variable "$x"`,
        `1:35 The operation does not define the variable "$y"`,
        `1:72 The operation does not define the variable "$z"`
      ])
      expect(yield* messages("query ($x: Int!) { a @skip(if: $x) }")).toEqual([`1:8 1:32 The variable "$x" of type "Int!" cannot be used where "Boolean!" is expected`])
      expect(yield* messages("query ($x: Boolean) { a @skip(if: $x) }")).toEqual([`1:8 1:35 The variable "$x" of type "Boolean" cannot be used where "Boolean!" is expected`])
    }))

  it.effect.each<readonly [document: string, ...errors: ReadonlyArray<string>]>([
    ["{ a @missing b @missing @missing }", `1:5 The schema has no directive "@missing"`, `1:16 The schema has no directive "@missing"`, `1:25 The schema has no directive "@missing"`],
    ["query @missing { ... @missing { a } ...F @missing } fragment F on Query @missing { a }",
      `1:73 The schema has no directive "@missing"`, `1:7 The schema has no directive "@missing"`, `1:22 The schema has no directive "@missing"`, `1:42 The schema has no directive "@missing"`],
    ["query ($n: Int @missing) { echo(n: $n) }", `1:16 The schema has no directive "@missing"`],
    ["query @skip(if: true) { a }", `1:7 The directive "@skip" cannot be used here, because it is not for QUERY`],
    ["{ ... @fieldOnly { a } }", `1:7 The directive "@fieldOnly" cannot be used here, because it is not for INLINE_FRAGMENT`],
    ["{ ...F @fieldOnly } fragment F on Query { a }", `1:8 The directive "@fieldOnly" cannot be used here, because it is not for FRAGMENT_SPREAD`],
    ["{ ...F } fragment F on Query @fieldOnly { a }", `1:30 The directive "@fieldOnly" cannot be used here, because it is not for FRAGMENT_DEFINITION`],
    ["query ($n: Int @fieldOnly) { echo(n: $n) }", `1:16 The directive "@fieldOnly" cannot be used here, because it is not for VARIABLE_DEFINITION`],
    ["{ a @deprecated }", `1:5 The directive "@deprecated" cannot be used here, because it is not for FIELD`],
    ["{ a @skip(if: true) @skip(if: false) }", `1:5 1:21 There is more than one "@skip" here, and that directive is not repeatable`],
    // Another place with the same directive is no repetition.
    ["{ a @once a @once }"],
    ["{ a @skip }", `1:5 "@skip" needs the argument "if" of type "Boolean!"`],
    [`{ a @skip(if: "x") }`, `1:15 This is not a valid value of type "Boolean!"`],
    ["{ a @skip(if: null) }", `1:15 A value of type "Boolean!" cannot be null`],
    ["{ a @once(x: 1) }", `1:11 "@once" has no argument "x"`],
    [`{ a @tag(name: "a", name: "b") }`, `1:10 1:21 "@tag" has more than one argument "name"`],
    [`query ($n: Int @tag(name: {a: 1, a: 2})) { echo(n: $n) }`, `1:28 1:34 An input object has more than one field "a"`, `1:27 This is not a valid value of type "String!"`],
    // A fragment on an unknown type still has its directives checked.
    ["{ ...F } fragment F on Missing @missing { a }", `1:32 The schema has no directive "@missing"`, `1:24 The schema has no type "Missing"`]
  ])("follow the rules: %s", ([document, ...errors]) =>
    Effect.gen(function*() {
      expect((yield* messages(document)).toSorted()).toEqual(errors.toSorted())
    }))
})

type Annotated = { readonly appliedDirectives?: ReadonlyArray<Gql.AppliedDirective<never>>; readonly deprecated?: string; readonly description?: string }
const Any = Schema.Struct({})
const schemaLocations = [
  "SCHEMA", "SCALAR", "OBJECT", "FIELD_DEFINITION", "ARGUMENT_DEFINITION", "INTERFACE", "UNION", "ENUM", "ENUM_VALUE", "INPUT_OBJECT", "INPUT_FIELD_DEFINITION", "DIRECTIVE_DEFINITION"
] as const

/** A schema with `annotations` at one location. TypeScript cannot follow which one. */
const at = (location: typeof schemaLocations[number], annotations: Annotated): Gql.SchemaDefinition<never> => {
  const here = (other: typeof schemaLocations[number]) => other === location ? annotations as {} : {}
  const S = Gql.scalar("S", { codec: Schema.String, ...here("SCALAR") })
  const E = Gql.enum("E", { A: 1, B: 2 }, { ...here("ENUM"), values: { A: here("ENUM_VALUE") } })
  const In = Gql.input("In", { x: Gql.annotate(Gql.Int, here("INPUT_FIELD_DEFINITION")) }, here("INPUT_OBJECT"))
  const I = Gql.interface("I", { f: Gql.signature({ output: E }) }, here("INTERFACE"))
  const O = Gql.object("O", Any, { f: Gql.field({ output: E, resolve: () => Effect.succeed(null) }) }, { implements: [I], ...here("OBJECT") })
  const U = Gql.union("U", [O], here("UNION"))
  return Gql.schema({
    query: {
      q: Gql.field({ args: { a: Gql.annotate(In, here("ARGUMENT_DEFINITION")), s: S }, output: U, resolve: () => Effect.succeed(null), ...here("FIELD_DEFINITION") })
    },
    directives: [Gql.directive("d", { locations: ["FIELD"], ...here("DIRECTIVE_DEFINITION") })],
    ...here("SCHEMA")
  })
}
const places: Readonly<Record<typeof schemaLocations[number], string>> = {
  SCHEMA: "schema", SCALAR: "S", OBJECT: "O", FIELD_DEFINITION: "Query.q", ARGUMENT_DEFINITION: "Query.q(a:)", INTERFACE: "I", UNION: "U", ENUM: "E", ENUM_VALUE: "E.A",
  INPUT_OBJECT: "In", INPUT_FIELD_DEFINITION: "In.x", DIRECTIVE_DEFINITION: "@d"
}
const problems = <R>(schema: Gql.SchemaDefinition<R>) =>
  Gql.compile(schema).pipe(Effect.match({ onFailure: ({ message }) => message.split("\n"), onSuccess: () => [] }))
const query = { q: constant(1) }

describe("directives in a schema", () => {
  it.effect("read their arguments like a default, and refuse what cannot be read", () =>
    Effect.gen(function*() {
      const Owner = Gql.directive("owner", { args: { team: Gql.nonNull(Gql.String) }, locations: ["FIELD_DEFINITION"] })
      const compile = (args: { readonly team: string }) =>
        Gql.compile(Gql.schema({ query: { a: Gql.field({ appliedDirectives: [Gql.apply(Owner, args)], output: Gql.Int, resolve: () => Effect.succeed(1) }) } }))
      class Team {
        get team() {
          return "accounts"
        }
      }
      const { types } = (yield* compile(new Team()))[definition]
      const planned = types.get("Query")
      expect(planned?.kind === "Object" && planned.fields.get("a")?.annotations?.applied).toEqual([{ name: "owner", args: new Map([["team", '"accounts"']]) }])
      const refused = yield* Effect.flip(compile({ get team(): string {
        throw new Error("Not ready")
      } }))
      expect(refused.message).toBe(`Query.a: gives "@owner" arguments that cannot be read`)
    }))

  it.effect.each(schemaLocations.map((location) => [location] as const))("deprecate only what the specification allows: %s", ([location]) =>
    Effect.gen(function*() {
      const mayBe = ["FIELD_DEFINITION", "ARGUMENT_DEFINITION", "INPUT_FIELD_DEFINITION", "ENUM_VALUE", "DIRECTIVE_DEFINITION"].includes(location)
      expect(yield* problems(at(location, { deprecated: "Old" }))).toEqual(mayBe ? [] : [`${places[location]}: cannot be deprecated, because "@deprecated" is not for ${location}`])
    }))

  it.effect.each(schemaLocations.map((location) => [location] as const))("can be at %s when they are for it, and nowhere else", ([location]) =>
    Effect.gen(function*() {
      const path = places[location]
      const For = Gql.directive("for", { args: { n: Gql.nonNull(Gql.Int) }, locations: [location] })
      const Not = Gql.directive("not", { locations: schemaLocations.filter((other) => other !== location) })
      expect(yield* problems(at(location, { appliedDirectives: [Gql.apply(For, { n: 1 })] }))).toEqual([])
      expect(yield* problems(at(location, { appliedDirectives: [Gql.apply(Not)] }))).toEqual([`${path}: cannot have "@not", because that directive is not for ${location}`])
      expect(yield* problems(at(location, { appliedDirectives: [Gql.apply(For, { n: 1 }), Gql.apply(For, { n: 1 })] }))).toEqual([`${path}: has "@for" more than once, and that directive is not repeatable`])
    }))

  it.effect("keep their arguments as clients would send them, and their order", () =>
    Effect.gen(function*() {
      const Color = Gql.enum("Color", { RED: "#f00" })
      const Paint = Gql.directive("paint", { args: { color: Gql.nonNull(Color), by: Gql.withDefault(Gql.Int, 1) }, locations: ["OBJECT"], repeatable: true })
      const Note = Gql.directive("note", { locations: ["OBJECT"] })
      const O = Gql.object("O", Any, { id: constant(1) }, { description: "An object", appliedDirectives: [Gql.apply(Paint, { color: "#f00" }), Gql.apply(Note), Gql.apply(Paint, { color: "#f00", by: null })] })
      const { directives, types } = (yield* Gql.compile(Gql.schema({ query: { o: Gql.field({ output: O, resolve: () => Effect.succeed({}) }) } })))[definition]
      expect(types.get("O")?.annotations).toEqual({
        description: "An object",
        applied: [{ name: "paint", args: new Map([["color", "RED"]]) }, { name: "note", args: new Map() }, { name: "paint", args: new Map([["color", "RED"], ["by", "null"]]) }]
      })
      expect([...directives.keys()]).toEqual(["paint", "note", "skip", "include", "deprecated", "specifiedBy", "oneOf"])
    }))

  const Loop: Gql.DirectiveType<"ARGUMENT_DEFINITION"> = Gql.directive("loop", () => ({
    args: { x: Gql.annotate(Gql.Int, { appliedDirectives: [Gql.apply(Loop)] }) }, locations: ["ARGUMENT_DEFINITION"]
  }))
  const Self: Gql.DirectiveType<"DIRECTIVE_DEFINITION"> = Gql.directive("self", () => ({ locations: ["DIRECTIVE_DEFINITION"], appliedDirectives: [Gql.apply(Self)] }))
  const One: Gql.DirectiveType<"DIRECTIVE_DEFINITION"> = Gql.directive("one", () => ({ locations: ["DIRECTIVE_DEFINITION"], appliedDirectives: [Gql.apply(Two)] }))
  const Two: Gql.DirectiveType<"DIRECTIVE_DEFINITION"> = Gql.directive("two", { locations: ["DIRECTIVE_DEFINITION"], appliedDirectives: [Gql.apply(One)] })
  const ByInput: Gql.DirectiveType<"INPUT_FIELD_DEFINITION"> = Gql.directive("byInput", () => ({ args: { x: Outer }, locations: ["INPUT_FIELD_DEFINITION"] }))
  const Inner = Gql.input("Inner", { x: Gql.annotate(Gql.Int, { appliedDirectives: [Gql.apply(ByInput)] }) })
  const Outer = Gql.input("Outer", { inner: Gql.list(Inner) })
  const ByEnum: Gql.DirectiveType<"ENUM_VALUE"> = Gql.directive("byEnum", () => ({
    args: { x: Gql.enum("Letter", { A: 1 }, { values: { A: { appliedDirectives: [Gql.apply(ByEnum)] } } }) }, locations: ["ENUM_VALUE"]
  }))
  const ByScalar: Gql.DirectiveType<"SCALAR"> = Gql.directive("byScalar", () => ({
    args: { x: Gql.scalar("Loose", { codec: Schema.String, appliedDirectives: [Gql.apply(ByScalar)] }) }, locations: ["SCALAR"]
  }))
  const loops = "refers to itself, through a directive or the type of an argument"
  it.effect.each<readonly [name: string, directive: Gql.DirectiveType<never>, ...problems: ReadonlyArray<string>]>([
    ["on its own argument", Loop, `@loop: ${loops}`],
    ["on itself", Self, `@self: ${loops}`],
    ["by another directive", One, `@one: ${loops}`, `@two: ${loops}`],
    ["by a field of an input object", ByInput, `@byInput: ${loops}`],
    ["by a value of an enum", ByEnum, `@byEnum: ${loops}`],
    ["by a scalar", ByScalar, `@byScalar: ${loops}`],
    ["not, when it only leads to another", Gql.directive("fine", { args: { x: Outer }, locations: ["FIELD"] }), `@byInput: ${loops}`]
  ])("cannot refer to themselves: %s", ([, declared, ...expected]) =>
    Effect.gen(function*() {
      expect(yield* problems(Gql.schema({ query, directives: [declared] }))).toEqual(expected)
    }))

  const readingLocation = (location: () => unknown) => Gql.schema({ query, directives: [Gql.directive("x", { locations: Object.defineProperty([""], 0, { get: location, enumerable: true }) as unknown as ["FIELD"] })] })
  it.effect("have the locations that compilation checked", () =>
    Effect.gen(function*() {
      expect(yield* problems(readingLocation(() => {
        throw new Error("unavailable")
      }))).toEqual([expect.stringMatching(/^@x: its options cannot be read: .*unavailable/)])
      let reads = 0
      yield* Gql.compile(readingLocation(() => ++reads === 1 ? "FIELD" : "QUERY"))
      expect(reads).toBe(1)
    }))

  const Needs = Gql.directive("needs", { args: { n: Gql.nonNull(Gql.Int), m: Gql.withDefault(Gql.nonNull(Gql.Int), 1) }, locations: ["SCHEMA"] })
  const applying = (args: unknown) => Gql.schema({ query, appliedDirectives: [Gql.apply(Needs, args as { readonly n: number })] })
  const only = (options: unknown, name = "x") => Gql.schema({ query, directives: [Gql.directive(name, options as { readonly locations: ["FIELD"] })] })
  it.effect.each<readonly [name: string, schema: Gql.SchemaDefinition<never>, ...problems: ReadonlyArray<string>]>([
    ["a missing argument", applying({}), `schema: does not give "@needs" the argument "n", which is required`],
    ["an unknown argument", applying({ n: 1, o: 1 }), `schema: gives "@needs" the argument "o", which it does not have`],
    ["a wrong argument", applying({ n: "1" }), `schema: gives the argument "@needs(n:)" a value that is not a valid Int!`],
    ["a null for a required argument", applying({ n: 1, m: null }), `schema: gives the argument "@needs(m:)" a value that is not a valid Int!`],
    ["an undefined argument", applying({ n: undefined, m: undefined }), `schema: does not give "@needs" the argument "n", which is required`],
    ["no locations", only({ locations: [] }), "@x: has no locations"],
    ["options without locations", only({}), "@x: has no locations"],
    ["an unknown location", only({ locations: ["FIELDS"] }), `@x: has the location "FIELDS", which does not exist`],
    ["a location twice, which the specification allows", only({ locations: ["FIELD", "FIELD"] })],
    ["a reserved name", only({ locations: ["FIELD"] }, "__x"), `@__x: "__x" is reserved, because it starts with "__"`],
    ["a wrong name", only({ locations: ["FIELD"] }, "@x"), `@@x: "@x" is not a valid name`],
    ["the name of a built-in directive", only({ locations: ["FIELD"] }, "skip"), "@skip: has the name of a built-in directive"],
    ["a reserved name for an argument", only({ locations: ["FIELD"], args: { __a: Gql.Int } }), `@x(__a:): "__a" is reserved, because it starts with "__"`],
    ["an argument with the name of the prototype", only({ locations: ["FIELD"], args: { __proto__: Gql.nonNull(Gql.Int) } }), `@x(__proto__:): "__proto__" is reserved, because it starts with "__"`],
    ["an argument that is not of an input type", only({ locations: ["FIELD"], args: { a: User } }), "@x(a:): is not an input type"],
    ["options that cannot be read", only(() => {
      throw new Error("Not ready")
    }), "@x: its options cannot be read: Error: Not ready"],
    ["two directives with one name", Gql.schema({ query, directives: [Needs, Gql.directive("needs", { locations: ["FIELD"] })] }), `directives[1]: refers to a second directive with the name "@needs"`],
    ["something that is not a directive", Gql.schema({ query, directives: [User as unknown as typeof Needs] }), "directives[0]: is not a directive"],
    ["something else than an applied directive", Gql.schema({ query, appliedDirectives: [Needs as unknown as Gql.AppliedDirective<"SCHEMA">, undefined as unknown as Gql.AppliedDirective<"SCHEMA">] }),
      "schema: applies something that is not a directive", "schema: applies something that is not a directive"]
  ])("are checked: %s", ([, schema, ...expected]) =>
    Effect.gen(function*() {
      expect(yield* problems(schema)).toEqual(expected)
    }))
})

const takes = (type: Gql.ArgumentType<unknown>) => Gql.schema({ query: { q: Gql.field({ args: { a: type }, output: Gql.Int, resolve: () => Effect.succeed(1) }) } })

describe("deprecation and descriptions", () => {
  const old = { deprecated: "Use new" }
  it.effect("have to be text", () =>
    Effect.gen(function*() {
      const output = Gql.scalar("S", { codec: Schema.String, specifiedBy: 1 as unknown as string })
      const q = Gql.field({ description: null as unknown as string, deprecated: {} as string, output, resolve: () => Effect.succeed("") })
      expect(yield* problems(Gql.schema({ query: { q } }))).toEqual([
        `Query.q: has a description that is not a string`,
        `Query.q: has a deprecation reason that is not a string`,
        `S: has a URL that is not a string`
      ])
    }))

  it.effect("are kept for every part that can have them", () =>
    Effect.gen(function*() {
      const annotations = { description: "Text", deprecated: "Old" }
      for (const location of ["FIELD_DEFINITION", "ARGUMENT_DEFINITION", "INPUT_FIELD_DEFINITION", "ENUM_VALUE", "DIRECTIVE_DEFINITION"] as const) {
        const { directives, types } = (yield* Gql.compile(at(location, annotations)))[definition]
        const [queryType, input, letters] = [types.get("Query"), types.get("In"), types.get("E")]
        const field = queryType?.kind === "Object" ? queryType.fields.get("q") : undefined
        const found = {
          FIELD_DEFINITION: field?.annotations,
          ARGUMENT_DEFINITION: field?.args.get("a")?.annotations,
          INPUT_FIELD_DEFINITION: input?.kind === "InputObject" ? input.fields.get("x")?.annotations : undefined,
          ENUM_VALUE: letters?.kind === "Enum" ? letters.valueAnnotations.get("A") : undefined,
          DIRECTIVE_DEFINITION: directives.get("d")?.annotations
        }
        expect(found[location]).toEqual({ ...annotations, applied: [] })
        expect(Object.values(found).filter((other) => other?.deprecated !== undefined)).toHaveLength(1)
      }
    }))

  const Base: Gql.InterfaceType<"Base"> = Gql.interface("Base", { f: Gql.signature({ output: Gql.Int }), g: Gql.signature({ output: Gql.Int, ...old }) })
  const implementing = (options: { readonly deprecated?: string }) =>
    Gql.schema({ query, types: [Gql.object("A", Any, { f: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1), ...options }), g: constant(1) }, { implements: [Base] })] })
  it.effect.each<readonly [name: string, schema: Gql.SchemaDefinition<never>, ...problems: ReadonlyArray<string>]>([
    ["an optional argument", takes(Gql.annotate(Gql.Int, old))],
    ["an argument with a default", takes(Gql.annotate(Gql.withDefault(Gql.nonNull(Gql.Int), 1), old))],
    ["a required argument", takes(Gql.annotate(Gql.nonNull(Gql.Int), old)), "Query.q(a:): cannot be deprecated, because a client has to give it"],
    ["a required field of an input object", takes(Gql.input("In", { x: Gql.annotate(Gql.nonNull(Gql.Int), old) })), "In.x: cannot be deprecated, because a client has to give it"],
    ["a field of a OneOf input object", takes(Gql.oneOf("In", { x: Gql.annotate(Gql.Int, old), y: Gql.Int }))],
    ["an annotated default of a OneOf input object", takes(Gql.oneOf("In", { x: Gql.annotate(Gql.withDefault(Gql.Int, 1), old) as unknown as typeof Gql.Int })), "In.x: cannot have a default, because only one field of a OneOf input object is given"],
    ["a field that its interface does not deprecate", implementing(old), `A.f: is deprecated, and "Base.f" is not`],
    ["a field that only its interface deprecates", implementing({})],
    ["a value that the enum does not have", takes(Gql.enum("E", { A: 1 }, { values: { B: old } as {} })), "E.B: is described, but it is not a value of the enum"]
  ])("are checked: %s", ([, schema, ...expected]) =>
    Effect.gen(function*() {
      expect(yield* problems(schema)).toEqual(expected)
    }))

  it.effect("change nothing for an argument that has them", () =>
    Effect.gen(function*() {
      const field = Gql.field({
        args: { a: Gql.annotate(Gql.withDefault(Gql.Int, 7), old), b: Gql.annotate(Gql.nonNull(Gql.Int), { description: "b" }) },
        output: Gql.String,
        resolve: (_, { a, b }) => Effect.succeed(JSON.stringify([a, b]))
      })
      expect(yield* Gql.execute(yield* Gql.compile(Gql.schema({ query: { field } })), { document: "{ field(b: 1) }" })).toEqual({ data: { field: "[7,1]" } })
    }))
})
