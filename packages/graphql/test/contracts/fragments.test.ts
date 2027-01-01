import { describe, expect, it, vi } from "@effect/vitest"
import { Effect, Result, Schema } from "effect"
import * as Gql from "../../src/index.ts"
import { definition } from "../../src/internal/definition.ts"
import type { DocumentNode, FieldNode, SelectionNode, ValueNode } from "../../src/internal/language/ast.ts"
import { parseDocument } from "../../src/internal/language/parser.ts"
import { makeLocator } from "../../src/internal/language/source.ts"
import { planOperation } from "../../src/internal/plan.ts"
import { validate } from "../../src/internal/validation.ts"

/**
 * type Query { user: User  a: Int  b: Int  echo(n: Int, x: Int! = 1): Int  needs(n: Int!, id: ID): Int  fail: Int }
 * type User { id: ID!  name: String  friend: User  fail: Int! }
 */
interface User {
  readonly id: string
}
const fails = Gql.field({ output: Gql.Int, resolve: () => Effect.fail("private"), errors: Gql.mask })
const User: Gql.ObjectType<User> = Gql.object("User", Schema.Struct({ id: Schema.String }), () => ({
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  name: Gql.field({ output: Gql.String, resolve: ({ id }) => Effect.succeed(`name ${id}`) }),
  friend: Gql.field({ output: User, resolve: ({ id }) => Effect.succeed({ id: `${id}+` }) }),
  fail: fails
}))
const constant = (value: number) => Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(value) })
const api = Gql.schema({
  query: {
    user: Gql.field({ output: User, resolve: () => Effect.succeed({ id: "1" }) }),
    a: constant(1),
    b: constant(2),
    echo: Gql.field({ args: { n: Gql.Int, x: Gql.withDefault(Gql.nonNull(Gql.Int), 1) }, output: Gql.Int, resolve: (_, { n }) => Effect.succeed(n ?? null) }),
    needs: Gql.field({ args: { n: Gql.nonNull(Gql.Int), id: Gql.ID }, output: Gql.Int, resolve: () => Effect.succeed(1) }),
    fail: fails
  }
})

const execute = (request: Gql.Request, options?: Gql.CompileOptions) => Effect.flatMap(Gql.compile(api, options), (schema) => Gql.execute(schema, request))

describe("fragments", () => {
  it.effect.each<readonly [document: string, json: string]>([
    // The keys have the order in which the fields are first selected, through every fragment.
    ["{ b ...F a } fragment F on Query { user { name } a b }", `{"b":2,"user":{"name":"name 1"},"a":1}`],
    ["{ ... { b } ... on Query { a } }", `{"b":2,"a":1}`],
    ["{ user { ...F friend { ...F } } ...G } fragment F on User { id } fragment G on Query { user { name ...F } }", `{"user":{"id":"1","friend":{"id":"1+"},"name":"name 1"}}`],
    ["{ user { ...F } } fragment F on User { friend { ...G } } fragment G on User { friend { id } }", `{"user":{"friend":{"friend":{"id":"1++"}}}}`],
    ["{ ... {} ...F } fragment F on Query {}", "{}"]
  ])("select the same as the fields in them: %s", ([document, json]) =>
    Effect.gen(function*() {
      expect(JSON.stringify(yield* execute({ document }))).toBe(`{"data":${json}}`)
    }))

  it.effect("give an error every place that selects its field, once", () =>
    Effect.gen(function*() {
      const document = "{ fail ...F ...F ... { fail } }\nfragment F on Query { fail }"
      expect((yield* execute({ document })).errors).toEqual([
        { message: "Internal error", path: ["fail"], locations: [{ line: 1, column: 3 }, { line: 2, column: 23 }, { line: 1, column: 24 }] }
      ])
    }))

  it.effect("use the variables of the operation that runs", () =>
    Effect.gen(function*() {
      const document = "query A($n: Int) { ...F } query B($n: Int! = 7) { ...F } fragment F on Query { ...G } fragment G on Query { echo(n: $n, x: $n) }"
      expect(yield* execute({ document, operationName: "A", variables: { n: 3 } })).toEqual({ data: { echo: 3 } })
      expect(yield* execute({ document, operationName: "B" })).toEqual({ data: { echo: 7 } })
    }))

  it.effect.each<readonly [document: string, ...errors: ReadonlyArray<string>]>([
    ["{ ...F }", `1:3 The document has no fragment "F"`],
    ["{ a } fragment F on Query { a }", `1:7 No operation uses the fragment "F"`],
    ["{ ...F } fragment F on Query { a } fragment F on Query { b }", `1:10 1:36 There is more than one fragment with the name "F"`],
    ["{ ...F } fragment F on Other { x }", `1:24 The schema has no type "Other"`],
    ["{ ...F } fragment F on Int { x }", `1:24 A fragment cannot be on "Int", because that is not an object type, an interface or a union`],
    ["{ ... on Boolean { x } }", `1:10 A fragment cannot be on "Boolean", because that is not an object type, an interface or a union`],
    ["{ ... on User { id nope } }", `1:3 A fragment on "User" never applies to "Query"`, `1:20 The type "User" has no field "nope"`],
    ["{ user { ...F } } fragment F on Query { a nope }", `1:43 The type "Query" has no field "nope"`, `1:10 A fragment on "Query" never applies to "User"`],
    // A fragment is checked once, however many operations use it.
    ["query A { ...F } query B { ...F } fragment F on Query { nope }", `1:57 The type "Query" has no field "nope"`],
    ["query A($n: Int) { ...F } query B { ...F } query C($n: ID) { ...F } fragment F on Query { echo(n: $n) }",
      `1:99 The operation "B" does not define the variable "$n"`,
      `1:52 1:99 The variable "$n" of type "ID" cannot be used where "Int" is expected`],
    // One variable at places with another type, and with and without a default.
    ["query A($n: Int) { ...F } fragment F on Query { echo(x: $n) needs(n: $n, id: $n) }",
      `1:9 1:70 The variable "$n" of type "Int" cannot be used where "Int!" is expected`,
      `1:9 1:78 The variable "$n" of type "Int" cannot be used where "ID" is expected`],
    ["query A($n: Int) { a } fragment F on Query { echo(n: $n) }", `1:24 No operation uses the fragment "F"`, `1:9 The operation "A" does not use the variable "$n"`],
    // Such a fragment is only reported where it closes the circle.
    ["{ ...F } fragment F on Query { a ...F }", `1:34 The fragment "F" contains itself`],
    ["{ user { ...F } } fragment F on User { friend { ...G } } fragment G on User { friend { ...F } id }", `1:88 The fragment "F" contains itself`],
    ["{ a } fragment F on User { friend { ...F } }", `1:7 No operation uses the fragment "F"`, `1:37 The fragment "F" contains itself`],
    ["{ ...F x: a } fragment F on Query { ...G } fragment G on Query { x: b }", `1:66 1:8 The selections of "x" are different fields, so one of them needs another alias`],
    ["{ user { ...F } ... { user { x: id } } } fragment F on User { x: name }", `1:63 1:30 The selections of "x" are different fields, so one of them needs another alias`]
  ])("are refused before anything runs: %s", ([document, ...errors]) =>
    Effect.gen(function*() {
      const refused = yield* Effect.flip(Gql.prepare(yield* Gql.compile(api), { document }))
      expect(refused).toMatchObject({ phase: "validate" })
      expect(refused.message.split("\n")).toEqual(errors)
    }))
})

const range = (length: number) => Array.from({ length }, (_, index) => index)
/** Each fragment uses the next one twice, so the last one is there 2 ** count times. */
const bomb = (count: number) =>
  `{ user { ...F0 } } ${range(count).map((index) => `fragment F${index} on User { a: friend { ...F${index + 1} } b: friend { ...F${index + 1} } }`).join(" ")} fragment F${count} on User { id }`

/** The errors of a document that is refused. */
const messages = (document: string, limits: Gql.CompileOptions["limits"] = {}) =>
  Effect.gen(function*() {
    const refused = yield* Effect.flip(Gql.prepare(yield* Gql.compile(api, { limits }), { document }))
    return refused.message.split("\n")
  })

/** How often `validate` reads the strings and variables in the fragments of a document. */
const readsOf = (document: string) =>
  Effect.gen(function*() {
    const parsed = parseDocument(document, { bytes: 10_000_000, tokens: 1_000_000, depth: 64, errors: 100, selections: 10_000 })
    if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
    let reads = 0
    const counted = (value: ValueNode): ValueNode =>
      value.kind === "List" ? { ...value, items: value.items.map(counted) }
        : value.kind === "String" ? { ...value, get text() {
          reads++
          return value.text
        } }
        : value.kind === "Variable" ? { ...value, get name() {
          reads++
          return value.name
        } }
        : value
    const tree: DocumentNode = {
      ...parsed.success,
      fragments: parsed.success.fragments.map((fragment) => ({
        ...fragment,
        selectionSet: {
          ...fragment.selectionSet,
          selections: fragment.selectionSet.selections.map((node) =>
            node.kind === "Field" ? { ...node, arguments: node.arguments.map((argument) => ({ ...argument, value: counted(argument.value) })) } : node)
        }
      }))
    }
    const wide = (yield* Gql.compile(Gql.schema({
      query: { f: Gql.field({ args: { x: Gql.list(Gql.Int), s: Gql.String }, output: Gql.Int, resolve: () => Effect.succeed(1) }) }
    })))[definition]
    expect(validate(tree, wide, { depth: 64, errors: 100, selections: 10_000 }).violations).toEqual([])
    return reads
  })

/** Operations that use a fragment with fields in conflict, of which one has many fragments. */
const conflicting = (count: number) => `${range(count).map((index) => `query A${index} { ...F }`).join(" ")} fragment F on Query { x: a x: b { ${"...H ".repeat(count)} } } fragment H on Query { a }`
/** Operations that each declare a variable and use the fragment `F`. */
const operations = (count: number) => range(count).map((index) => `query A${index}($n: Int) { ...F }`).join(" ")
/** Each operation declares every variable, and uses each of them in each of the fragments. */
const sharingVariables = (count: number, field = "many(all: $all)") => {
  const names = range(count).map((index) => `$v${index}`)
  return [
    ...range(count).map((index) => `query A${index}(${names.map((name) => `${name}: Int`).join(" ")}) { ...All }`),
    `fragment All on Query { ${range(count).map((index) => `...F${index}`).join(" ")} }`,
    ...range(count).map((index) => `fragment F${index} on Query { ${field.replace("$all", `[${names.join(" ")}]`)} }`)
  ].join(" ")
}

describe("limits on fragments", () => {
  it.effect("count the selections of a fragment at each place that uses it", () =>
    Effect.gen(function*() {
      const document = "{ user { ...F friend { ...F } } } fragment F on User { id name }"
      expect(yield* execute({ document }, { limits: { selections: 8 } })).toMatchObject({ data: { user: { id: "1" } } })
      expect(yield* messages(document, { selections: 7 })).toEqual(["The document has more than 7 selections, with its fragments in place"])
      // An object gets nothing from the second use of a fragment, so only the use itself counts.
      const twice = "{ user { ...F ...F } } fragment F on User { id name }"
      expect(yield* execute({ document: twice }, { limits: { selections: 5 } })).toEqual({ data: { user: { id: "1", name: "name 1" } } })
      expect(yield* messages(twice, { selections: 4 })).toEqual(["The document has more than 4 selections, with its fragments in place"])
      // Every operation counts, also those that do not run.
      expect(yield* messages(`query A ${document} query B { ...G } fragment G on Query { a }`, { selections: 9 }))
        .toEqual(["The document has more than 9 selections, with its fragments in place"])
    }))

  it.effect("refuse fragments that multiply each other, without reading more than the limit", () =>
    Effect.gen(function*() {
      expect(yield* messages(bomb(25))).toEqual(["The document has more than 10000 selections, with its fragments in place"])
    }))

  it.effect("count the depth of a fragment at the place that uses it", () =>
    Effect.gen(function*() {
      const document = "{ user { ...F } } fragment F on User { friend { ...G } } fragment G on User { id }"
      expect(yield* execute({ document }, { limits: { depth: 5 } })).toEqual({ data: { user: { friend: { id: "1+" } } } })
      expect(yield* messages(document, { depth: 4 })).toEqual(["1:1 The operation is nested more than 4 levels deep, with its fragments in place"])
      // The second use is deeper than the first, which already said how deep the fragment is.
      expect(yield* messages("{ user { ...F friend { friend { ...F } } } } fragment F on User { friend { id } }", { depth: 5 }))
        .toEqual(["1:1 The operation is nested more than 5 levels deep, with its fragments in place"])
    }))

  it.effect.each<readonly [fragment: string, inline: string, depth: number]>([
    ["{ ...F } fragment F on Query { list(all: [[1]]) }", "{ ... { list(all: [[1]]) } }", 4],
    ["{ ...F } fragment F on Query { list(in: {all: [{}, {in: {}}]}) }", "{ ... { list(in: {all: [{}, {in: {}}]}) } }", 6],
    ["{ ...F } fragment F on Query { list(all: []) }", "{ ... { list(all: []) } }", 3]
  ])("count the values in a named fragment like those in an inline one: %s", ([named, inline, depth]) =>
    Effect.gen(function*() {
      const In: Gql.InputObjectType<unknown> = Gql.input("In", () => ({ all: Gql.list(In), in: In }))
      const schema = Gql.schema({ query: { list: Gql.field({ args: { all: Gql.list(Gql.list(Gql.Int)), in: In }, output: Gql.Int, resolve: () => Effect.succeed(1) }) } })
      const run = (document: string, limit: number) =>
        Effect.flatMap(Gql.compile(schema, { limits: { depth: limit } }), (compiled) => Gql.execute(compiled, { document }))
      for (const document of [named, inline]) {
        expect(yield* run(document, depth)).toEqual({ data: { list: 1 } })
        expect((yield* run(document, depth - 1)).errors).toEqual([expect.objectContaining({ message: expect.stringContaining(`nested more than ${depth - 1} levels deep`) })])
      }
    }))

  it.effect("check the variables of a fragment as often for many operations as for one", () =>
    Effect.gen(function*() {
      const fragment = `fragment F on Query { f(x: [${"$n ".repeat(200)}]) }`
      const once = yield* readsOf(`${operations(1)} ${fragment}`)
      const often = yield* readsOf(`${operations(100)} ${fragment}`)
      expect(once).toBeGreaterThanOrEqual(200)
      // The operations look at one variable each, and not at 200.
      expect(often - once).toBeLessThan(1_000)
    }))

  it.effect("read the arguments of a field once, however many places its fragment brings it to", () =>
    Effect.gen(function*() {
      const fragment = `fragment F on Query { f(s: "a") f(s: "a") }`
      const once = yield* readsOf(`query A { ...F } ${fragment}`)
      expect(once).toBeGreaterThan(0)
      expect(yield* readsOf(`${range(100).map((index) => `query A${index} { ...F }`).join(" ")} ${fragment}`)).toBe(once)
    }))

  it.effect("count the values of an argument once for all places that use its fragment", () =>
    Effect.gen(function*() {
      const Any = Gql.scalar("Any", { codec: Schema.Json })
      const Node: Gql.ObjectType<object> = Gql.object("Node", Schema.Struct({}), () => ({
        node: Gql.field({ output: Node, resolve: () => Effect.succeed({}) }),
        f: Gql.field({ args: { x: Any }, output: Gql.Int, resolve: () => Effect.succeed(1) })
      }))
      const { directives, types } = (yield* Gql.compile(Gql.schema({ query: { node: Gql.field({ output: Node, resolve: () => Effect.succeed({}) }) } })))[definition]
      const document = `query ($v: Any) { ${range(100).map((index) => `n${index}: node { ...F }`).join(" ")} } fragment F on Node { f(x: [$v, $v]) }`
      const parsed = parseDocument(document, { bytes: 10_000, tokens: 10_000, depth: 64, errors: 100, selections: 10_000 })
      if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
      const reads = { arguments: 0, items: 0, sizes: 0 }
      const [operation] = parsed.success.operations
      const [fragment] = parsed.success.fragments
      const [f] = fragment?.selectionSet.selections ?? []
      const [x] = f?.kind === "Field" ? f.arguments : []
      if (operation === undefined || fragment === undefined || f?.kind !== "Field" || x?.value.kind !== "List") throw new Error("There is no list")
      const { items } = x.value
      const value: ValueNode = { ...x.value, get items() {
        reads.items++
        return items
      } }
      const field: FieldNode = { ...f, get arguments() {
        reads.arguments++
        return [{ ...x, value }]
      } }
      const fragments = new Map([["F", { ...fragment, selectionSet: { ...fragment.selectionSet, selections: [field] } }]])
      const { bind } = planOperation(operation, fragments, { directives, types }, makeLocator(document))
      const variable = { decoded: 1, source: { kind: "Null" }, get size() {
        reads.sizes++
        return 1
      } } as const
      const bound = bind(new Map([["v", variable]]), { left: 0 })
      expect(bound).toHaveLength(100)
      // Every place has the same arguments, and not a copy of them.
      expect(new Set(bound.map(({ selections }) => selections?.("Node")[0]?.args)).size).toBe(1)
      expect(reads).toEqual({ arguments: 1, items: 1, sizes: 2 })
    }))

  it.effect("report a conflict in a fragment once, however many operations use it", () =>
    Effect.gen(function*() {
      const uses = range(100).map((index) => `query A${index} { ...F }`).join(" ")
      expect(yield* messages(`${uses} fragment F on Query { k: a k: b }`)).toEqual([expect.stringMatching(/^1:\d+ 1:\d+ The selections of "k" are different fields/)])
    }))

  it.effect("cut off a long name in an error, which many errors can have", () =>
    Effect.gen(function*() {
      const long = "N".repeat(50_000)
      const [operation] = yield* messages(`query ${long} { ${"...F ".repeat(1_000)} } fragment F on Query { echo(n: $n) }`)
      expect(operation).toMatch(/^1:\d+ The operation "N{100}…" does not define the variable "\$n"$/)
      const [spread] = yield* messages(`{ ...${long} }`)
      expect(spread).toMatch(/^1:\d+ The document has no fragment "N{100}…"$/)
      expect(yield* messages(`{ ${"...F ".repeat(1_000)} } fragment F on ${long} { a }`)).toEqual([expect.stringMatching(/^1:\d+ The schema has no type "N{100}…"$/)])
    }))

  it.effect("count the fragments below fields in conflict, that no operation can run", () =>
    Effect.gen(function*() {
      const tooMany = "The operations use more than 10000 fragments and variables, with fragments in place"
      expect(yield* messages(conflicting(20))).not.toContain(tooMany)
      expect(yield* messages(conflicting(200))).toContain(tooMany)
    }))

  it.effect("count the variables that operations use in fragments, because each operation checks them", () =>
    Effect.gen(function*() {
      const many = Gql.field({ args: { all: Gql.list(Gql.Int) }, output: Gql.Int, resolve: () => Effect.succeed(1) })
      const schema = yield* Gql.compile(Gql.schema({ query: { many } }))
      // 20 operations with 21 spreads and 400 uses each.
      yield* Gql.prepare(schema, { document: sharingVariables(20), operationName: "A0" })
      expect((yield* Effect.flip(Gql.prepare(schema, { document: sharingVariables(30), operationName: "A0" }))).message).toBe("The operations use more than 10000 fragments and variables, with fragments in place")
    }))

  it.effect("count the variables inside custom scalars too", () =>
    Effect.gen(function*() {
      const json = Gql.field({ args: { value: Gql.scalar("Any", { codec: Schema.Json }) }, output: Gql.Int, resolve: () => Effect.succeed(1) })
      const schema = yield* Gql.compile(Gql.schema({ query: { json } }))
      yield* Gql.prepare(schema, { document: sharingVariables(20, "json(value: $all)"), operationName: "A0" })
      expect((yield* Effect.flip(Gql.prepare(schema, { document: sharingVariables(30, "json(value: $all)"), operationName: "A0" }))).message).toBe("The operations use more than 10000 fragments and variables, with fragments in place")
    }))

  it.effect("read no selection after the one that is too many", () =>
    Effect.gen(function*() {
      const types = (yield* Gql.compile(api))[definition]
      const parsed = parseDocument(`{ ...F } fragment F on Query { ${"user { id } ".repeat(100)} }`, { bytes: 10_000, tokens: 10_000, depth: 64, errors: 10, selections: 5 })
      if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
      const readsWithin = (selections: number) => {
        let reads = 0
        const fragments = parsed.success.fragments.map((fragment) => ({
          ...fragment,
          selectionSet: { ...fragment.selectionSet, selections: fragment.selectionSet.selections.map((selection) => ({ ...selection, get kind() {
            reads++
            return selection.kind
          } }) as SelectionNode) }
        }))
        const { violations } = validate({ ...parsed.success, fragments }, types, { depth: 64, errors: 10, selections })
        expect(violations.map(({ message }) => message)).toEqual([`The document has more than ${selections} selections, with its fragments in place`])
        return reads
      }
      expect(readsWithin(50) - readsWithin(5)).toBe(45)
    }))

  it.effect("write no more conflicts than a response reports", () =>
    Effect.gen(function*() {
      const parsed = parseDocument(`{ ${range(100).map((index) => `k${index}: a k${index}: b`).join(" ")} }`, { bytes: 10_000, tokens: 10_000, depth: 64, errors: 10, selections: 10_000 })
      if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
      const types = (yield* Gql.compile(api))[definition]
      const stringify = vi.spyOn(JSON, "stringify")
      yield* Effect.addFinalizer(() => Effect.sync(() => stringify.mockRestore()))
      const { violations } = validate(parsed.success, types, { depth: 64, errors: 10, selections: 10_000 })
      expect(violations).toHaveLength(11)
      // One more than is reported, to know that there are more.
      expect(stringify.mock.calls.filter(([text]) => typeof text === "string" && text.startsWith("k"))).toHaveLength(11)
    }))

  it.effect("stop reading operations at the last error, however many operations use a fragment with missing variables", () =>
    Effect.gen(function*() {
      const types = (yield* Gql.compile(api))[definition]
      const document = `${range(100).map((index) => `query A${index} { ...F }`).join(" ")} fragment F on Query { x: echo(n: $a) y: echo(n: $b) }`
      const parsed = parseDocument(document, { bytes: 10_000, tokens: 10_000, depth: 64, errors: 10, selections: 10_000 })
      if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
      const reads = parsed.success.operations.map(() => 0)
      const counted = parsed.success.operations.map((operation, index) => ({ ...operation, get variables() {
        reads[index] = (reads[index] ?? 0) + 1
        return operation.variables
      } }))
      const { violations } = validate({ ...parsed.success, operations: counted }, types, { depth: 64, errors: 10, selections: 10_000 })
      // Ten errors and the one that says that there are more, with two errors for each operation.
      expect(violations).toHaveLength(11)
      expect(reads.filter((count) => count === reads[0])).toHaveLength(6)
    }))

  it.effect("hold for a chain that is longer than calls can be deep", () =>
    Effect.gen(function*() {
      const count = 50_000
      const chain = `{ ...F0 } ${range(count).map((index) => `fragment F${index} on Query { ...F${index + 1} }`).join(" ")}`
      const limits = { bytes: 10_000_000, tokens: 1_000_000 }
      expect(yield* messages(`${chain} fragment F${count} on Query { a }`, limits)).toEqual(["1:1 The operation is nested more than 64 levels deep, with its fragments in place"])
      expect(yield* messages(`${chain} fragment F${count} on Query { ...F0 }`, limits)).toEqual([
        expect.stringMatching(/^1:\d+ The fragment "F0" contains itself$/),
        "1:1 The operation is nested more than 64 levels deep, with its fragments in place"
      ])
    }), 30_000)
})
