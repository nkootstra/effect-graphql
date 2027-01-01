import { describe, expect, it, vi } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Logger, Schema, SchemaGetter, SchemaTransformation } from "effect"
import * as Gql from "../../src/index.ts"

/** A field that returns the arguments it received. */
const echo = (args: Gql.Arguments) =>
  Gql.field({ args, output: Gql.nonNull(Gql.String), resolve: (_, received) => Effect.succeed(JSON.stringify(received)) })

/** What the field `echo` received, or the errors as `line:column message`. */
const received = (args: Gql.Arguments, document: string, variables?: Gql.Variables) =>
  Effect.gen(function*() {
    const { data, errors } = yield* Gql.execute(yield* Gql.compile(Gql.schema({ query: { echo: echo(args) } })), { document, variables })
    if (errors === undefined) return JSON.parse(`${data?.["echo"]}`) as unknown
    return errors.map(({ locations = [], message }) => [...locations.map(({ column, line }) => `${line}:${column}`), message].join(" "))
  })

/** The response for a field `value` that returns `value`, with what the library logged about it. */
const returning = <A>(type: Gql.OutputType<A>, value: A) =>
  Effect.gen(function*() {
    const logged: Array<string> = []
    const schema = yield* Gql.compile(Gql.schema({ query: { value: Gql.field({ output: type, resolve: () => Effect.succeed(value) }) } }))
    const response = yield* Gql.execute(schema, { document: "{ value }" }).pipe(
      Effect.provide(Logger.layer([Logger.make(({ message }) => {
        logged.push(String(message))
      })]))
    )
    return { response: JSON.parse(JSON.stringify(response)) as unknown, logged }
  })

const problems = (args: Gql.Arguments) => Effect.map(Effect.flip(Gql.compile(Gql.schema({ query: { echo: echo(args) } }))), ({ message }) => message.split("\n"))

const Role = Gql.enum("Role", { ADMIN: "admin", MEMBER: 2, GUEST: false })

/** A proxy whose first `plain` reads of the prototype say that it is a plain object, and the next one does not. */
const changing = (plain: number) => {
  let reads = 0
  return new Proxy(Object.defineProperty({ public: 1 }, "toJSON", { value: () => ({ private: 1 }) }), {
    getPrototypeOf: () => reads++ === plain ? Date.prototype : Object.prototype
  })
}

describe("an enum", () => {
  it.effect("gives clients the name of the value that a resolver returns", () =>
    Effect.gen(function*() {
      expect((yield* returning(Gql.list(Role), ["admin", 2, false, null])).response).toEqual({ data: { value: ["ADMIN", "MEMBER", "GUEST", null] } })
    }))

  it.effect.each<readonly [string, unknown]>([
    ["a value that it does not have", "owner"],
    ["a name in place of its value", "ADMIN"],
    ["a member of every object", "constructor"]
  ])("masks %s", ([, value]) =>
    Effect.gen(function*() {
      expect(yield* returning(Role, value as "admin")).toEqual({
        response: { errors: [{ message: "The value of this field is not a valid Role", path: ["value"], locations: [{ line: 1, column: 3 }] }], data: { value: null } },
        logged: [expect.stringContaining("A resolver returned a value that is not a valid Role")]
      })
    }))

  it.effect.each<readonly [document: string, variables: Gql.Variables, expected: unknown]>([
    ["{ echo(role: ADMIN) }", {}, { role: "admin", first: 2 }],
    ["{ echo(role: GUEST, first: null) }", {}, { role: false, first: null }],
    ["{ echo(roles: [ADMIN, null, MEMBER]) }", {}, { roles: ["admin", null, 2], first: 2 }],
    ["{ echo(roles: ADMIN) }", {}, { roles: ["admin"], first: 2 }],
    ["query ($role: Role) { echo(role: $role) }", { role: "MEMBER" }, { role: 2, first: 2 }],
    ["query ($role: Role = GUEST) { echo(role: $role, roles: [$role]) }", {}, { role: false, roles: [false], first: 2 }],
    ["{ echo(role: \"ADMIN\") }", {}, ["1:14 This is not a valid value of type \"Role\""]],
    ["{ echo(role: OWNER) }", {}, ["1:14 This is not a valid value of type \"Role\""]],
    ["{ echo(role: constructor) }", {}, ["1:14 This is not a valid value of type \"Role\""]],
    ["{ echo(role: 2) }", {}, ["1:14 This is not a valid value of type \"Role\""]],
    ["{ echo(roles: [ADMIN, admin]) }", {}, ["1:23 This is not a valid value of type \"Role\""]],
    ["query ($role: Role = \"GUEST\") { echo(role: $role) }", {}, ["1:22 This is not a valid value of type \"Role\""]],
    ["query ($role: Role) { echo(role: $role) }", { role: "admin" }, ["1:8 Variable \"$role\" is not a valid Role"]],
    ["query ($role: Role) { echo(role: $role) }", { role: 2 }, ["1:8 Variable \"$role\" is not a valid Role"]],
    ["query ($role: String) { echo(role: $role) }", { role: "ADMIN" }, [
      "1:8 1:36 The variable \"$role\" of type \"String\" cannot be used where \"Role\" is expected"
    ]]
  ])("as an argument: %s with %o", ([document, variables, expected]) =>
    Effect.gen(function*() {
      const args = { role: Role, roles: Gql.list(Role), first: Gql.withDefault(Role, 2) }
      expect(yield* received(args, document, variables)).toEqual(expected)
    }))

  it.effect("ignores later changes to its values", () =>
    Effect.gen(function*() {
      const values: Record<string, string> = { A: "a" }
      const type = Gql.enum("Letter", values)
      values["A"] = "b"
      expect((yield* returning(type, "a")).response).toEqual({ data: { value: "A" } })
      expect(yield* received({ letter: type }, "{ echo(letter: A) }")).toEqual({ letter: "a" })
    }))

  it.effect.each<readonly [string, Gql.ArgumentType<unknown>, ReadonlyArray<string>]>([
    ["no values", Gql.enum("Empty", {}), ["Empty: has no values"]],
    ["the names of other literals", Gql.enum("E", { true: 1, false: 2, null: 3 }), [
      `E.true: "true" cannot be the name of an enum value`,
      `E.false: "false" cannot be the name of an enum value`,
      `E.null: "null" cannot be the name of an enum value`
    ]],
    ["invalid names", Gql.enum("E", { "a-b": 1, __a: 2 }), [
      `E.a-b: "a-b" is not a valid name`,
      `E.__a: "__a" is reserved, because it starts with "__"`
    ]],
    ["one value for two names", Gql.enum("E", { A: 1, B: 2, C: 1 }), [`E.C: has the same value as "A"`]],
    ["a value that is an object, which the types refuse", Gql.enum("E", { A: {} as string }), [
      "E.A: has a value that is not a string, a number or a boolean"
    ]],
    ["the name of a built-in scalar", Gql.enum("Int", { A: 1 }), ["Int: has the name of a built-in scalar"]],
    ["an invalid name of its own", Gql.enum("My Enum", { A: 1 }), [`My Enum: "My Enum" is not a valid name`]]
  ])("is refused with %s", ([, type, expected]) =>
    Effect.gen(function*() {
      expect(yield* problems({ x: type })).toEqual(expected)
    }))
})

/** A count of days, which clients see as text such as `3d`. */
const Days = Gql.scalar("Days", {
  codec: Schema.String.check(Schema.isPattern(/^\d+d$/)).pipe(
    Schema.decodeTo(Schema.Number, SchemaTransformation.transform({ decode: (text) => Number.parseInt(text, 10), encode: (days) => `${days}d` }))
  )
})
const Any = Gql.scalar("Any", { codec: Schema.Json })

/** A scalar whose codec does what the test says, in both directions. */
const behaving = (behavior: () => Effect.Effect<never>) =>
  Gql.scalar("Odd", {
    codec: Schema.String.pipe(Schema.decodeTo(Schema.String, SchemaTransformation.transformEffect<string, string>({ decode: behavior, encode: behavior })))
  })

/** Refuses to decode after `uses` times, and encodes everything. */
const Limited = (uses: number) => {
  let used = 0
  return Gql.scalar("Limited", {
    codec: Schema.String.pipe(Schema.decodeTo(Schema.String.check(Schema.makeFilter((text) => text !== "used up")), SchemaTransformation.transform({
      decode: (text) => used++ < uses ? text : "used up",
      encode: (text) => text
    })))
  })
}

const masked = (name: string) => ({
  response: { errors: [{ message: `The value of this field is not a valid ${name}`, path: ["value"], locations: [{ line: 1, column: 3 }] }], data: { value: null } },
  logged: [expect.stringContaining(`A resolver returned a value that is not a valid ${name}`)]
})

describe("a custom scalar", () => {
  it.effect("encodes what a resolver returns, and decodes arguments and defaults", () =>
    Effect.gen(function*() {
      expect((yield* returning(Gql.list(Days), [3, null])).response).toEqual({ data: { value: ["3d", null] } })
      const args = { wait: Days, every: Gql.withDefault(Gql.nonNull(Days), 7), all: Gql.list(Days) }
      expect(yield* received(args, `{ echo(wait: "2d", all: "1d") }`)).toEqual({ wait: 2, every: 7, all: [1] })
      expect(yield* received(args, "query ($a: Days, $b: Days = \"4d\") { echo(wait: $a, all: [$a, $b, null]) }", { a: "9d" }))
        .toEqual({ wait: 9, every: 7, all: [9, 4, null] })
      expect(yield* received(args, "query ($a: Days) { echo(wait: $a) }", { a: "9" })).toEqual(["1:8 Variable \"$a\" is not a valid Days"])
    }))

  it.effect("checks every literal before a resolver runs, also in other operations and in defaults", () =>
    Effect.gen(function*() {
      const schema = yield* Gql.compile(Gql.schema({
        query: { echo: Gql.field({ args: { wait: Days, all: Gql.list(Days) }, output: Gql.String, resolve: () => Effect.die("It ran") }) }
      }), { limits: { errors: 3 } })
      const document = `query A { echo(wait: "2d") }
query B($a: Days = "x") { echo(wait: $a, all: ["1d", 1, "y"]) }`
      const refused = yield* Effect.flip(Gql.prepare(schema, { document, operationName: "A" }))
      expect(refused).toMatchObject({ phase: "validate" })
      expect(refused.message).toBe([
        "2:20 This is not a valid value of type \"Days\"",
        "2:54 This is not a valid value of type \"Days\"",
        "2:57 This is not a valid value of type \"Days\""
      ].join("\n"))
      expect((yield* Gql.execute(schema, { document, operationName: "A" })).errors).toEqual(refused.errors)

      const more = yield* Effect.flip(Gql.prepare(schema, { document: `{ echo(all: ["a", "b", "c", "d", "e"], missing: 1) }` }))
      expect(more.message).toBe([
        "1:40 \"Query.echo\" has no argument \"missing\"",
        "1:14 This is not a valid value of type \"Days\"",
        "1:19 This is not a valid value of type \"Days\"",
        "The document has more than 3 errors"
      ].join("\n"))
    }))

  it.effect.each<readonly [literal: string, expected: unknown]>([
    [`{a: 1, b: [1.5, "x", true, null], __proto__: {c: -0.0}}`, JSON.parse(`{"a":1,"b":[1.5,"x",true,null],"__proto__":{"c":0}}`)],
    ["[]", []],
    ["9007199254740991", 9007199254740991],
    ["null", null],
    ["9007199254740992", "1:13 This is not a valid value of type \"Any\""],
    ["1e999", "1:13 This is not a valid value of type \"Any\""],
    ["RED", "1:13 This is not a valid value of type \"Any\""],
    ["{a: [RED]}", "1:13 This is not a valid value of type \"Any\""],
    ["{a: 1, b: {a: 1, a: 2}}", "1:24 1:30 An input object has more than one field \"a\""]
  ])("reads the literal %s as JSON", ([literal, expected]) =>
    Effect.gen(function*() {
      const result = yield* received({ any: Any }, `{ echo(any: ${literal}) }`)
      expect(result).toEqual(typeof expected === "string" ? [expected] : { any: expected })
    }))

  it.effect("puts variables in the literals around them, as the client sent them", () =>
    Effect.gen(function*() {
      const args = { any: Any, wait: Days }
      const document = `query ($a: Days, $b: Any, $c: Int = 5) { echo(wait: $a, any: {a: $a, b: $b, list: [$a, $b, $c, {b: $b}]}) }`
      expect(yield* received(args, document, { a: "2d", b: { x: [1] } }))
        .toEqual({ wait: 2, any: { a: "2d", b: { x: [1] }, list: ["2d", { x: [1] }, 5, { b: { x: [1] } }] } })
      // A field of an object is left out, and an item of a list cannot be.
      expect(yield* received(args, document, { c: null })).toEqual({ any: { list: [null, null, null, {}] } })
      expect(yield* received(args, "query ($a: Int) { echo(any: {a: $a, b: $c}) }"))
        .toEqual(["1:40 The operation does not define the variable \"$c\""])
      expect(yield* received({ days: Gql.list(Gql.scalar("Bag", { codec: Schema.Record(Schema.String, Schema.Int) })) },
        "query ($a: Any, $b: Bag) { echo(days: [$b, {a: $b}]) }", {})).toEqual(["1:12 The schema has no type \"Any\"", "1:8 The operation does not use the variable \"$a\""])
    }))

  it.effect("reads a literal with a variable when the operation runs, because only the codec knows whether the value fits", () =>
    Effect.gen(function*() {
      const calls: Array<string> = []
      const field = (type: Gql.InputType<unknown>, name: string) =>
        Gql.field({
          args: { v: type },
          output: Gql.String,
          resolve: (_, { v }) => Effect.sync(() => {
            calls.push(name)
            return JSON.stringify(v)
          })
        })
      const schema = yield* Gql.compile(Gql.schema({
        query: {
          bag: field(Gql.scalar("Bag", { codec: Schema.Record(Schema.String, Schema.Int) }), "bag"),
          text: field(Gql.scalar("Text", { codec: Schema.String }), "text"),
          other: field(Gql.Int, "other")
        }
      }))
      expect(yield* Gql.execute(schema, { document: "query ($i: Int!) { bag(v: {a: $i}) text(v: [$i]) other }", variables: { i: 1 } })).toEqual({
        errors: [{ message: "Argument \"v\" is not a valid Text", path: ["text"], locations: [{ line: 1, column: 36 }] }],
        data: { bag: `{"a":1}`, text: null, other: null }
      })
      expect(calls).toEqual(["bag", "other"])
      // The rules for variables hold before anything runs.
      calls.length = 0
      const refused = yield* Effect.flip(Gql.prepare(schema, { document: "query ($unused: Int) { bag(v: {a: $nope}) }" }))
      expect(refused.message.split("\n")).toEqual(["1:35 The operation does not define the variable \"$nope\"", "1:8 The operation does not use the variable \"$unused\""])
      expect(calls).toEqual([])
    }))

  it.effect("refuses a literal that a variable makes wrong, at the argument", () =>
    Effect.gen(function*() {
      const Bag = Gql.scalar("Bag", { codec: Schema.Record(Schema.String, Schema.Int) })
      const document = "query ($a: Bag, $text: String) { echo(bag: {a: $text}, other: $a) }"
      expect(yield* received({ bag: Bag, other: Bag }, document, { text: "private" })).toEqual(["1:34 Argument \"bag\" is not a valid Bag"])
    }))

  it.effect("refuses a literal that no value of its variables makes right, before anything runs", () =>
    Effect.gen(function*() {
      const document = "query ($x: Int) { echo(any: {a: RED, b: [$x, 9007199254740992]}) }"
      expect(yield* received({ any: Any }, document, { x: 1 })).toEqual(["1:29 This is not a valid value of type \"Any\""])
      // Only the function knows what it accepts, so it reads the literal when the variable has its value.
      const Own = Gql.scalar("Own", { codec: Schema.Json, literal: (literal) => literal.kind === "List" && literal.items[0]?.kind === "Variable" ? "own" : undefined })
      expect(yield* received({ own: Own }, "query ($x: Int) { echo(own: [$x]) }", { x: 1 })).toEqual({ own: "own" })
    }))

  it.effect("reads an enum value in a variable the same, whether it is sent or a default", () =>
    Effect.gen(function*() {
      const args = { any: Any, role: Role }
      const document = "query ($r: Role = ADMIN, $l: [Role] = [ADMIN]) { echo(any: {r: $r, l: $l}, role: $r) }"
      const expected = { any: { r: "ADMIN", l: ["ADMIN"] }, role: "admin" }
      expect(yield* received(args, document)).toEqual(expected)
      expect(yield* received(args, document, { r: "ADMIN", l: ["ADMIN"] })).toEqual(expected)
    }))

  it.effect("reads the default of a variable once, however often it is used", () =>
    Effect.gen(function*() {
      const seen = new Set<unknown>()
      const field = Gql.field({
        args: { any: Any },
        output: Gql.Boolean,
        resolve: (_, { any }) => Effect.sync(() => {
          for (const item of any as ReadonlyArray<unknown>) seen.add(item)
          return true
        })
      })
      const schema = yield* Gql.compile(Gql.schema({ query: { field } }))
      const document = `query ($x: Any = {a: [1]}) { a: field(any: [${"$x ".repeat(100)}]) b: field(any: [$x]) }`
      expect(yield* Gql.execute(schema, { document })).toEqual({ data: { a: true, b: true } })
      expect(seen.size).toBe(1)
    }))

  it.effect("returns plain JSON, also for an object with a hidden toJSON", () =>
    Effect.gen(function*() {
      const value = { public: 1 }
      Object.defineProperty(value, "toJSON", { value: () => ({ private: 1 }) })
      // An array can hide an index, and the item is still in the response.
      const items: Array<Schema.Json> = []
      Object.defineProperty(items, "0", { value })
      const list = Object.assign([value], { keys: () => [].values() })
      for (const output of [[value], items, list]) {
        expect(JSON.stringify((yield* returning(Any, output)).response)).toBe(`{"data":{"value":[{"public":1}]}}`)
      }
    }))

  it.effect("refuses an object that stops being a plain one while it is read", () =>
    Effect.gen(function*() {
      const responses = new Set<string>()
      // The codec and the library each read it a few times, more often inside another value, and the change can be at any of them.
      for (let plain = 0; plain < 20; plain++) {
        for (const output of [changing(plain), [changing(plain)], { part: changing(plain) }]) {
          responses.add(JSON.stringify((yield* returning(Any, output)).response))
        }
      }
      // Some of the changes come before the library makes its copy, and some come after it.
      expect([...responses].toSorted()).toEqual([
        `{"data":{"value":[{"public":1}]}}`,
        `{"data":{"value":{"part":{"public":1}}}}`,
        `{"data":{"value":{"public":1}}}`,
        `{"errors":[{"message":"The value of this field is not a valid Any","path":["value"],"locations":[{"line":1,"column":3}]}],"data":{"value":null}}`
      ])
    }))

  it.effect("keeps a default as it is, also when the codec changes what it decodes", () =>
    Effect.gen(function*() {
      const Items = Gql.scalar("Items", {
        codec: Schema.Json.pipe(Schema.decode({
          decode: SchemaGetter.transform((items) => {
            ;(items as Array<Schema.Json>).push("changed")
            return items
          }),
          encode: SchemaGetter.passthrough()
        }))
      })
      expect(yield* received({ items: Gql.withDefault(Items, ["a"]) }, "{ echo }")).toEqual({ items: ["a", "changed"] })
    }))

  it.effect("checks what it returns, also when reading a value again gives something else", () =>
    Effect.gen(function*() {
      let reads = 0
      const value = { get n() {
        // The codec reads it first, and then the library makes the copy that it checks.
        return ++reads <= 2 ? 1 : () => "private"
      } }
      expect((yield* returning(Any, value as unknown as Schema.Json)).response).toEqual({ data: { value: { n: 1 } } })
    }))

  it.effect("copies a part once that is in more than one place", () =>
    Effect.gen(function*() {
      // Each level has the one below it twice, so a copy of each place would have 2 ** 60 parts.
      let shared: Schema.Json = [1]
      for (let level = 0; level < 60; level++) shared = [shared, shared]
      const field = Gql.field({ output: Any, resolve: () => Effect.succeed(shared) })
      const { data } = yield* Gql.execute(yield* Gql.compile(Gql.schema({ query: { field } })), { document: "{ field }" })
      let own = 0
      let original: unknown = shared
      for (let part: unknown = data?.["field"]; Array.isArray(part) && Array.isArray(original); part = part[0], original = original[0]) {
        if (part !== original) own++
      }
      expect(own).toBe(61)
    }))

  it.effect("copies a part of a default once that is in more than one place", () =>
    Effect.gen(function*() {
      // A copy of each place would have more than 1,000 lists.
      let shared: Schema.Json = [1]
      for (let level = 0; level < 10; level++) shared = [shared, shared]
      const lists = new Set<unknown>()
      const field = Gql.field({ args: { any: Gql.withDefault(Any, shared) }, output: Gql.Int, resolve: (_, { any }) => Effect.sync(() => lists.add(any).size) })
      expect(yield* Gql.execute(yield* Gql.compile(Gql.schema({ query: { field } })), { document: "{ field }" })).toEqual({ data: { field: 1 } })
      for (const list of lists) if (Array.isArray(list)) for (const part of list) if (Array.isArray(part)) lists.add(part)
      expect(lists.size).toBe(11)
      expect(lists.has(shared)).toBe(false)
    }))

  it.effect.each<readonly [name: string, value: Schema.Json, reason: string]>([
    ["has a part in too many places", Array.from({ length: 60 }).reduce<Schema.Json>((part) => [part, part], 1), "it would have more than 1000000 characters"],
    ["has a key that is not a name", { "a-b": 1 }, "it has a key that is not a valid name"],
    ["has half of a surrogate pair", ["\uD83D"], "it has text that is not valid Unicode"]
  ])("has no default that the language cannot express: %s", ([, value, reason]) =>
    Effect.gen(function*() {
      const field = Gql.field({ args: { any: Gql.withDefault(Any, value) }, output: Any, resolve: () => Effect.succeed(1) })
      const { message } = yield* Effect.flip(Gql.compile(Gql.schema({ query: { field } })))
      expect(message).toBe(`Query.field(any:): has a default that the GraphQL language cannot express, because ${reason}`)
    }))

  it.effect("reads a long number in a default once, however often it is used", () =>
    Effect.gen(function*() {
      const text = `1.${"0".repeat(10_000)}`
      let conversions = 0
      vi.stubGlobal("Number", new Proxy(Number, {
        apply: (target, self, args: [unknown]) => {
          if (args[0] === text) conversions++
          return Reflect.apply(target, self, args)
        }
      }))
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()))
      const field = Gql.field({ args: { any: Any }, output: Any, resolve: (_, { any }) => Effect.succeed(any ?? null) })
      const schema = yield* Gql.compile(Gql.schema({ query: { field } }))
      const run = (uses: number) => Gql.execute(schema, { document: `query ($x: Float = ${text}) { field(any: [${"$x ".repeat(uses)}]) }` })
      expect(yield* run(1)).toEqual({ data: { field: [1] } })
      const once = conversions
      expect(once).toBeGreaterThan(0)
      yield* run(100)
      expect(conversions).toBe(2 * once)
    }))

  it.effect("has a default as deep as JSON can be", () =>
    Effect.gen(function*() {
      let deep: Schema.Json = 1
      for (let level = 0; level < 100_000; level++) deep = [deep]
      const field = Gql.field({
        args: { any: Gql.withDefault(Any, deep) },
        output: Gql.Int,
        resolve: (_, { any }) => Effect.sync(() => {
          let levels = 0
          for (let current = any; typeof current === "object"; current = (current as ReadonlyArray<Schema.Json>)[0] ?? null) levels++
          return levels
        })
      })
      expect(yield* Gql.execute(yield* Gql.compile(Gql.schema({ query: { field } })), { document: "{ field }" })).toEqual({ data: { field: 100_000 } })
    }), 30_000)

  it.effect("reads literals with its own function, when it has one", () =>
    Effect.gen(function*() {
      const seen: Array<Gql.Literal> = []
      const Big = Gql.scalar("Big", {
        codec: Schema.BigIntFromString,
        literal: (literal) => {
          seen.push(literal)
          return literal.kind === "Int" ? literal.text : undefined
        }
      })
      const schema = yield* Gql.compile(Gql.schema({
        query: { next: Gql.field({ args: { big: Gql.nonNull(Big) }, output: Big, resolve: (_, { big }) => Effect.succeed(big + 1n) }) }
      }))
      expect(yield* Gql.execute(schema, { document: "{ next(big: 12345678901234567890) }" })).toEqual({ data: { next: "12345678901234567891" } })
      expect(yield* Effect.flip(Gql.prepare(schema, { document: `{ next(big: "1") }` }))).toMatchObject({ phase: "validate" })
      seen.length = 0
      yield* Gql.execute(schema, { document: "query ($a: Big, $b: Big = 3) { next(big: [A, {a: $a, b: $b, c: 1.0, d: true}]) }", variables: { a: "7" } })
      expect(seen).toContainEqual({
        kind: "List",
        items: [{ kind: "Enum", name: "A" }, {
          kind: "Object",
          fields: [
            { name: "a", value: { kind: "Variable", value: "7" } },
            { name: "b", value: { kind: "Int", text: "3" } },
            { name: "c", value: { kind: "Float", text: "1.0" } },
            { name: "d", value: { kind: "Boolean", value: true } }
          ]
        }]
      })
    }))

  it.effect.each<readonly [string, () => Effect.Effect<never>]>([
    ["dies", () => Effect.die("private")],
    ["throws", () => {
      throw new Error("private")
    }],
    ["interrupts itself", () => Effect.interrupt]
  ])("whose codec %s only fails the value", ([, behavior]) =>
    Effect.gen(function*() {
      const Odd = behaving(behavior)
      expect(yield* returning(Odd, "a")).toEqual(masked("Odd"))
      expect(yield* received({ x: Odd }, `{ echo(x: "a") }`)).toEqual(["1:11 This is not a valid value of type \"Odd\""])
      expect(yield* received({ x: Odd }, `query ($x: Odd) { echo(x: $x) }`, { x: "a" })).toEqual(["1:8 Variable \"$x\" is not a valid Odd"])
      expect(yield* problems({ x: Gql.withDefault(Odd, "a") })).toEqual(["Query.echo(x:): has a default that is not a valid Odd"])
    }))

  it.effect("logs a defect in its codec, because the client only learns that the value is wrong", () =>
    Effect.gen(function*() {
      const logged: Array<string> = []
      yield* received({ x: behaving(() => Effect.die("private")), any: Days }, `query ($x: Odd, $y: Days) { echo(x: $x, any: $y) }`, { x: "a", y: "b" }).pipe(
        Effect.provide(Logger.layer([Logger.make(({ message }) => {
          logged.push(String(message))
        })]))
      )
      expect(logged).toEqual([expect.stringContaining("The scalar Odd failed to read a value")])
    }))

  it.effect.each<readonly [string, unknown]>([
    ["no number", Number.NaN],
    ["null", null],
    ["a date", new Date(0)],
    ["undefined inside an object", { a: undefined }],
    ["an object that contains itself", (() => {
      const loop: Record<string, unknown> = {}
      loop["self"] = loop
      return loop
    })()]
  ])("whose codec returns %s fails the field, because a response cannot have that", ([, encoded]) =>
    Effect.gen(function*() {
      const Loose = Gql.scalar("Loose", {
        codec: Schema.Any.pipe(Schema.decodeTo(Schema.String, SchemaTransformation.transform({ decode: () => "", encode: () => encoded as string }))) as Schema.Codec<string, string>
      })
      expect(yield* returning(Loose, "a")).toEqual(masked("Loose"))
    }))

  it.effect("does not decode to null, which would reach an argument that forbids it", () =>
    Effect.gen(function*() {
      const nothing = SchemaTransformation.transform<string | null, string>({ decode: () => null, encode: () => "" })
      const Empty = Gql.scalar("Empty", { codec: Schema.String.pipe(Schema.decodeTo(Schema.NullOr(Schema.String), nothing)) })
      expect(yield* received({ x: Gql.nonNull(Empty) }, `{ echo(x: "") }`)).toEqual(["1:11 This is not a valid value of type \"Empty!\""])
    }))

  it.effect("gives each use of a default its own copy", () =>
    Effect.gen(function*() {
      const start = { n: 1, list: [{ n: 1 }] }
      const count = Gql.field({
        args: { any: Gql.withDefault(Any, start) },
        output: Gql.String,
        resolve: (_, { any }) =>
          Effect.sync(() => {
            const text = JSON.stringify(any)
            const own = any as unknown as { n: number; list: Array<{ n: number }> }
            own.n += 100
            own.list.push({ n: 2 })
            return text
          })
      })
      const schema = yield* Gql.compile(Gql.schema({ query: { count } }))
      start.n = 42
      const text = `{"n":1,"list":[{"n":1}]}`
      expect(yield* Gql.execute(schema, { document: "{ a: count b: count }" })).toEqual({ data: { a: text, b: text } })
      expect(yield* Gql.execute(schema, { document: "{ count }" })).toEqual({ data: { count: text } })
      expect(start).toEqual({ n: 42, list: [{ n: 1 }] })
    }))

  it.effect("does not read a variable for each literal that uses it, apart from what the codec reads", () =>
    Effect.gen(function*() {
      const Blind = Gql.scalar("Blind", { codec: Schema.Any as Schema.Codec<Schema.Json> })
      const readsOf = (uses: number) =>
        Effect.gen(function*() {
          let reads = 0
          const big = { get a() {
            reads++
            return 1
          } }
          const field = Gql.field({ args: { x: Blind }, output: Gql.Boolean, resolve: () => Effect.succeed(true) })
          const schema = yield* Gql.compile(Gql.schema({ query: { field } }))
          const document = `query ($x: Blind) { field(x: [${"$x ".repeat(uses)}]) }`
          expect(yield* Gql.execute(schema, { document, variables: { x: big } })).toEqual({ data: { field: true } })
          return reads
        })
      expect(yield* readsOf(100)).toBe(yield* readsOf(1))
    }))

  it.effect("with a default that it does not decode again fails compilation, or else only the field", () =>
    Effect.gen(function*() {
      expect(yield* problems({ x: Gql.withDefault(Limited(0), "a") })).toEqual(["Query.echo(x:): has a default that is not a valid Limited"])
      expect(yield* received({ x: Gql.withDefault(Limited(1), "a") }, "{ echo }")).toEqual(["1:3 Argument \"x\" is not a valid Limited"])
      expect(yield* received({ x: Gql.withDefault(Limited(2), "a") }, "{ echo }")).toEqual({ x: "a" })
    }))

  it.effect("stops encoding when the request is interrupted", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()
      const Slow = behaving(() => Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
      ))
      const schema = yield* Gql.compile(Gql.schema({ query: { value: Gql.field({ output: Slow, resolve: () => Effect.succeed("a") }) } }))
      const request = yield* Effect.forkChild(Gql.execute(schema, { document: "{ value }" }))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(request)
      yield* Deferred.await(stopped)
      expect(Exit.hasInterrupts(yield* Fiber.await(request))).toBe(true)
    }))

  it.effect("is refused with the name of a built-in scalar, and with a default that it cannot decode", () =>
    Effect.gen(function*() {
      const codec = Schema.String
      expect(yield* problems({ x: Gql.scalar("Int", { codec }), y: Gql.scalar("No Name", { codec }) })).toEqual([
        "Int: has the name of a built-in scalar",
        `No Name: "No Name" is not a valid name`
      ])
      expect(yield* problems({ x: Gql.withDefault(Days, 1.5) })).toEqual(["Query.echo(x:): has a default that is not a valid Days"])
      expect(yield* problems({ x: Gql.scalar("Twice", { codec }), y: Gql.scalar("Twice", { codec }) }))
        .toEqual([`Query.echo(y:): refers to a second type with the name "Twice"`])
    }))
})
