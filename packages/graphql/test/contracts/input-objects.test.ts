import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Deferred, Effect, Schema, SchemaGetter } from "effect"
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
      // The limit is reached at a list here, and not at an object.
      const inLists = { id: 1, and: [{ id: 1, and: [{ id: 1, and: [{ id: 1 }] }] }] }
      expect(yield* received(args, document, { by: inLists }, { limits: { depth: 3 } })).toEqual([`1:8 Variable "$by.and[0].and" is nested too deeply`])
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
      const types = schema[definition].types as Map<string, unknown>
      const plan = schema[definition].types.get("Wide")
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
    }), 30_000)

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

  it.effect("reads a field that an object hides from a list of its keys", () =>
    Effect.gen(function*() {
      const hidden = Object.defineProperty({ id: "1", min: 2 }, "min", { enumerable: false })
      expect(yield* received({ by: withDefault(Filter, hidden) }, "{ echo }")).toEqual({ by: { id: "1", min: 2 } })
    }))

  it.effect("refuses a default with a hidden property that is not a field", () =>
    Effect.gen(function*() {
      const hidden = Object.defineProperty({ id: "1", min: 2 }, "note", { value: "x", enumerable: false })
      expect(yield* Effect.flip(compile({ by: withDefault(Filter, hidden) }))).toMatchObject({ diagnostics: [{ message: expect.stringContaining("has a default that is not a valid") }] })
    }))

  it.effect("does not ask a plain object in a default for each field of its type", () =>
    Effect.gen(function*() {
      const Wide = input("Wide", Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`f${index}`, Int] as const)))
      const reads: Array<string | symbol> = []
      const empty = new Proxy({}, { get: (target, key, receiver) => {
        reads.push(key)
        return Reflect.get(target, key, receiver) as unknown
      } })
      expect(yield* received({ by: withDefault(Wide, untyped(empty)) }, "{ echo }")).toEqual({ by: {} })
      expect(reads.filter((key) => key === "f0")).toEqual([])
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
    const fields = new Map([["x", { type, defaultInput: { value: Array.from({ length: 1_000 }, () => null), size: 1_001, text: "" } }]])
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

/** A text that counts how often it is decoded, and an input object whose default has 4 values. */
const counting = () => {
  const count = { decoded: 0 }
  const Counted = Gql.scalar("Counted", {
    codec: Schema.String.pipe(Schema.decode({
      decode: SchemaGetter.transform((text: string) => {
        count.decoded++
        return text
      }),
      encode: SchemaGetter.transform((text: string) => text)
    }))
  })
  const In = input("In", { tags: withDefault(list(Counted), ["a", "b", "c"]) })
  return { count, Counted, In }
}

/** A field with an argument whose default is a list of this size. */
const withItems = (size: number) =>
  Gql.field({ args: { x: withDefault(list(Int), Array.from({ length: size }, () => 1)) }, output: Int, resolve: () => Effect.succeed(size) })

describe("the limit on input values", () => {
  const tooMany = "is over the limit of input values for one request"

  it.effect("counts the copies in one argument, and stops before the one that is too many", () =>
    Effect.gen(function*() {
      const { count, In } = counting()
      const all = { all: list(In) }
      // The list with its 3 objects, and 4 for each default.
      const limited = { limits: { inputs: 16 } }
      expect(yield* received(all, "{ echo(all: [{}, {}, {}]) }", {}, limited)).toEqual({ all: [{ tags: ["a", "b", "c"] }, { tags: ["a", "b", "c"] }, { tags: ["a", "b", "c"] }] })
      const schema = yield* compile(all, limited)
      count.decoded = 0
      const refused = (items: number) =>
        Effect.map(Gql.execute(schema, { document: `{ echo(all: [${"{} ".repeat(items)}]) }` }), ({ errors }) => errors?.map(({ message }) => message))
      expect(yield* refused(4)).toEqual([`Argument "all[2].tags" ${tooMany}`])
      expect(count.decoded).toBe(6)
      expect(yield* refused(1_000)).toEqual([`Argument "all" ${tooMany}`])
      expect(count.decoded).toBe(6)
    }))

  it.effect("counts all variables and arguments of a request together, and each request anew", () =>
    Effect.gen(function*() {
      const { count, Counted, In } = counting()
      const find = Gql.field({
        args: { by: In, tags: withDefault(list(Counted), ["a", "b", "c"]) },
        output: String,
        resolve: (_, { by, tags }) => Effect.succeed([...by?.tags ?? [], ...tags ?? []].join(""))
      })
      const schema = yield* Gql.compile(Gql.schema({ query: { find } }), { limits: { inputs: 13 } })
      // 4 values for `by.tags` in the variable, 1 for the use of it, and 4 for each argument `tags` that is left out.
      const operation = yield* Gql.prepare(schema, { document: "query ($by: In) { a: find(by: $by) b: find c: find }" })
      for (let request = 0; request < 2; request++) {
        count.decoded = 0
        const { data, errors } = yield* Gql.execute(schema, { operation, variables: { by: {} } })
        expect(data).toEqual({ a: "abcabc", b: "abc", c: null })
        expect(errors).toEqual([{ message: `Argument "tags" ${tooMany}`, path: ["c"], locations: [{ line: 1, column: 44 }] }])
        expect(count.decoded).toBe(9)
      }
      // 1 for the literal, 4 for `by.tags` in it, and 4 for `tags`, which leaves 4 for the second field.
      expect((yield* Gql.execute(schema, { document: "{ a: find(by: {}) b: find(by: {}) }" })).data).toEqual({ a: "abcabc", b: null })
    }))

  it.effect("refuses the request before anything runs when its variables need too many", () =>
    Effect.gen(function*() {
      const { count, In } = counting()
      let runs = 0
      const find = Gql.field({ args: { all: list(In) }, output: Int, resolve: () => Effect.sync(() => ++runs) })
      const schema = yield* Gql.compile(Gql.schema({ query: { find } }), { limits: { inputs: 7 } })
      count.decoded = 0
      const variables = { all: Array.from({ length: 1_000 }, () => ({})) }
      expect(yield* Gql.execute(schema, { document: "query ($all: [In]) { find(all: $all) }", variables })).toEqual({
        errors: [{ message: `Variable "$all[1].tags" ${tooMany}`, locations: [{ line: 1, column: 8 }] }]
      })
      expect([count.decoded, runs]).toEqual([3, 0])
    }))

  it.effect("counts a value for each place inside a default, also when they share it", () =>
    Effect.gen(function*() {
      const Wide = input("Wide", { a: withDefault(Int, 0), b: withDefault(Int, 0) })
      const wide = { all: withDefault(list(Wide), untyped<ReadonlyArray<{ readonly a: number; readonly b: number }>>([{}, {}, {}])) }
      // The list with its 3 objects, and 2 values in each.
      expect(yield* received(wide, "{ echo }", {}, { limits: { inputs: 10 } })).toEqual({ all: [{ a: 0, b: 0 }, { a: 0, b: 0 }, { a: 0, b: 0 }] })
      expect(yield* received(wide, "{ echo }", {}, { limits: { inputs: 9 } })).toEqual([`1:3 Argument "all[2].b" ${tooMany}`])
    }))

  it.effect("lets a smaller default through after one that does not fit", () =>
    Effect.gen(function*() {
      const schema = yield* Gql.compile(Gql.schema({ query: { a: withItems(1), b: withItems(3), c: withItems(1) } }), { limits: { inputs: 4 } })
      expect((yield* Gql.execute(schema, { document: "{ a b c }" })).data).toEqual({ a: 1, b: null, c: 1 })
    }))

  it.effect("counts what a custom scalar contains, and the defaults inside another default", () =>
    Effect.gen(function*() {
      const Any = Gql.scalar("Any", { codec: Schema.Json })
      const Inner = input("Inner", { any: withDefault(Any, { a: [1, 2] }) })
      const Outer = input("Outer", { inner: withDefault(Inner, untyped<{ readonly any: Schema.Json }>({})) })
      // One each for the literal and for the object of `inner`, and 4 for the value of `any`.
      expect(yield* received({ x: Outer }, "{ echo(x: {}) }", {}, { limits: { inputs: 6 } })).toEqual({ x: { inner: { any: { a: [1, 2] } } } })
      expect(yield* received({ x: Outer }, "{ echo(x: {}) }", {}, { limits: { inputs: 5 } })).toEqual([`1:3 Argument "x.inner.any" ${tooMany}`])
    }))

  it.effect("counts an argument again for each object that its field is read from", () =>
    Effect.gen(function*() {
      const { count, Counted } = counting()
      const Row = Gql.object("Row", Schema.Struct({}), {
        size: Gql.field({ args: { of: list(Counted) }, output: Int, resolve: (_, { of }) => Effect.succeed(of?.length ?? 0) })
      })
      const rows = Gql.field({ output: list(Row), resolve: () => Effect.succeed(Array.from({ length: 100 }, () => ({}))) })
      const schema = yield* Gql.compile(Gql.schema({ query: { rows } }), { limits: { inputs: 12 } })
      const read = (document: string, variables = {}) => {
        count.decoded = 0
        return Effect.map(Gql.execute(schema, { document, variables }), ({ data, errors }) => [JSON.stringify(data).match(/\d/g)?.length ?? 0, errors?.length ?? 0, count.decoded])
      }
      // The list and its 3 items for each of the first 3 objects, after validation has decoded them once. Nothing is decoded for the others.
      expect(yield* read(`{ rows { size(of: ["a", "b", "c"]) } }`)).toEqual([3, 97, 12])
      // The value of a variable is decoded once, and each use of it counts as one.
      expect(yield* read("query ($of: [Counted]) { rows { size(of: $of) } }", { of: ["a", "b", "c"] })).toEqual([12, 88, 3])
      expect(yield* read(`query ($of: [Counted]) { rows { size(of: ["a", $b]) } }`.replace("$of: [Counted]", "$b: Counted"), { b: "b" })).toEqual([4, 96, 6])
    }))

  it.effect("counts a variable as one inside the lists and input objects of an argument", () =>
    Effect.gen(function*() {
      const { In } = counting()
      const run = (inputs: number) =>
        received({ all: list(In) }, "query ($tags: [Counted]) { echo(all: [{ tags: $tags }, { tags: $tags }]) }", { tags: ["a", "b", "c"] }, { limits: { inputs } })
      // The list, and for each item the object and the use of the variable.
      expect(yield* run(5)).toEqual({ all: [{ tags: ["a", "b", "c"] }, { tags: ["a", "b", "c"] }] })
      expect(yield* run(4)).toEqual([`1:28 Argument "all" ${tooMany}`])
    }))

  it.effect("counts a variable that has no value, and the brackets that a literal leaves out", () =>
    Effect.gen(function*() {
      const Any = Gql.scalar("Any", { codec: Schema.Json })
      const missing = "query ($v: Any) { echo(x: [$v, $v]) }"
      expect(yield* received({ x: Any }, missing, {}, { limits: { inputs: 3 } })).toEqual({ x: [null, null] })
      expect(yield* received({ x: Any }, missing, {}, { limits: { inputs: 2 } })).toEqual([`1:19 Argument "x" ${tooMany}`])
      const One = input("One", { n: list(Int) })
      const brackets = { x: list(list(One)) }
      // Both lists, the object, and the list and the item of `n`.
      for (const document of ["{ echo(x: { n: 1 }) }", "{ echo(x: [[{ n: [1] }]]) }"]) {
        expect(yield* received(brackets, document, {}, { limits: { inputs: 5 } })).toEqual({ x: [[{ n: [1] }]] })
        expect(yield* received(brackets, document, {}, { limits: { inputs: 4 } })).toEqual([`1:3 Argument "x" ${tooMany}`])
      }
      expect(yield* received(brackets, "{ echo(x: null) }", {}, { limits: { inputs: 1 } })).toEqual({ x: null })
    }))

  it.effect("counts a long text or number for more than one value, wherever it is", () =>
    Effect.gen(function*() {
      const Any = Gql.scalar("Any", { codec: Schema.Json })
      const long = "a".repeat(2_000)
      const run = (inputs: number, document: string, variables = {}) =>
        Effect.map(received({ x: Any, n: Gql.Float, s: String }, document, variables, { limits: { inputs } }), (result) => Arr.isArray(result) ? result : "runs")
      for (const [size, document] of [
        [3, `{ echo(s: "${long}") }`],
        [3, `{ echo(n: 1.${"0".repeat(1_998)}) }`],
        [4, `{ echo(x: ["${long}"]) }`],
        [2, `{ echo(s: "${"a".repeat(1_999)}") }`],
        [4, `{ echo(x: { ${long}: 1 }) }`],
        [2, `{ echo(x: { ${"a".repeat(999)}: 1 }) }`]
      ] as const) {
        expect(yield* run(size, document)).toBe("runs")
        expect(yield* run(size - 1, document)).toEqual([expect.stringMatching(tooMany)])
      }
      expect(yield* run(4, "query ($v: Any) { echo(x: [$v]) }", { v: long })).toBe("runs")
      expect(yield* run(3, "query ($v: Any) { echo(x: [$v]) }", { v: long })).toEqual([`1:19 Argument "x" ${tooMany}`])
      expect(yield* run(5, "query ($v: Any) { echo(x: [$v]) }", { v: { [long]: 1 } })).toBe("runs")
      expect(yield* run(4, "query ($v: Any) { echo(x: [$v]) }", { v: { [long]: 1 } })).toEqual([`1:19 Argument "x" ${tooMany}`])
    }))

  it.effect("counts a long name of an enum value like a text, because a custom scalar receives it as one", () =>
    Effect.gen(function*() {
      const long = "A".repeat(2_000)
      const Any = Gql.scalar("Any", { codec: Schema.Json })
      const declared = { e: Gql.enum("E", { [long]: 1 }), x: Any }
      const document = `query ($e: E = ${long}) { echo(x: [$e]) }`
      // The default counts 3 when it is decoded, and 4 with the list around it.
      expect(yield* received(declared, document, {}, { limits: { inputs: 7 } })).toEqual({ x: [long] })
      expect(yield* received(declared, document, {}, { limits: { inputs: 6 } })).toEqual([expect.stringContaining(`Argument "x" ${tooMany}`)])
    }))

  it.effect("refuses a list that is much longer than what it has, without reading all of it", () =>
    Effect.gen(function*() {
      const v: Array<number> = []
      v.length = 2 ** 32 - 1
      expect(yield* received({ all: list(Int) }, "query ($v: [Int]) { echo(all: $v) }", { v })).toEqual([`1:8 Variable "$v" has too many parts`])
    }),
    5_000)

  it.effect("reads a variable once to count it, also when a custom scalar uses it many times", () =>
    Effect.gen(function*() {
      const Any = Gql.scalar("Any", { codec: untyped<Schema.Codec<unknown, Schema.Json>>(Schema.Unknown) })
      const schema = yield* compile({ x: Any }, { limits: { inputs: 10 } })
      let reads = 0
      const v = Array.from({ length: 1_000 }, () => 0)
      v.forEach((_, index) => Object.defineProperty(v, index, { enumerable: true, get: () => {
        reads++
        return 0
      } }))
      const document = `query ($v: Any) { ${Array.from({ length: 9 }, (_, index) => `a${index}: echo(x: [$v, $v])`).join(" ")} }`
      expect((yield* Gql.execute(schema, { document, variables: { v } })).errors).toHaveLength(9)
      expect(reads).toBe(1_000)
    }))

  it.effect("counts the items of a list that hides them", () =>
    Effect.gen(function*() {
      const Any = Gql.scalar("Any", { codec: Schema.Json })
      const v = Array.from({ length: 10 }, () => 0)
      v.forEach((_, index) => Object.defineProperty(v, index, { value: 0, enumerable: false }))
      const run = (inputs: number) => received({ x: Any }, "query ($v: Any) { echo(x: [$v]) }", { v }, { limits: { inputs } })
      // Two lists and 10 items.
      expect(yield* run(12)).toEqual({ x: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0]] })
      expect(yield* run(11)).toEqual([`1:19 Argument "x" ${tooMany}`])
    }))

  it.effect("names one place in the error of an argument, however often the query repeats the field", () =>
    Effect.gen(function*() {
      const schema = yield* compile({ given: String, id: nonNull(String), left: withDefault(list(Int), [1, 2, 3]) }, { limits: { inputs: 4 } })
      const run = (written: string) =>
        Effect.map(Gql.execute(schema, { document: `{ ${`echo(${written}) `.repeat(10)}}` }), ({ errors }) => errors)
      const place = { path: ["echo"], locations: [{ line: 1, column: 3 }] }
      expect(yield* run(`id: "a", given: "${"x".repeat(5_000)}"`)).toEqual([{ message: `Argument "given" ${tooMany}`, ...place }])
      expect(yield* run(`id: "a"`)).toEqual([{ message: `Argument "left" ${tooMany}`, ...place }])
    }))

  it.effect("counts the default of a variable, and the brackets that a variable leaves out", () =>
    Effect.gen(function*() {
      const Any = Gql.scalar("Any", { codec: Schema.Json })
      const run = (inputs: number, document: string, variables = {}) => received({ all: list(Int), x: Any }, document, variables, { limits: { inputs } })
      const withDefaultValue = "query ($all: [Int] = [1, 2, 3]) { echo(all: $all) }"
      // The list, its 3 items and the use of the variable.
      expect(yield* run(5, withDefaultValue)).toEqual({ all: [1, 2, 3] })
      expect(yield* run(4, withDefaultValue)).toEqual([`1:35 Argument "all" ${tooMany}`])
      expect(yield* run(3, withDefaultValue)).toEqual([`1:8 Variable "$all" ${tooMany}`])
      // A list with 2 items that are each in 2 lists more, and the literal around the variable with its 3 values.
      const written = "query ($v: [[[Int]]] = [1, 2]) { echo(x: [$v]) }"
      expect(yield* run(11, written)).toEqual({ x: [[1, 2]] })
      expect(yield* run(6, written)).toEqual([`1:8 Variable "$v" ${tooMany}`])
      const sent = "query ($v: [[[Int]]]) { echo(x: [$v]) }"
      expect(yield* run(8, sent, { v: [1, 2] })).toEqual({ x: [[1, 2]] })
      expect(yield* run(3, sent, { v: [1, 2] })).toEqual([`1:8 Variable "$v[1]" ${tooMany}`])
    }))

  it.effect("counts a variable in full for each place inside the literal of a custom scalar", () =>
    Effect.gen(function*() {
      const Any = Gql.scalar("Any", { codec: Schema.Json })
      const run = (inputs: number, declared = "$v: Any") =>
        received({ x: Any, y: Any }, `query (${declared}) { echo(x: { a: $v, b: [$v] }, y: $v) }`, declared.includes("=") ? {} : { v: [1, { c: 2 }] }, { limits: { inputs } })
      const v = [1, { c: 2 }]
      // For x, the object, the list and twice the 4 values of the variable. For y, only the use of it.
      expect(yield* run(11)).toEqual({ x: { a: v, b: [v] }, y: v })
      expect(yield* run(10)).toEqual([`1:19 Argument "y" ${tooMany}`])
      expect(yield* run(9)).toEqual([`1:19 Argument "x" ${tooMany}`])
      // The default has 4 values of its own.
      expect(yield* run(15, "$v: Any = [1, { c: 2 }]")).toEqual({ x: { a: v, b: [v] }, y: v })
      expect(yield* run(13, "$v: Any = [1, { c: 2 }]")).toEqual([`1:35 Argument "x" ${tooMany}`])
    }))

  it.effect("limits a short document with a long argument for a field of many objects", () =>
    Effect.gen(function*() {
      const { count, Counted } = counting()
      const Tag = input("Tag", { name: Counted })
      const Row = Gql.object("Row", Schema.Struct({}), {
        f: Gql.field({ args: { tags: list(Counted), all: list(Tag) }, output: Int, resolve: () => Effect.succeed(1) })
      })
      const rows = Gql.field({ args: { n: nonNull(Int) }, output: list(Row), resolve: (_, { n }) => Effect.succeed(Array.from({ length: n }, () => ({}))) })
      const schema = yield* Gql.compile(Gql.schema({ query: { rows } }), { limits: { inputs: 5_000 } })
      const decodes = (document: string) => {
        count.decoded = 0
        return Effect.map(Gql.execute(schema, { document }), ({ errors }) => [count.decoded, errors?.length ?? 0, errors?.at(-1)?.message])
      }
      // `rows` has one value and each list has 201, so 24 of the 200 objects fit. Validation decodes each literal once more.
      expect(yield* decodes(`{ rows(n: 200) { f(tags: [${`"a" `.repeat(200)}]) } }`)).toEqual([25 * 200, 176, `Argument "tags" ${tooMany}`])
      // With an object around each value there are 401.
      expect(yield* decodes(`{ rows(n: 200) { f(all: [${`{ name: "a" } `.repeat(200)}]) } }`)).toEqual([13 * 200, 188, `Argument "all" ${tooMany}`])
    }))

  it.effect("holds for fields that decode their arguments at the same time, and for each request apart", () =>
    Effect.gen(function*() {
      const count = { started: 0 }
      const Slow = Gql.scalar("Slow", {
        codec: Schema.String.pipe(Schema.decode({
          decode: SchemaGetter.transformEffect((text: string) => Effect.as(Effect.andThen(Effect.sync(() => count.started++), Effect.yieldNow), text)),
          encode: SchemaGetter.transform((text: string) => text)
        }))
      })
      const f = Gql.field({ args: { all: list(Slow) }, output: Int, resolve: () => Effect.succeed(1) })
      const schema = yield* Gql.compile(Gql.schema({ query: { f } }), { concurrency: 8, limits: { inputs: 9 } })
      const operation = yield* Gql.prepare(schema, { document: `{ ${Array.from({ length: 8 }, (_, index) => `f${index}: f(all: ["a", "b"])`).join(" ")} }` })
      count.started = 0
      const results = yield* Effect.all([Gql.execute(schema, { operation }), Gql.execute(schema, { operation })], { concurrency: 2 })
      for (const { data, errors } of results) {
        expect(Object.values(data ?? {}).filter((value) => value === 1)).toHaveLength(3)
        expect(errors).toHaveLength(5)
      }
      expect(count.started).toBe(12)
    }))
})

it.effect("arguments are decoded without a permit, so a resolver that holds the only one can wait for them", () =>
  Effect.gen(function*() {
    const isDecoded = yield* Deferred.make<void>()
    let isRunning = false
    const Slow = Gql.scalar("Slow", {
      codec: Schema.String.pipe(Schema.decode({
        decode: SchemaGetter.transformEffect((text: string) => Effect.as(isRunning ? Deferred.succeed(isDecoded, undefined) : Effect.void, text)),
        encode: SchemaGetter.transform((text: string) => text)
      }))
    })
    const query = {
      waits: Gql.field({ output: Int, resolve: () => Effect.as(Deferred.await(isDecoded), 1) }),
      f: Gql.field({ args: { value: Slow }, output: Int, resolve: () => Effect.succeed(2) })
    }
    const schema = yield* Gql.compile(Gql.schema({ query }), { concurrency: 1 })
    // That decodes the value once too, to validate it.
    const operation = yield* Gql.prepare(schema, { document: `{ waits f(value: "a") }` })
    isRunning = true
    expect(yield* Gql.execute(schema, { operation })).toEqual({ data: { waits: 1, f: 2 } })
  }))
