import { describe, expect, it } from "@effect/vitest"
import { Effect, Result, Schema } from "effect"
import * as Gql from "../../src/index.ts"
import { definition } from "../../src/internal/definition.ts"
import { parseDocument } from "../../src/internal/language/parser.ts"
import { makeLocator } from "../../src/internal/language/source.ts"
import type { ArgumentPlan } from "../../src/internal/registry.ts"
import { validate } from "../../src/internal/validation.ts"
import { generateDocument, seededRandom } from "../fixtures/documents.ts"

const Domain = Schema.Struct({})
const returns = <A>(output: Gql.OutputType<A>, args: Gql.Arguments = {}) =>
  Gql.field({ args, output, resolve: () => Effect.die("Validation runs no resolver") })

/**
 * type Query {
 *   user(id: ID!): User
 *   users(ids: [ID!], first: Int! = 10): [User!]!
 *   value(int: Int, float: Float, text: String, on: Boolean, id: ID, numbers: [Int], matrix: [[Int!]], needed: [Int!]! = [1]): String
 * }
 * type User { name: String!  friend(first: Int): User }
 */
const User: Gql.ObjectType<{}> = Gql.object("User", Domain, () => ({
  name: returns(Gql.nonNull(Gql.String)),
  friend: returns(User, { first: Gql.Int })
}))
const schema = Gql.schema({
  query: {
    user: returns(User, { id: Gql.nonNull(Gql.ID) }),
    users: returns(Gql.nonNull(Gql.list(Gql.nonNull(User))), {
      ids: Gql.list(Gql.nonNull(Gql.ID)),
      first: Gql.withDefault(Gql.nonNull(Gql.Int), 10)
    }),
    value: returns(Gql.String, {
      int: Gql.Int,
      float: Gql.Float,
      text: Gql.String,
      on: Gql.Boolean,
      id: Gql.ID,
      numbers: Gql.list(Gql.Int),
      matrix: Gql.list(Gql.list(Gql.nonNull(Gql.Int))),
      needed: Gql.withDefault(Gql.nonNull(Gql.list(Gql.nonNull(Gql.Int))), [1])
    })
  }
})

const withArguments = (args: Gql.Arguments) => Gql.field({ args, output: Gql.Int, resolve: () => Effect.succeed(1) })

/** Each violation as `line:column [line:column] message`. */
const check = (text: string, maximum = 100, declaration = schema) =>
  Effect.gen(function*() {
    const types = (yield* Gql.compile(declaration))[definition]
    const document = parseDocument(text, { bytes: 10_000_000, tokens: 10_000_000, depth: 200, selections: 1, errors: 100 })
    if (Result.isFailure(document)) throw new Error(`${document.failure.message} in ${text}`)
    const locate = makeLocator(text)
    const { unsupported, violations } = validate(document.success, types, { depth: 200, selections: 1_000_000, errors: maximum })
    const lines = violations.map(({ message, offsets }) =>
      [...offsets.map(locate).map(({ column, line }) => `${line}:${column}`), message].join(" ")
    )
    return { unsupported, lines }
  })

const accepts = (name: string, documents: ReadonlyArray<string>) =>
  it.effect.each(documents)(`${name}: %s`, (text) =>
    Effect.gen(function*() {
      expect(yield* check(text)).toEqual({ unsupported: false, lines: [] })
    }))
const rejects = (cases: ReadonlyArray<readonly [document: string, ...violations: ReadonlyArray<string>]>) =>
  it.effect.each(cases)("rejects %s", ([text, ...lines]) =>
    Effect.gen(function*() {
      expect(yield* check(text)).toEqual({ unsupported: false, lines })
    }))

describe("operations", () => {
  accepts("accepts", ["{ value }", "query { value }", "query A { value } query B { value }"])
  rejects([
    ["{ value } { value }", "1:1 An operation without a name must be the only operation", "1:11 An operation without a name must be the only operation"],
    ["query A { value } { value }", "1:19 An operation without a name must be the only operation"],
    ["query A { value } query B { value } query A { value }", "1:7 1:43 There is more than one operation with the name \"A\""],
    ["query A { value } query B { missing }", "1:29 The type \"Query\" has no field \"missing\""],
    ["{ value } type Query { a: Int }", "1:11 A request cannot define types"],
    ["{ value @a } type Query { a: Int }", "1:14 A request cannot define types"]
  ])
})

describe("fields", () => {
  accepts("accepts", ["{ user(id: 1) { name friend { name } } users { name } }", "{ user(id: 1) {} }", "{}"])
  rejects([
    ["{ missing { other } value }", "1:3 The type \"Query\" has no field \"missing\""],
    ["{ user(id: 1) { nam } }", "1:17 The type \"User\" has no field \"nam\""],
    ["{ __proto__ }", "1:3 The type \"Query\" has no field \"__proto__\""],
    ["{ constructor }", "1:3 The type \"Query\" has no field \"constructor\""],
    // Only the root of an operation has this field.
    ["{ user(id: 1) { __schema { x } } }", "1:17 The type \"User\" has no field \"__schema\""],
    ["{ value { name } }", "1:9 \"Query.value\" has no fields to select, because its type is \"String\""],
    ["{ value {} }", "1:9 \"Query.value\" has no fields to select, because its type is \"String\""],
    ["{ users }", "1:3 \"Query.users\" needs a selection of the fields of \"User\""],
    ["{ a: missing\n  b: users { c: missing } }", "1:3 The type \"Query\" has no field \"missing\"", "2:14 The type \"User\" has no field \"missing\""]
  ])
})

describe("arguments", () => {
  accepts("accepts", ["{ user(id: 1) { name } }", "{ users { name } }", "{ users(ids: null, first: 1) { name } }"])
  rejects([
    ["{ user { name } }", "1:3 \"Query.user\" needs the argument \"id\" of type \"ID!\""],
    ["{ user(id: null) { name } }", "1:12 A value of type \"ID!\" cannot be null"],
    // A default is for an argument that is left out.
    ["{ users(first: null) { name } }", "1:16 A value of type \"Int!\" cannot be null"],
    ["{ value(other: 1, constructor: 2) }", "1:9 \"Query.value\" has no argument \"other\"", "1:19 \"Query.value\" has no argument \"constructor\""],
    ["{ value(int: 1, int: 1) }", "1:9 1:17 \"Query.value\" has more than one argument \"int\""]
  ])
})

describe("literals", () => {
  accepts("accepts", [
    "{ value(int: 2147483647) }",
    "{ value(int: -2147483648) }",
    "{ value(float: 1) }",
    "{ value(float: -1.5e3) }",
    "{ value(float: 0.1) }",
    "{ value(float: 9007199254740993) }",
    "{ value(float: 5e-324) }",
    "{ value(float: -0.00e-999) }",
    "{ value(text: \"\") }",
    "{ value(text: \"\"\"a\"\"\") }",
    "{ value(on: false) }",
    "{ value(id: \"a\") }",
    "{ value(id: 123456789012345678901234567890) }",
    "{ value(int: null) }",
    "{ value(matrix: [[1, 2], null, []]) }",
    "{ value(matrix: 1) }",
    "{ value(matrix: [1, [2]]) }",
    "{ value(needed: 1) }"
  ])
  rejects([
    ["{ value(int: 2147483648) }", "1:14 This is not a valid value of type \"Int\""],
    ["{ value(int: -2147483649) }", "1:14 This is not a valid value of type \"Int\""],
    ["{ value(int: 1.0) }", "1:14 This is not a valid value of type \"Int\""],
    ["{ value(int: \"1\") }", "1:14 This is not a valid value of type \"Int\""],
    ["{ value(float: 1e999) }", "1:16 This is not a valid value of type \"Float\""],
    ["{ value(float: 1e-999) }", "1:16 This is not a valid value of type \"Float\""],
    ["{ value(float: -0.01e-999) }", "1:16 This is not a valid value of type \"Float\""],
    ["{ value(float: \"1\") }", "1:16 This is not a valid value of type \"Float\""],
    ["{ value(text: 1) }", "1:15 This is not a valid value of type \"String\""],
    ["{ value(text: RED) }", "1:15 This is not a valid value of type \"String\""],
    ["{ value(text: {a: 1}) }", "1:15 This is not a valid value of type \"String\""],
    ["{ value(text: [\"a\"]) }", "1:15 This is not a valid value of type \"String\""],
    ["{ value(on: 0) }", "1:13 This is not a valid value of type \"Boolean\""],
    ["{ value(on: \"true\") }", "1:13 This is not a valid value of type \"Boolean\""],
    ["{ value(id: 4.0) }", "1:13 This is not a valid value of type \"ID\""],
    ["{ value(id: true) }", "1:13 This is not a valid value of type \"ID\""],
    ["{ value(matrix: [[1, null], \"a\"]) }", "1:22 A value of type \"Int!\" cannot be null", "1:29 This is not a valid value of type \"[Int!]\""],
    ["{ value(needed: null) }", "1:17 A value of type \"[Int!]!\" cannot be null"],
    ["query ($a: Int = \"1\", $b: Int! = null) { value(int: $a) b: value(int: $b) }",
      "1:18 This is not a valid value of type \"Int\"",
      "1:34 A value of type \"Int!\" cannot be null"]
  ])
})

describe("variables", () => {
  accepts("accepts", [
    "query ($id: ID!) { user(id: $id) { name } }",
    "query ($a: Int!) { value(int: $a) }",
    "query ($a: Int! = 1) { value(int: $a) }",
    // One of the two has a default, so a missing variable is no problem.
    "query ($id: ID = 1) { user(id: $id) { name } }",
    "query ($first: Int) { users(first: $first) { name } }",
    "query ($ids: [ID!]) { users(ids: $ids) { name } }",
    "query ($ids: [ID!]!) { users(ids: $ids) { name } }",
    "query ($id: ID!) { users(ids: [1, $id]) { name } }",
    "query ($a: [Int!]) { value(matrix: [$a, [1]]) }",
    "query ($on: Boolean) { value(on: $on) }",
    "query A($a: Int) { value(int: $a) } query B($a: String) { value(text: $a) }"
  ])
  rejects([
    ["{ value(int: $a) }", "1:14 The operation does not define the variable \"$a\""],
    ["query A($a: Int) { value(int: $a) } query B { value(int: $a) }", "1:58 The operation \"B\" does not define the variable \"$a\""],
    // A variable also has to exist where the rest is wrong.
    ["{ missing(x: [{y: $a}]) }", "1:19 The operation does not define the variable \"$a\"", "1:3 The type \"Query\" has no field \"missing\""],
    ["query ($a: Int, $b: Int) { value(int: $a) }", "1:17 The operation does not use the variable \"$b\""],
    ["query ($a: Int, $a: Int) { value(int: $a) }", "1:8 1:17 There is more than one variable with the name \"$a\""],
    ["query ($a: [Nope!]) { value(int: $a) }", "1:13 The schema has no type \"Nope\""],
    ["query ($a: User) { value(int: $a) }", "1:12 The variable \"$a\" cannot have the type \"User\", because that is not an input type"],
    ["query ($a: String) { value(int: $a) }", "1:8 1:33 The variable \"$a\" of type \"String\" cannot be used where \"Int\" is expected"],
    ["query ($a: Int) { value(float: $a) }", "1:8 1:32 The variable \"$a\" of type \"Int\" cannot be used where \"Float\" is expected"],
    ["query ($id: ID) { user(id: $id) { name } }", "1:8 1:28 The variable \"$id\" of type \"ID\" cannot be used where \"ID!\" is expected"],
    ["query ($id: ID = null) { user(id: $id) { name } }", "1:8 1:35 The variable \"$id\" of type \"ID\" cannot be used where \"ID!\" is expected"],
    ["query ($ids: [ID]) { users(ids: $ids) { name } }", "1:8 1:33 The variable \"$ids\" of type \"[ID]\" cannot be used where \"[ID!]\" is expected"],
    // The brackets may only be left out for a literal.
    ["query ($id: ID!) { users(ids: $id) { name } }", "1:8 1:31 The variable \"$id\" of type \"ID!\" cannot be used where \"[ID!]\" is expected"],
    ["query ($a: Int) { value(numbers: $a) }", "1:8 1:34 The variable \"$a\" of type \"Int\" cannot be used where \"[Int]\" is expected"],
    ["query ($a: [Int]) { value(int: $a) }", "1:8 1:32 The variable \"$a\" of type \"[Int]\" cannot be used where \"Int\" is expected"],
    // The default of the argument is not for one item of its list.
    ["query ($a: Int) { value(needed: [$a]) }", "1:8 1:34 The variable \"$a\" of type \"Int\" cannot be used where \"Int!\" is expected"],
    ["query ($a: String) { value(needed: $a) }", "1:8 1:36 The variable \"$a\" of type \"String\" cannot be used where \"[Int!]!\" is expected"]
  ])
})

it.effect("checks one item for any number of lists", () =>
  Effect.gen(function*() {
    let type: Gql.InputType<unknown> = Gql.Int
    for (let depth = 0; depth < 50_000; depth++) type = Gql.list(type as Gql.InputOutputType<unknown>)
    const deep = Gql.schema({ query: { a: returns(Gql.String, { x: type }) } })
    expect((yield* check("{ a(x: 1) }", 100, deep)).lines).toEqual([])
    expect((yield* check("{ a(x: true) }", 100, deep)).lines).toEqual([expect.stringMatching(/^1:8 This is not a valid value/)])
  }))

it.effect("knows the built-in scalars that no field of the schema uses", () =>
  Effect.gen(function*() {
    const small = Gql.schema({ query: { name: returns(Gql.String) } })
    expect((yield* check("query ($a: Float, $b: Nope) { name }", 100, small)).lines).toEqual([
      "1:23 The schema has no type \"Nope\"",
      "1:8 The operation does not use the variable \"$a\"",
      "1:19 The operation does not use the variable \"$b\""
    ])
  }))

describe("fields with the same response key", () => {
  accepts("accepts", [
    "{ value value }",
    "{ value(int: 1, on: true) value(on: true int: 1) }",
    "{ value(text: \"a\") value(text: \"\"\"a\"\"\") }",
    "query ($a: Int) { value(int: $a) value(int: $a) }",
    "{ user(id: 1) { name } user(id: 1) { friend { name } } }",
    "{ a: user(id: 1) { b: name } c: user(id: 1) { b: friend { name } } }"
  ])
  rejects([
    ["{ a: value a: users { name } }", "1:3 1:12 The selections of \"a\" are different fields, so one of them needs another alias"],
    ["{ value: users { name } value }", "1:3 1:25 The selections of \"value\" are different fields, so one of them needs another alias"],
    ["{ value(int: 1) value }", "1:3 1:17 The selections of \"value\" have different arguments, so one of them needs another alias"],
    ["{ value(int: 1) value(int: 1) value(int: 2) }", "1:3 1:31 The selections of \"value\" have different arguments, so one of them needs another alias"],
    ["{ value(id: 1) value(id: \"1\") }", "1:3 1:16 The selections of \"value\" have different arguments, so one of them needs another alias"],
    ["{ value(on: true) value(on: false) }", "1:3 1:19 The selections of \"value\" have different arguments, so one of them needs another alias"],
    ["{ value(int: null) value(id: null) }", "1:3 1:20 The selections of \"value\" have different arguments, so one of them needs another alias"],
    ["{ value(matrix: [1, 2]) value(matrix: [2, 1]) }", "1:3 1:25 The selections of \"value\" have different arguments, so one of them needs another alias"],
    ["query ($a: Int, $b: Int) { value(int: $a) value(int: $b) }", "1:28 1:43 The selections of \"value\" have different arguments, so one of them needs another alias"],
    // The two are in different selection sets that merge.
    ["{ user(id: 1) { a: name } user(id: 1) { a: friend { name } } }", "1:17 1:41 The selections of \"a\" are different fields, so one of them needs another alias"],
    ["{ users { friend { a: name } friend { a: friend { name } } } }", "1:20 1:39 The selections of \"a\" are different fields, so one of them needs another alias"]
  ])
})

describe("features outside the supported subset", () => {
  it.effect.each<readonly [string, ...ReadonlyArray<string>]>([
    ["{ ...F @a ... @b { __schema { x } } } fragment F on Query @c { value @d __type(name: \"A\") { x } }", ...[
      "1:8 Directives", "1:15 Directives", "1:20 Introspection fields", "1:59 Directives", "1:70 Directives", "1:73 Introspection fields"
    ].map((line) => `${line} are not supported yet`)],
    ["{ value @skip(if: true) }", "1:9 Directives are not supported yet"],
    ["query @a { value }", "1:7 Directives are not supported yet"],
    ["query ($a: Int @b) { value(int: $a) }", "1:16 Directives are not supported yet"],
    ["{ value user(id: 1) { __typename } }", "1:23 Introspection fields are not supported yet"],
    ["mutation { value }", "1:1 Mutations are not supported yet"],
    ["{ value } subscription S { value }", "1:11 Subscriptions are not supported yet"],
    ["{ kind: __typename }", "1:3 Introspection fields are not supported yet"],
    ["{ __schema { x } }", "1:3 Introspection fields are not supported yet"],
    ["{ __type(name: \"A\") { x } }", "1:3 Introspection fields are not supported yet"],
    // The other rules do not judge a document that uses such a feature, in any operation.
    ["query A { missing(a: $b) } query B { value @c }", "1:44 Directives are not supported yet"]
  ])("are refused as such: %s", ([text, ...lines]) =>
    Effect.gen(function*() {
      expect(yield* check(text)).toEqual({ unsupported: true, lines })
    }))
})

describe("limits", () => {
  it.effect("stop reporting at the maximum number of errors, and say so", () =>
    Effect.gen(function*() {
      expect((yield* check("{ a b c }", 3)).lines).toHaveLength(3)
      expect((yield* check("{ a b c d e }", 3)).lines).toEqual([
        "1:3 The type \"Query\" has no field \"a\"",
        "1:5 The type \"Query\" has no field \"b\"",
        "1:7 The type \"Query\" has no field \"c\"",
        "The document has more than 3 errors"
      ])
    }))

  it.effect("do not let many equal fields cost more than their number", () =>
    Effect.gen(function*() {
      // Comparing each pair would take 10,000,000,000 steps.
      const { lines } = yield* check(`{ ${"value ".repeat(100_000)} }`)
      expect(lines).toEqual([])
    }))

  it.effect.each([0, -1, Number.NaN])("never turn an invalid document into a valid one, also when the maximum is %s", (maximum) =>
    Effect.gen(function*() {
      expect((yield* check("{ missing other }", maximum)).lines).toEqual([`The document has more than ${maximum} errors`])
      expect(yield* check("{ __typename }", maximum)).toMatchObject({ unsupported: true, lines: [expect.anything()] })
    }))

  it.effect("hold for a name that is repeated more often than a call can have arguments", () =>
    Effect.gen(function*() {
      const many = 200_000
      const { lines } = yield* check(`{ value(${"int: 1 ".repeat(many)}) }`)
      expect(lines).toEqual([expect.stringMatching(/ "Query.value" has more than one argument "int"$/)])
      expect((yield* check("query A { value } ".repeat(many))).lines).toEqual([expect.stringMatching(/more than one operation with the name "A"$/)])
      expect((yield* check(`query (${"$a: Int ".repeat(many)}) { value(int: $a) }`)).lines).toEqual([expect.stringMatching(/more than one variable with the name "\$a"$/)])
    }), 30_000)

  it.effect("stops looking for what is left out when there are too many errors", () =>
    Effect.gen(function*() {
      const names = Array.from({ length: 100 }, (_, index) => `f${index}`)
      const needed = () => Object.fromEntries(names.map((name) => [name, Gql.nonNull(Gql.Int)]))
      const Wide = Gql.input("Wide", needed())
      const compiled = yield* Gql.compile(Gql.schema({ query: { many: withArguments(needed()), wide: withArguments({ all: Gql.list(Wide) }) } }))
      let reads = 0
      const counted = (plans: ReadonlyMap<string, ArgumentPlan>) =>
        new Map([...plans].map(([name, { type }]) => [name, { get type() {
          reads++
          return type
        } }] as const))
      const types = new Map([...compiled[definition]].map(([name, type]) => [
        name,
        type.kind === "InputObject" ? { ...type, fields: counted(type.fields) }
          : type.kind === "Object" ? { ...type, fields: new Map([...type.fields].map(([field, plan]) => [field, field === "many" ? { ...plan, args: counted(plan.args) } : plan])) }
          : type
      ]))
      for (const document of [`{ wide(all: [${"{} ".repeat(100)}]) }`, `{ ${names.map((name) => `${name}: many`).join(" ")} }`]) {
        const tree = parseDocument(document, { bytes: 10_000, tokens: 10_000, depth: 10, errors: 5, selections: 1_000 })
        if (Result.isFailure(tree)) throw new Error(tree.failure.message)
        reads = 0
        expect(validate(tree.success, types, { depth: 10, errors: 5, selections: 1_000 }).violations).toHaveLength(6)
        // Six errors, of which the last one says that there are more. The 100 objects or fields leave out 10,000 values,
        // and each declaration is read once to know which of them are needed.
        expect(reads).toBeLessThan(300)
      }
    }))

  it.effect("does not look at the fields with a default for each input object", () =>
    Effect.gen(function*() {
      const Wide = Gql.input("Wide", Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`f${index}`, Gql.withDefault(Gql.Int, 1)] as const)))
      const types = new Map((yield* Gql.compile(Gql.schema({ query: { wide: withArguments({ all: Gql.list(Wide) }) } })))[definition])
      const plan = types.get("Wide")
      if (plan?.kind !== "InputObject") throw new Error("There is no Wide")
      let reads = 0
      types.set("Wide", { ...plan, fields: new Map([...plan.fields].map(([name, { defaultInput = { value: 1, size: 1 }, type }]) => [name, { type, get defaultInput() {
        reads++
        return defaultInput
      } }])) })
      const tree = parseDocument(`{ wide(all: [${"{} ".repeat(100)}]) }`, { bytes: 10_000, tokens: 10_000, depth: 10, errors: 5, selections: 1_000 })
      if (Result.isFailure(tree)) throw new Error(tree.failure.message)
      expect(validate(tree.success, types, { depth: 10, errors: 5, selections: 1_000 }).violations).toEqual([])
      // Twice for each field, to know which have a default, and not for each of the 100 objects.
      expect(reads).toBeLessThanOrEqual(200)
    }))

  it.effect("give violations inside the text for any document", () =>
    Effect.gen(function*() {
      const types = (yield* Gql.compile(schema))[definition]
      for (let seed = 0; seed < 300; seed++) {
        const { text, tree } = generateDocument(seededRandom(seed))
        const { violations } = validate(tree, types, { depth: 200, selections: 1_000_000, errors: 100 })
        for (const { message, offsets } of violations) {
          expect(message, `seed ${seed}`).not.toBe("")
          expect(offsets.every((offset) => offset >= 0 && offset < text.length), `seed ${seed}: ${text}`).toBe(true)
        }
      }
    }))
})
