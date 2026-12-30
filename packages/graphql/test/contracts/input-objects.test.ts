import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema, SchemaGetter } from "effect"
import * as Gql from "../../src/index.ts"
import { definition } from "../../src/internal/definition.ts"
import { findDefaultCycles, findUnbuildable } from "../../src/internal/input-cycles.ts"
import type { ArgumentPlan, InputObjectPlan } from "../../src/internal/registry.ts"

const { ID, input, Int, list, nonNull, oneOf, String, withDefault } = Gql

/** A field that returns the arguments it received. */
const echo = (args: Gql.Arguments) =>
  Gql.field({ args, output: nonNull(String), resolve: (_, received) => Effect.succeed(JSON.stringify(received)) })
const compile = (args: Gql.Arguments, options?: Gql.CompileOptions) => Gql.compile(Gql.schema({ query: { echo: echo(args) } }), options)

/** Input objects of which each contains the next one, in the field `next`. */
const objects = (levels: number) => Array.from({ length: levels }).reduce<object>((next) => ({ next }), {})

/** What the field `echo` received, or the errors as `line:column message`. */
const received = (args: Gql.Arguments, document: string, variables?: Gql.Variables, options?: Gql.CompileOptions) =>
  Effect.gen(function*() {
    const { data, errors } = yield* Gql.execute(yield* compile(args, options), { document, variables })
    if (errors === undefined) return JSON.parse(`${data?.["echo"]}`) as unknown
    return errors.map(({ locations = [], message }) => [...locations.map(({ column, line }) => `${line}:${column}`), message].join(" "))
  })
const problems = (args: Gql.Arguments) => Effect.map(Effect.flip(compile(args)), ({ message }) => message.split("\n"))

type Filter = { readonly text?: string | null; readonly min: number | null; readonly tags?: ReadonlyArray<string> | null; readonly id: string; readonly and?: ReadonlyArray<Filter> | null }
const Filter: Gql.InputObjectType<Filter> = input("Filter", () => ({
  text: String,
  min: withDefault(Int, 3),
  tags: list(nonNull(String)),
  id: nonNull(ID),
  and: list(nonNull(Filter))
}))
const Pick = oneOf("Pick", { id: ID, filter: Filter, number: Int })
const args = { by: Filter, pick: Pick }

const nested = (levels: number): unknown => {
  let value: unknown = { id: 1 }
  for (let level = 1; level < levels; level++) value = { id: 1, and: value }
  return value
}

const named = (name: string) => input(name, { n: Int })[definition]

describe("an input object", () => {
  it.effect.each<readonly [document: string, variables: Gql.Variables, expected: unknown]>([
    ["{ echo(by: {id: 1}) }", {}, { by: { min: 3, id: "1" } }],
    [`{ echo(by: {and: [{id: "b", min: 5}], tags: "t", text: null, min: null, id: "a"}) }`, {}, {
      by: { text: null, min: null, tags: ["t"], id: "a", and: [{ min: 5, id: "b" }] }
    }],
    ["{ echo(by: {id: 1, and: {id: 2}}) }", {}, { by: { min: 3, id: "1", and: [{ min: 3, id: "2" }] } }],
    ["query ($by: Filter) { echo(by: $by) }", { by: { id: 7, and: [{ id: "x", text: "y" }] } }, { by: { min: 3, id: "7", and: [{ text: "y", min: 3, id: "x" }] } }],
    // Code can give undefined, which JSON cannot have. It counts as left out.
    ["query ($by: Filter) { echo(by: $by) }", { by: { id: 7, min: undefined, text: undefined } }, { by: { min: 3, id: "7" } }],
    ["query ($by: Filter = {id: 7}) { echo(by: $by) }", {}, { by: { min: 3, id: "7" } }],
    ["query ($by: Filter = {id: 7}) { echo(by: $by) }", { by: null }, { by: null }],
    ["query ($id: ID!, $text: String, $min: Int, $f: Filter!) { echo(by: {id: $id, text: $text, min: $min, and: [$f]}) }", { id: "a", f: { id: 1 } }, {
      by: { min: 3, id: "a", and: [{ min: 3, id: "1" }] }
    }],
    ["query ($text: String, $min: Int) { echo(by: {id: 1, text: $text, min: $min}) }", { text: null, min: null }, { by: { text: null, min: null, id: "1" } }],
    ["query ($id: ID = 9) { echo(by: {id: $id}) }", {}, { by: { min: 3, id: "9" } }],
    ["query ($id: ID = 9) { echo(by: {id: $id}) }", { id: null }, [`1:37 Argument "by.id" is required`]]
  ])("reaches the resolver: %s with %o", ([document, variables, expected]) =>
    Effect.gen(function*() {
      expect(yield* received(args, document, variables)).toEqual(expected)
    }))

  it.effect.each<readonly [literal: string, ...errors: ReadonlyArray<string>]>([
    ["{}", `1:12 "Filter" needs the field "id" of type "ID!"`],
    ["{id: 1, extra: 1}", `1:20 The input object "Filter" has no field "extra"`],
    ["{id: null}", `1:17 A value of type "ID!" cannot be null`],
    ["{id: 1, min: \"3\"}", `1:25 This is not a valid value of type "Int"`],
    ["{id: 1, id: 2}", `1:13 1:20 An input object has more than one field "id"`],
    ["{id: 1, and: [{id: 2}, {text: 1}]}", `1:35 "Filter" needs the field "id" of type "ID!"`, `1:42 This is not a valid value of type "String"`],
    ["{id: 1, and: [null]}", `1:26 A value of type "Filter!" cannot be null`],
    ["\"abc\"", `1:12 This is not a valid value of type "Filter"`],
    ["[{id: 1}]", `1:12 This is not a valid value of type "Filter"`],
    ["{id: 1, text: $nope}", `1:26 The operation does not define the variable "$nope"`]
  ])("is refused before anything runs: %s", ([literal, ...errors]) =>
    Effect.gen(function*() {
      expect(((yield* received(args, `{ echo(by: ${literal}) }`)) as ReadonlyArray<string>).toSorted()).toEqual(errors.toSorted())
    }))

  it.effect.each<readonly [value: unknown, error: string]>([
    ["abc", `Variable "$by" is not a valid Filter`],
    [[{ id: 1 }], `Variable "$by" is not a valid Filter`],
    [{}, `Variable "$by.id" is required`],
    [{ id: undefined }, `Variable "$by.id" is required`],
    [{ id: null }, `Variable "$by.id" is required`],
    [new Date(0), `Variable "$by" is not a valid Filter`],
    [new Map([["id", 1]]), `Variable "$by" is not a valid Filter`],
    [{ id: 1, extra: "private" }, `Variable "$by.extra" is not a field of Filter`],
    // Such a name cannot look like the path of a field, or start a new line.
    [{ id: 1, "and.id": 1 }, `Variable "$by["and.id"]" is not a field of Filter`],
    [{ id: 1, "a\"\nb": 1 }, `Variable "$by["a\\"\\nb"]" is not a field of Filter`],
    [JSON.parse(`{"id": 1, "__proto__": 1}`), `Variable "$by.__proto__" is not a field of Filter`],
    [{ id: 1, constructor: 1 }, `Variable "$by.constructor" is not a field of Filter`],
    [{ id: 1, and: [{ id: 2 }, { id: 3, and: { id: 4, min: "private" } }] }, `Variable "$by.and[1].and.min" is not a valid Int`]
  ])("is refused as a variable, with the place and without the value: %o", ([by, error]) =>
    Effect.gen(function*() {
      expect(yield* received(args, "query ($by: Filter) { echo(by: $by) }", { by })).toEqual([`1:8 ${error}`])
    }))

  it.effect("allows a nullable variable for a field that forbids null only when one of the two has a default", () =>
    Effect.gen(function*() {
      const type = { by: input("By", { a: nonNull(Int), b: withDefault(nonNull(Int), 1), c: withDefault(list(nonNull(Int)), null) }) }
      expect(yield* received(type, "query ($x: Int) { echo(by: {a: 0, b: $x}) }")).toEqual({ by: { a: 0, b: 1, c: null } })
      expect(yield* received(type, "query ($x: Int) { echo(by: {a: $x}) }"))
        .toEqual([`1:8 1:32 The variable "$x" of type "Int" cannot be used where "Int!" is expected`])
      // The default belongs to the field, and not to what is inside its value.
      expect(yield* received(type, "query ($x: Int) { echo(by: {a: 0, c: [$x]}) }"))
        .toEqual([`1:8 1:39 The variable "$x" of type "Int" cannot be used where "Int!" is expected`])
    }))

  it.effect("gives an absent field no value, also when every object has a member with its name", () =>
    Effect.gen(function*() {
      const By = input("By", { constructor: String, a: Int })
      const schema = yield* Gql.compile(Gql.schema({
        query: { typeOf: Gql.field({ args: { by: nonNull(By) }, output: String, resolve: (_, { by }) => Effect.succeed(`${typeof by.constructor} ${typeof by.toString}`) }) }
      }))
      expect(yield* Gql.execute(schema, { document: "{ typeOf(by: {a: 1}) }" })).toEqual({ data: { typeOf: "undefined function" } })
    }))

  it.effect("limits how deep a variable is, like the depth of a document", () =>
    Effect.gen(function*() {
      const document = "query ($by: Filter) { echo(by: $by) }"
      const limits = { limits: { depth: 4 } }
      expect(JSON.stringify(yield* received(args, document, { by: nested(4) }, limits)).match(/id/g)).toHaveLength(4)
      expect(yield* received(args, document, { by: nested(5) }, limits)).toEqual([`1:8 Variable "$by.and.and.and.and" is nested too deeply`])
      // It stops there, and does not read the rest.
      expect(yield* received(args, document, { by: nested(200_000) }, limits)).toEqual([`1:8 Variable "$by.and.and.and.and" is nested too deeply`])
    }))

  it.effect("does not apply that limit to defaults, or to the brackets that a client left out", () =>
    Effect.gen(function*() {
      const Inner = input("Inner", { rows: withDefault(list(list(Int)), [[1]]) })
      const type = { by: withDefault(input("By", { inner: withDefault(Inner, { rows: [[2]] }), n: Int }), { inner: { rows: [[3]] } }), grid: list(list(list(Int))) }
      const limits = { limits: { depth: 2 } }
      expect(yield* received(type, "{ echo }", {}, limits)).toEqual({ by: { inner: { rows: [[3]] } } })
      expect(yield* received(type, "{ echo(by: {}, grid: 1) }", {}, limits)).toEqual({ by: { inner: { rows: [[2]] } }, grid: [[[1]]] })
      expect(yield* received(type, "query ($by: By) { echo(by: $by) }", { by: { n: 1 } }, limits)).toEqual({ by: { inner: { rows: [[2]] }, n: 1 } })
      expect(yield* received(type, "query ($by: By) { echo(by: $by) }", { by: { inner: {} } }, limits)).toEqual({ by: { inner: { rows: [[1]] } } })
    }))

  it.effect("does not count the brackets that a literal left out", () =>
    Effect.gen(function*() {
      type Rows = { readonly a?: ReadonlyArray<ReadonlyArray<ReadonlyArray<ReadonlyArray<ReadonlyArray<Rows | null> | null> | null> | null> | null> | null }
      const Rows: Gql.InputObjectType<Rows> = input("Rows", () => ({ a: list(list(list(list(list(Rows))))) }))
      const literal = `${"{ a: ".repeat(60)}{}${" }".repeat(60)}`
      expect(JSON.stringify(yield* received({ by: Rows }, `{ echo(by: ${literal}) }`)).match(/"a"/g)).toHaveLength(60)
    }))

  it.effect("decodes a default once inside another one, however many places there have it", () =>
    Effect.gen(function*() {
      let decoded = 0
      const Counted = Gql.scalar("Counted", {
        codec: Schema.String.pipe(Schema.decode({
          decode: SchemaGetter.transform((text: string) => {
            decoded++
            return text
          }),
          encode: SchemaGetter.transform((text: string) => text)
        }))
      })
      let type: Gql.InputObjectType<unknown> = input("T0", { text: withDefault(Counted, "x") })
      // Without this, 2 ** 12 copies.
      for (let level = 1; level <= 12; level++) type = input(`T${level}`, { l: withDefault(type, {}), r: withDefault(type, {}) })
      const schema = yield* compile({ by: type })
      decoded = 0
      const { data, errors } = yield* Gql.execute(schema, { document: "{ echo(by: {}) }" })
      expect(errors).toBeUndefined()
      expect(`${data?.["echo"]}`.match(/"x"/g)).toHaveLength(2 ** 12)
      // Once inside each of the two defaults that the client leaves out.
      expect(decoded).toBe(2)

      const all = yield* compile({ all: withDefault(list(input("In", { text: withDefault(Counted, "x") })), untyped<ReadonlyArray<{ readonly text: string }>>([{}, {}, {}])) })
      decoded = 0
      expect((yield* Gql.execute(all, { document: "{ echo }" })).data).toEqual({ echo: `{"all":[{"text":"x"},{"text":"x"},{"text":"x"}]}` })
      expect(decoded).toBe(1)
    }))

  it.effect("does not list the fields of its type again for each value", () =>
    Effect.gen(function*() {
      let lists = 0
      class Counted<A> extends Map<string, A> {
        override [Symbol.iterator]() {
          lists++
          return super[Symbol.iterator]()
        }
        override entries() {
          lists++
          return super.entries()
        }
        override keys() {
          lists++
          return super.keys()
        }
        override values() {
          lists++
          return super.values()
        }
      }
      const Wide = input("Wide", Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`f${index}`, Int] as const)))
      const schema = yield* compile({ all: list(Wide) })
      const types = schema[definition] as Map<string, unknown>
      const plan = schema[definition].get("Wide")
      if (plan?.kind !== "InputObject") throw new Error("There is no Wide")
      types.set("Wide", { ...plan, fields: new Counted(plan.fields) })
      const all = Array.from({ length: 1_000 }, () => ({}))
      const answer = { data: { echo: JSON.stringify({ all }) } }
      lists = 0
      expect(yield* Gql.execute(schema, { document: `{ echo(all: [${"{} ".repeat(1_000)}]) }` })).toEqual(answer)
      expect(yield* Gql.execute(schema, { document: "query ($all: [Wide]) { echo(all: $all) }", variables: { all } })).toEqual(answer)
      // Once each for the required fields, those with a default, and the names that every object has.
      expect(lists).toBeLessThanOrEqual(3)
    }))

  it.effect("limits a variable with one object in very many places, and no other variable", () =>
    Effect.gen(function*() {
      const Pair: Gql.InputObjectType<unknown> = input("Pair", () => ({ n: Int, left: Pair, right: Pair }))
      let reads = 0
      let shared: object = { get n() {
        if (++reads > 100_000) throw new Error("reads without end")
        return 1
      } }
      for (let level = 0; level < 40; level++) shared = { left: shared, right: shared }
      expect(yield* received({ by: Pair }, "query ($by: Pair) { echo(by: $by) }", { by: shared })).toEqual([
        expect.stringMatching(/^1:8 Variable "\$by[.a-z]*" has too many parts$/)
      ])
      const long = Array.from({ length: 150_000 }, () => 1)
      expect(yield* received({ all: list(Int) }, "query ($all: [Int]) { echo(all: $all) }", { all: long })).toEqual({ all: long })
    }))

  it.effect("does not keep the default of a variable from being checked when its scalar is nowhere in the schema", () =>
    Effect.gen(function*() {
      expect(yield* received(args, `query ($on: Boolean = "yes") { echo }`)).toEqual([
        `1:23 This is not a valid value of type "Boolean"`,
        `1:8 The operation does not use the variable "$on"`
      ])
    }))

  it.effect("gives each use of the default of a field its own copy", () =>
    Effect.gen(function*() {
      const By = input("By", { any: withDefault(Gql.scalar("Any", { codec: Schema.Json }), { n: 1 }) })
      const count = Gql.field({
        args: { by: nonNull(By) },
        output: String,
        resolve: (_, { by }) =>
          Effect.sync(() => {
            const text = JSON.stringify(by)
            Object.assign(by.any as object, { n: 2 })
            return text
          })
      })
      const schema = yield* Gql.compile(Gql.schema({ query: { count } }))
      const text = `{"any":{"n":1}}`
      expect(yield* Gql.execute(schema, { document: "{ a: count(by: {}) b: count(by: {}) }" })).toEqual({ data: { a: text, b: text } })
      const items = Gql.field({
        args: { all: nonNull(list(nonNull(By))) },
        output: String,
        resolve: (_, { all: [first, second] }) => Effect.sync(() => `${first !== second && first?.any !== second?.any}`)
      })
      const siblings = yield* Gql.compile(Gql.schema({ query: { items } }))
      expect(yield* Gql.execute(siblings, { document: "{ items(all: [{}, {}]) }" })).toEqual({ data: { items: "true" } })
    }))
})

describe("a OneOf input object", () => {
  it.effect.each<readonly [document: string, variables: Gql.Variables, expected: unknown]>([
    ["{ echo(pick: {id: 1}) }", {}, { pick: { id: "1" } }],
    ["{ echo(pick: {filter: {id: 1}}) }", {}, { pick: { filter: { min: 3, id: "1" } } }],
    ["query ($pick: Pick) { echo(pick: $pick) }", { pick: { number: 0 } }, { pick: { number: 0 } }],
    ["query ($id: ID!) { echo(pick: {id: $id}) }", { id: 1 }, { pick: { id: "1" } }],
    ["query ($id: ID = 5) { echo(pick: {id: $id}) }", {}, { pick: { id: "5" } }],
    ["{ echo(pick: {}) }", {}, [`1:14 A value of type "Pick" needs exactly one field`]],
    ["{ echo(pick: {id: 1, number: 2}) }", {}, [`1:14 A value of type "Pick" needs exactly one field`]],
    ["{ echo(pick: {id: 1, number: null}) }", {}, [
      `1:30 "Pick.number" cannot be null, because it is the one field that is given`,
      `1:14 A value of type "Pick" needs exactly one field`
    ]],
    ["{ echo(pick: {id: null}) }", {}, [`1:19 "Pick.id" cannot be null, because it is the one field that is given`]],
    ["query ($id: ID) { echo(pick: {id: $id}) }", { id: 1 }, [`1:8 1:35 The variable "$id" of type "ID" cannot be used where "ID!" is expected`]],
    ["query ($id: ID = 5) { echo(pick: {id: $id}) }", { id: null }, [`1:39 Argument "pick.id" is required`]],
    ["query ($pick: Pick) { echo(pick: $pick) }", { pick: {} }, [`1:8 Variable "$pick" needs exactly one field`]],
    ["query ($pick: Pick) { echo(pick: $pick) }", { pick: { id: 1, number: null } }, [`1:8 Variable "$pick" needs exactly one field`]],
    ["query ($pick: Pick) { echo(pick: $pick) }", { pick: { id: null } }, [`1:8 Variable "$pick.id" is required`]],
    ["query ($pick: Pick = {number: 2}) { echo(pick: $pick) }", {}, { pick: { number: 2 } }]
  ])("%s with %o", ([document, variables, expected]) =>
    Effect.gen(function*() {
      expect(yield* received(args, document, variables)).toEqual(expected)
    }))
})

/** For what the types refuse. */
const untyped = <A>(value: unknown) => value as A

describe("a schema with input objects", () => {
  it.effect("uses the default of an argument that is an input object, and copies it", () =>
    Effect.gen(function*() {
      const tags = ["a"]
      const compiled = yield* compile({ by: withDefault(Filter, { id: "1", min: 3, tags }), pick: withDefault(Pick, { filter: { id: "2", min: null } }) })
      tags.push("b")
      const { data } = yield* Gql.execute(compiled, { document: "{ echo }" })
      expect(JSON.parse(`${data?.["echo"]}`)).toEqual({ by: { min: 3, tags: ["a"], id: "1" }, pick: { filter: { min: null, id: "2" } } })
    }))

  it.effect.each<readonly [string, Gql.ArgumentType<unknown>, ReadonlyArray<string>]>([
    ["no fields", input("Empty", {}), ["Empty: has no fields"]],
    ["invalid names", input("My Input", { "a-b": Int, __a: Int }), [
      `My Input: "My Input" is not a valid name`,
      `My Input.a-b: "a-b" is not a valid name`,
      `My Input.__a: "__a" is reserved, because it starts with "__"`
    ]],
    // JavaScript makes the value of this key the prototype of the record.
    ["a field that is the prototype of the record", input("In", { __proto__: nonNull(Int), n: Int }), [`In.__proto__: "__proto__" is reserved, because it starts with "__"`]],
    ["a default that is the prototype of the record", input("In", { __proto__: withDefault(Int, 1), n: Int }), [`In.__proto__: "__proto__" is reserved, because it starts with "__"`]],
    ["a field that is not an input type", input("In", { a: untyped<Gql.InputType<string>>(Gql.object("Out", Schema.Unknown, {})), b: untyped<Gql.InputType<string>>(1) }), [
      "In.a: is not an input type",
      "In.b: is not an input type"
    ]],
    ["fields that cannot be read", input("Broken", () => {
      throw new Error("later")
    }), ["Broken: its fields cannot be read: Error: later"]],
    ["a second type with the name of another", input("In", { a: input("In", { b: Int }) }), [`In.a: refers to a second type with the name "In"`]],
    ["a required or defaulted field of a OneOf input object", oneOf("One", { a: untyped<typeof ID>(nonNull(ID)), b: untyped<typeof ID>(withDefault(ID, "1")) }), [
      "One.a: cannot be nonNull, because only one field of a OneOf input object is given",
      "One.b: cannot have a default, because only one field of a OneOf input object is given"
    ]],
    ["a default without a required field", withDefault(Filter, untyped<Filter>({ min: 1 })), ["Query.echo(x:): has a default that is not a valid Filter"]],
    ["a default with an unknown field", withDefault(Filter, untyped<Filter>({ id: "1", min: 1, note: "" })), ["Query.echo(x:): has a default that is not a valid Filter"]],
    ["a default with two fields for a OneOf input object", withDefault(Pick, untyped<{ readonly id: string }>({ id: "1", number: 1 })), ["Query.echo(x:): has a default that is not a valid Pick"]],
    ["a default that contains itself", withDefault(Filter, (() => {
      const loop: { id: string; min: number; and: Array<unknown> } = { id: "1", min: 1, and: [] }
      loop.and.push(loop)
      return untyped<Filter>(loop)
    })()), ["Query.echo(x:): has a default that is nested too deeply"]]
  ])("is refused with %s", ([, type, expected]) =>
    Effect.gen(function*() {
      expect(yield* problems({ x: type })).toEqual(expected)
    }))

  /** Declares input objects by a description such as `{ A: ["b B!", "text"] }`, where a type without a name is an Int. A name with a 1 is a OneOf input object. */
  const declare = (types: Readonly<Record<string, ReadonlyArray<string>>>) => {
    const declared: Record<string, Gql.InputObjectType<unknown>> = {}
    const typeOf = (text: string): Gql.InputType<unknown> => {
      if (text.endsWith("!")) return nonNull(typeOf(text.slice(0, -1)) as Gql.NullableInputType<unknown>)
      if (text.startsWith("[")) return list(typeOf(text.slice(1, -1)))
      return declared[text] ?? Int
    }
    for (const [name, fields] of Object.entries(types)) {
      const make = () => Object.fromEntries(fields.map((field) => {
        const [key = "", type = "Int", defaultValue] = field.split(" ")
        const base = typeOf(type)
        return [key, defaultValue === undefined ? base : withDefault(base, JSON.parse(defaultValue))] as const
      }))
      declared[name] = name.includes("1") ? oneOf(name, make as () => Record<string, Gql.NullableInputType<unknown>>) : input(name, make)
    }
    return declared
  }
  const unbuildable = "has no finite value, because the fields that it needs contain each other without end"

  it.effect.each<readonly [types: Readonly<Record<string, ReadonlyArray<string>>>, unbuildable: ReadonlyArray<string>]>([
    [{ A: ["a A"] }, []],
    [{ A: ["a A!"] }, ["A"]],
    [{ A: ["a [A!]!"] }, []],
    [{ A: ["b B!"], B: ["a A!"] }, ["A", "B"]],
    [{ A: ["b B!"], B: ["a A"] }, []],
    // A leads to the cycle, and is not in it.
    [{ A: ["b B!"], B: ["b B!"] }, ["A", "B"]],
    [{ A: ["b1 B1!", "c C!"], B1: ["n"], C: ["b1 B1!"] }, []],
    [{ A1: ["a A1"] }, ["A1"]],
    [{ A1: ["a [A1]"] }, []],
    [{ A1: ["b B1"], B1: ["a A1"] }, ["A1", "B1"]],
    [{ A1: ["b B1", "n"], B1: ["a A1"] }, []],
    [{ A1: ["b B"], B: ["a A1!"] }, ["A1", "B"]],
    [{ A1: ["b B"], B: ["a A1"] }, []]
  ])("finds the types without a finite value in %o", ([types, names]) =>
    Effect.gen(function*() {
      const declared = declare(types)
      const found = yield* Effect.match(compile(declared), { onSuccess: () => [], onFailure: ({ diagnostics }) => diagnostics })
      expect(found).toEqual(names.map((path) => ({ path, message: unbuildable })))
    }))

  /** Input objects that each contain the next one. */
  const chain = (length: number, field: (next: Gql.InputObjectType<unknown>) => Gql.ArgumentType<unknown>) => {
    let type: Gql.InputObjectType<unknown> = input("Last", { n: Int })
    for (let index = 0; index < length; index++) {
      const next = type
      type = input(`T${index}`, { next: field(next) })
    }
    return type
  }

  it.effect("masks what goes wrong in a resolver when a record has a field that its type does not have", () =>
    Effect.gen(function*() {
      const more: Record<string, typeof ID> = { email: ID }
      const By = oneOf("By", { id: ID, ...more })
      const seen: Array<unknown> = []
      const find = Gql.field({
        args: { by: nonNull(By) },
        output: String,
        resolve: (_, { by }) => {
          seen.push(by)
          return Effect.succeed(by.id.trim())
        }
      })
      const schema = yield* Gql.compile(Gql.schema({ query: { find, other: echo({}) } }))
      expect(yield* Gql.execute(schema, { document: `{ find(by: { email: "private" }) other }` })).toEqual({
        data: { find: null, other: "{}" },
        errors: [{ message: "Internal error", path: ["find"], locations: [{ line: 1, column: 3 }] }]
      })
      expect(seen).toEqual([{ email: "private" }])
    }))

  it.effect("compiles a chain of defaults that is longer than calls can be", () =>
    Effect.gen(function*() {
      yield* compile({ by: chain(20_000, (next) => withDefault(next, {})) })
    }))

  it.effect("compiles a default that is deeper than a document can be", () =>
    Effect.gen(function*() {
      let [type, value]: [Gql.InputType<unknown>, unknown] = [Int, 1]
      for (let level = 0; level < 300; level++) [type, value] = [list(type), [value]]
      const { data } = yield* Gql.execute(yield* compile({ x: withDefault(type, value) }), { document: "{ echo }" })
      expect(data?.["echo"]).toBe(`{"x":${"[".repeat(300)}1${"]".repeat(300)}}`)
    }))

  it.effect("refuses a default that has the same object in very many places", () =>
    Effect.gen(function*() {
      let reads = 0
      let value: Filter = { id: "1", get min() {
        reads++
        return 1
      } }
      // Written out, this has 2 ** 60 objects.
      for (let level = 0; level < 60; level++) value = { id: "1", min: 1, and: [value, value] }
      expect(yield* problems({ by: withDefault(Filter, value) })).toEqual(["Query.echo(by:): has a default that has too many parts"])
      expect(reads).toBeLessThan(100_000)
    }))

  it.effect("counts the fields of an object that is in very many places without a list", () =>
    Effect.gen(function*() {
      let reads = 0
      const Pair: Gql.InputObjectType<unknown> = input("Pair", () => ({ n: Int, left: Pair, right: Pair }))
      let value: object = { get n() {
        if (++reads > 100_000) throw new Error("reads without end")
        return 1
      } }
      for (let level = 0; level < 60; level++) value = { left: value, right: value }
      expect(yield* problems({ by: withDefault(Pair, value) })).toEqual(["Query.echo(by:): has a default that has too many parts"])
    }))

  it.effect("does not copy a long list again at each level of a default that contains itself", () =>
    Effect.gen(function*() {
      let reads = 0
      const value: { and: Array<unknown> } = { and: Array.from({ length: 60_000 }, () => null) }
      value.and[0] = value
      Object.defineProperty(value.and, 59_999, { get: () => {
        reads++
        return null
      } })
      const Loop: Gql.InputObjectType<unknown> = input("Loop", () => ({ and: list(Loop) }))
      expect(yield* problems({ by: withDefault(Loop, value) })).toEqual(["Query.echo(by:): has a default that has too many parts"])
      expect(reads).toBe(1)
    }))

  it.effect("accepts a default with a class of the application", () =>
    Effect.gen(function*() {
      class Given {
        readonly id = "1"
        readonly min = 2
      }
      expect(yield* received({ by: withDefault(Filter, new Given()) }, "{ echo }")).toEqual({ by: { id: "1", min: 2 } })
    }))

  it.effect("reads the fields of a default that its class defines", () =>
    Effect.gen(function*() {
      class Given {
        readonly id = "1"
        get min() {
          return 42
        }
      }
      expect(yield* received({ by: withDefault(Filter, new Given()) }, "{ echo }")).toEqual({ by: { id: "1", min: 42 } })
    }))

  it.effect("does not take what every object has for a field of a default", () =>
    Effect.gen(function*() {
      const In = input("In", { constructor: withDefault(String, "a"), toString: withDefault(String, "b") })
      const given = {} as unknown as { readonly constructor: string; readonly toString: string }
      expect(yield* received({ x: withDefault(In, given) }, "{ echo }")).toEqual({ x: { constructor: "a", toString: "b" } })
    }))

  it.effect("limits the levels and the parts of a default, and counts a scalar as one part", () =>
    Effect.gen(function*() {
      const Next: Gql.InputObjectType<{ readonly next?: unknown }> = input("Next", () => ({ next: Next }))
      const Any = Gql.scalar("Any", { codec: Schema.Json })
      yield* compile({ x: withDefault(Next, objects(9_999)) })
      expect(yield* problems({ x: withDefault(Next, objects(10_000)) })).toEqual(["Query.echo(x:): has a default that is nested too deeply"])
      yield* compile({ x: withDefault(list(Int), Array.from({ length: 99_999 }, () => 1)) })
      expect(yield* problems({ x: withDefault(list(Int), Array.from({ length: 100_000 }, () => 1)) })).toEqual(["Query.echo(x:): has a default that has too many parts"])
      yield* compile({ x: withDefault(Any, Array.from({ length: 100_001 }, () => 1)) })
    }))

  it("reads each type once to find those without a finite value", () => {
    let reads = 0
    class Counted extends Map<string, ArgumentPlan> {
      override values() {
        reads++
        return super.values()
      }
    }
    const plans = Array.from({ length: 1_000 }, (_, index): InputObjectPlan => {
      const fields = new Counted(index === 999 ? [] : [["next", { type: { kind: "NonNull", inner: named(`T${index + 1}`) } }]])
      return { kind: "InputObject", name: `T${index}`, isOneOf: false, fields, definition: named(`T${index}`) }
    })
    expect(findUnbuildable(plans)).toEqual([])
    expect(reads).toBe(1_000)
  })

  it("reads the lists around a type once for all items of a default", () => {
    let reads = 0
    let type: ArgumentPlan["type"] = named("In")
    for (let level = 0; level < 100; level++) {
      const item: ArgumentPlan["type"] = type
      type = { kind: "List", get item(): ArgumentPlan["type"] {
        reads++
        return item
      } }
    }
    const fields = new Map([["x", { type, defaultInput: { value: Array.from({ length: 1_000 }, () => null) } }]])
    expect(findDefaultCycles([{ kind: "InputObject", name: "In", isOneOf: false, fields, definition: named("In") }])).toEqual([])
    expect(reads).toBe(100)
  })

  it.effect("accepts a default that leaves out a field with a default, wherever each is declared", () =>
    Effect.gen(function*() {
      const In = input("In", { a: withDefault(nonNull(Int), 1), b: Int })
      const given = { b: 2 } as unknown as { readonly a: number; readonly b: number }
      const Outer = input("Outer", { first: withDefault(In, given), other: Int })
      expect(yield* received({ x: withDefault(In, given), y: Outer }, "{ echo(y: {}) }")).toEqual({ x: { a: 1, b: 2 }, y: { first: { a: 1, b: 2 } } })
    }))

  const cycle = "has a default that contains itself, through the defaults of the fields that it leaves out"
  it.effect.each<readonly [types: Readonly<Record<string, ReadonlyArray<string>>>, places: ReadonlyArray<string>]>([
    [{ A: ["a A {}"] }, ["A.a"]],
    [{ A: ["a A null"] }, []],
    [{ A: ["a A {\"a\":null}"] }, []],
    [{ A: ["a A {\"a\":{}}"] }, ["A.a"]],
    [{ A: ["a [A] [{}]"] }, ["A.a"]],
    [{ A: ["a [A] []"] }, []],
    [{ A: ["b B {}"], B: ["a A {}"] }, ["A.b"]],
    [{ A: ["b B {}"], B: ["a A", "n Int 1"] }, []],
    // Two ways to the same default are not a cycle.
    [{ A: ["b B {}", "c B {}"], B: ["c C {}"], C: ["n Int 1"] }, []]
  ])("finds the defaults that contain themselves in %o", ([types, places]) =>
    Effect.gen(function*() {
      const found = yield* Effect.match(compile(declare(types)), { onSuccess: () => [], onFailure: ({ diagnostics }) => diagnostics })
      expect(found).toEqual(places.map((path) => ({ path, message: cycle })))
    }))
})
