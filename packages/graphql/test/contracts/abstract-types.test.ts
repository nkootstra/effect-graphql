import { describe, expect, it, vi } from "@effect/vitest"
import { Context, Effect, Logger, Result, Schema } from "effect"
import * as Gql from "../../src/index.ts"
import { execute as run } from "../../src/internal/execution.ts"
import { definition } from "../../src/internal/definition.ts"
import { parseDocument } from "../../src/internal/language/parser.ts"
import type { SelectionSetNode } from "../../src/internal/language/ast.ts"
import { makeLocator } from "../../src/internal/language/source.ts"
import type { Selection } from "../../src/internal/operation.ts"
import { planOperation } from "../../src/internal/plan.ts"

/**
 * interface Node { id: ID!  owner: Named }
 * interface Named implements Node { id: ID!  owner: Named  name(short: Boolean): String  size: Int }
 * interface Unused { x: Int }
 * interface Vacant implements Unused { x: Int }
 * type User implements Named & Node { … size: Int!  private: String }
 * type Bot implements Node { id: ID!  owner: User  name: String  title(n: Int = 1): String  size: Int  tags: [String] }
 * union Owner = User | Bot
 */
interface User {
  readonly id: string
  readonly secret: string
}
interface Bot {
  readonly id: string
  readonly user: User
}
class Titles extends Context.Service<Titles, { readonly of: (id: string) => string }>()("Titles") {}

const id = Gql.property("id", Gql.nonNull(Gql.ID))
const Node = Gql.interface("Node", () => ({ id: Gql.signature({ output: Gql.nonNull(Gql.ID) }), owner: Gql.signature({ output: Named }) }))
const Named: Gql.InterfaceType<"Named" | "Node"> = Gql.interface("Named", () => ({
  id: Gql.signature({ output: Gql.nonNull(Gql.ID) }),
  owner: Gql.signature({ output: Named }),
  name: Gql.signature({ args: { short: Gql.Boolean }, output: Gql.String }),
  size: Gql.signature({ output: Gql.Int })
}), { implements: [Node] })
const User: Gql.ObjectType<User, never, "User" | "Named" | "Node"> = Gql.object("User", Schema.Struct({ id: Schema.String, secret: Schema.String }), () => ({
  id,
  owner: Gql.field({ output: Named, resolve: (user) => Effect.succeed(Gql.as(User, user)) }),
  name: Gql.field({ args: { short: Gql.Boolean }, output: Gql.String, resolve: (user, { short }) => Effect.succeed(short === true ? "u" : `user ${user.id}`) }),
  size: Gql.field({ output: Gql.nonNull(Gql.Int), resolve: () => Effect.succeed(1) })
}), { implements: [Named, Node] })
const Bot = Gql.object("Bot", Schema.Struct({ id: Schema.String, user: Schema.Struct({ id: Schema.String, secret: Schema.String }) }), {
  id,
  owner: Gql.property("user", User),
  name: Gql.field({ output: Gql.String, resolve: (bot) => Effect.succeed(`bot ${bot.id}`) }),
  title: Gql.field({ args: { n: Gql.withDefault(Gql.Int, 1) }, output: Gql.String, resolve: (bot) => Effect.map(Titles, (titles) => titles.of(bot.id)) }),
  size: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(2) }),
  tags: Gql.field({ output: Gql.list(Gql.String), resolve: () => Effect.succeed(["a"]) })
}, { implements: [Node] })
const Owner = Gql.union("Owner", [User, Bot])
const Unused = Gql.interface("Unused", { x: Gql.signature({ output: Gql.Int }) })
const Vacant = Gql.interface("Vacant", { x: Gql.signature({ output: Gql.Int }) }, { implements: [Unused] })

const user: User = { id: "1", secret: "s" }
const bot: Bot = { id: "2", user }
const nodes = [Gql.as(User, user), Gql.as(Bot, bot)] as const
const api = Gql.schema({
  query: {
    node: Gql.field({ output: Node, resolve: () => Effect.succeed(Gql.as(User, user)) }),
    nodes: Gql.field({ output: Gql.list(Node), resolve: () => Effect.succeed(nodes) }),
    owner: Gql.field({ output: Owner, resolve: () => Effect.succeed(Gql.as(Bot, bot)) }),
    owners: Gql.field({ output: Gql.nonNull(Gql.list(Gql.nonNull(Owner))), resolve: () => Effect.succeed(nodes) }),
    user: Gql.field({ output: User, resolve: () => Effect.succeed(user) }),
    nobody: Gql.field({ output: Owner, resolve: () => Effect.succeed(null) }),
    unused: Gql.field({ output: Unused, resolve: () => Effect.succeed(null) }),
    vacant: Gql.field({ output: Vacant, resolve: () => Effect.succeed(null) })
  }
})
const titles = Effect.provideService(Titles, { of: (of) => `title ${of}` })
const execute = (document: string) => Effect.flatMap(Gql.compile(api), (schema) => Gql.execute(schema, { document })).pipe(titles)
const messages = (document: string, limits: NonNullable<Gql.CompileOptions["limits"]> = {}) =>
  Effect.flatMap(Gql.compile(api, { limits }), (schema) => Gql.execute(schema, { document })).pipe(
    titles,
    Effect.map(({ errors = [] }) => errors.map(({ locations = [], message }) => [...locations.map(({ column, line }) => `${line}:${column}`), message].join(" ")))
  )

/** Two types with a field that can give either of them. */
const Related: Gql.InterfaceType<"Related"> = Gql.interface("Related", () => ({ id: Gql.signature({ output: Gql.Int }), related: Gql.signature({ output: Related }) }))
const relatedFields = {
  id: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }),
  related: Gql.field({ output: Related, resolve: () => Effect.succeed(null) })
}
const related = Gql.schema({
  query: relatedFields,
  types: ["A", "B"].map((name) => Gql.object(name, Schema.Struct({}), relatedFields, { implements: [Related] }))
})
/** How many leaves there are when each value can be of both types. */
const leavesOf = (selections: ReadonlyArray<Selection>): number =>
  selections.reduce((sum, { selections: below }) => sum + (below === undefined ? 1 : leavesOf(below("A")) + leavesOf(below("B"))), 0)

/** The type in more lists than calls can be deep. */
const inLists = <A>(item: Gql.OutputType<A>) => {
  let type = item as unknown as Gql.OutputType<unknown>
  for (let level = 0; level < 20_000; level++) type = Gql.list(type) as unknown as Gql.OutputType<unknown>
  return type
}

/** Compiles a type with a field of `item`, for an interface that promises an integer. Both are in lists. */
const compileInLists = <A>(item: Gql.OutputType<A>) => {
  const Deep = Gql.interface("Deep", { x: Gql.signature({ output: inLists(Gql.list(Gql.Int)) }) })
  const Own = Gql.object("Own", Schema.Struct({}), { x: Gql.field({ output: inLists(item), resolve: () => Effect.succeed(null) }) }, { implements: [Deep] })
  return Gql.compile(Gql.schema({ query: { own: Gql.field({ output: Own, resolve: () => Effect.succeed({}) }) } }))
}

/** A user whose type or value throws when it is read. */
const hostile = (key: string) =>
  new Proxy(Gql.as(User, user), { get: (target, name) => new Proxy(Reflect.get(target, name) as object, { get: (inner, part) => {
    if (part === key) throw new Error("private")
    return Reflect.get(inner, part) as unknown
  } }) })

/** A field that contains itself, with one name at the end. */
const chain = (name: string) => (depth: number) => `${"next { ".repeat(depth)}${name}: __typename ${"} ".repeat(depth)}`

describe("interfaces and unions", () => {
  it.effect.each<readonly [document: string, json: string]>([
    ["{ node { id __typename } }", `{"node":{"id":"1","__typename":"User"}}`],
    ["{ nodes { type: __typename id ... on Bot { title } ... on Named { name } } }", `{"nodes":[{"type":"User","id":"1","name":"user 1"},{"type":"Bot","id":"2","title":"title 2"}]}`],
    ["{ owner { __typename ... on User { name } ... on Bot { tags } } }", `{"owner":{"__typename":"Bot","tags":["a"]}}`],
    ["{ owners { ... on Node { id } } }", `{"owners":[{"id":"1"},{"id":"2"}]}`],
    ["{ owners { ... on Owner { ... on Named { size } } } }", `{"owners":[{"size":1},{}]}`],
    ["{ nobody { __typename } __typename }", `{"nobody":null,"__typename":"Query"}`],
    ["{ user { ... on Owner { __typename } ...F } } fragment F on Node { owner { id } }", `{"user":{"__typename":"User","owner":{"id":"1"}}}`],
    // Each object keeps the order in which its own fields are first selected.
    ["{ nodes { ...B id ...A } } fragment A on User { name } fragment B on Bot { size name }", `{"nodes":[{"id":"1","name":"user 1"},{"size":2,"name":"bot 2","id":"2"}]}`],
    // The same key can be another field on another object type.
    ["{ nodes { ... on User { x: name(short: true) } ... on Bot { x: title } } }", `{"nodes":[{"x":"u"},{"x":"title 2"}]}`],
    // What is below a field depends on the type of each object around it.
    ["{ nodes { ... on User { owner { a: id } } ... on Bot { owner { b: id } } owner { __typename } } }",
      `{"nodes":[{"owner":{"a":"1","__typename":"User"}},{"owner":{"b":"1","__typename":"User"}}]}`]
  ])("select by the type of each value: %s", ([document, json]) =>
    Effect.gen(function*() {
      expect(JSON.stringify(yield* execute(document))).toBe(`{"data":${json}}`)
    }))

  const wrong = "The value of this field is not a valid"
  it.effect.each<readonly [name: string, value: unknown, logged: string]>([
    ["an object without its type", user, "It was not made with `as`"],
    ["a string", "User", "It was not made with `as`"],
    ["an object type that is not a member", Gql.as(User, user), "User"],
    ["an object type that the schema does not have", Gql.as(Gql.object("Stranger", Schema.Struct({}), { id: Gql.field({ output: Gql.ID, resolve: () => Effect.succeed("1") }) }), {}), "Stranger"],
    ["another object type with the name of a member", Gql.as(Gql.object("Bot", Schema.Struct({}), { id: Gql.field({ output: Gql.ID, resolve: () => Effect.succeed("1") }) }), {}), "Bot"]
  ])("refuse %s with an error that the client can see, and tell the log what it was", ([, value, logged]) =>
    Effect.gen(function*() {
      const logs: Array<unknown> = []
      const logger = Logger.make(({ message }) => logs.push(message))
      const Bots = Gql.union("Bots", [Bot])
      const schema = yield* Gql.compile(Gql.schema({
        query: {
          bots: Gql.field({ output: Gql.list(Bots), resolve: () => Effect.succeed([value as Gql.Instance<"Bot" | "Node">, Gql.as(Bot, bot)]) }),
          user: Gql.field({ output: User, resolve: () => Effect.succeed(user) })
        }
      }))
      expect(yield* Gql.execute(schema, { document: "{ bots { __typename } }" }).pipe(titles, Effect.provide(Logger.layer([logger])))).toEqual({
        errors: [{ message: `${wrong} Bots`, path: ["bots", 0], locations: [{ line: 1, column: 3 }] }],
        data: { bots: [null, { __typename: "Bot" }] }
      })
      expect(logs).toEqual([["A resolver returned a value that is not a valid Bots", logged]])
    }))

  it.effect("mask an instance that cannot be read", () =>
    Effect.gen(function*() {
      const { proxy, revoke } = Proxy.revocable({}, {})
      revoke()
      const schema = yield* Gql.compile(Gql.schema({ query: { owner: Gql.field({ output: Owner, resolve: () => Effect.succeed(proxy as Gql.Instance<"Bot" | "Node">) }) } }))
      expect((yield* Gql.execute(schema, { document: "{ owner { __typename } }" }).pipe(titles)).errors).toMatchObject([{ message: "Internal error", path: ["owner"] }])
    }))

  it.effect("find an object type that only the schema refers to", () =>
    Effect.gen(function*() {
      const query = { node: Gql.field({ output: Node, resolve: () => Effect.succeed(Gql.as(Bot, bot)) }) }
      const request = { document: "{ node { id } }" }
      expect((yield* Gql.execute(yield* Gql.compile(Gql.schema({ query })), request)).errors).toMatchObject([{ message: `${wrong} Node` }])
      expect(yield* Gql.execute(yield* Gql.compile(Gql.schema({ query, types: [Bot] })), request).pipe(titles)).toEqual({ data: { node: { id: "2" } } })
    }))

  it.effect("mask a value whose type cannot be read", () =>
    Effect.gen(function*() {
      for (const key of ["type", "value"]) {
        const query = { node: Gql.field({ output: Node, resolve: () => Effect.succeed(hostile(key)) }) }
        const { data, errors } = yield* Gql.execute(yield* Gql.compile(Gql.schema({ query, types: [User] })), { document: "{ node { id } }" })
        expect(data).toEqual({ node: null })
        expect(errors).toEqual([{ message: "Internal error", path: ["node"], locations: [{ line: 1, column: 3 }] }])
      }
    }))

  it.effect("read the name of an unknown type once for a message, and not for each use of a fragment", () =>
    Effect.gen(function*() {
      const name = "G".repeat(100)
      const document = `{ ${Array.from({ length: 200 }, () => "node { ...F }").join(" ")} } fragment F on Node { ...G } fragment G on ${name} { x }`
      const schema = yield* Gql.compile(api)
      const stringify = vi.spyOn(JSON, "stringify")
      const { errors } = yield* Gql.execute(schema, { document }).pipe(titles)
      const quoted = stringify.mock.calls.filter(([text]) => text === name).length
      stringify.mockRestore()
      expect(errors?.map(({ message }) => message)).toEqual([`The schema has no type "${name}"`])
      expect(quoted).toBe(1)
    }))

  it.effect("keep no plans for the types that the values of a request had", () =>
    Effect.gen(function*() {
      const read = Effect.fn(function*(document: string) {
        const { directives, types } = (yield* Gql.compile(api))[definition]
        const parsed = parseDocument(document, { bytes: 10_000, tokens: 10_000, depth: 64, errors: 100, selections: 10_000 })
        if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
        const [operation] = parsed.success.operations
        const [field] = operation?.selectionSet.selections ?? []
        if (operation === undefined || field?.kind !== "Field" || field.selectionSet === undefined) throw new Error("There is no field")
        const { selectionSet } = field
        let reads = 0
        const counted = { ...field, selectionSet: { ...selectionSet, get selections() {
          reads++
          return selectionSet.selections
        } } }
        const { bind } = planOperation({ ...operation, selectionSet: { ...operation.selectionSet, selections: [counted] } }, new Map(), { directives, types }, makeLocator(document))
        for (let request = 0; request < 3; request++) {
          const [selection] = bind(new Map(), { left: 0 })
          for (let value = 0; value < 5; value++) expect(selection?.selections?.("User")).toHaveLength(1)
        }
        return reads
      })
      // Once for the operation, to look for conditions with variables. Then once for each request where the type of the
      // value decides, and once for the operation where there is one type.
      expect(yield* read("{ node { id } }")).toBe(1 + 3)
      expect(yield* read("{ user { id } }")).toBe(1 + 1)
    }))

  it.effect("plan the same selections once for all types that can be around them", () =>
    Effect.gen(function*() {
      const document = `{ ${"related { ".repeat(7)} id ${"} ".repeat(7)} }`
      const { directives, types } = (yield* Gql.compile(related))[definition]
      const parsed = parseDocument(document, { bytes: 10_000, tokens: 10_000, depth: 64, errors: 100, selections: 10_000 })
      if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
      let reads = 0
      const counted = (node: SelectionSetNode): SelectionSetNode => {
        const selections = node.selections.map((selection) => selection.kind === "Field" && selection.selectionSet !== undefined ? { ...selection, selectionSet: counted(selection.selectionSet) } : selection)
        return { ...node, get selections() {
          reads++
          return selections
        } }
      }
      const [operation] = parsed.success.operations
      if (operation === undefined) throw new Error("There is no operation")
      const { bind } = planOperation({ ...operation, selectionSet: counted(operation.selectionSet) }, new Map(), { directives, types }, makeLocator(document))
      // Each of the 7 levels has 2 types. Looking for conditions reads the 8 selection sets too.
      expect(leavesOf(bind(new Map(), { left: 0 }))).toBe(128)
      expect(reads).toBe(8 + 1 + 7 * 2)
      // Another request does not keep them.
      expect(leavesOf(bind(new Map(), { left: 0 }))).toBe(128)
      expect(reads).toBe(8 + 1 + 2 * 7 * 2)
    }))

  it.effect("read the place of a field only for an error", () =>
    Effect.gen(function*() {
      const document = `{ ${"id ".repeat(100)} }`
      const schema = yield* Gql.compile(related)
      const { directives, types } = schema[definition]
      const parsed = parseDocument(document, { bytes: 10_000, tokens: 10_000, depth: 64, errors: 100, selections: 10_000 })
      if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
      const [operation] = parsed.success.operations
      if (operation === undefined) throw new Error("There is no operation")
      const locate = vi.fn<ReturnType<typeof makeLocator>>(makeLocator(document))
      const inputs = { left: 0 }
      const selections = planOperation(operation, new Map(), { directives, types }, locate).bind(new Map(), inputs)
      expect(yield* run(schema, { type: "query", selections }, { concurrency: 1, inputs, work: 100 })).toEqual({ data: { id: 1 } })
      expect(locate).not.toHaveBeenCalled()
      const [selection] = selections
      expect(selection?.locations).toHaveLength(100)
      expect(selection?.locations?.[1]).toEqual({ line: 1, column: 6 })
      expect(locate).toHaveBeenCalledTimes(100)
    }))

  it.effect("start no resolver for the name of a type", () =>
    Effect.gen(function*() {
      const schema = yield* Gql.compile(api, { concurrency: 1 })
      expect(yield* Gql.execute(schema, { document: "{ __typename again: __typename }" }).pipe(titles)).toEqual({ data: { __typename: "Query", again: "Query" } })
    }))

  it.effect.each<readonly [document: string, ...errors: ReadonlyArray<string>]>([
    ["{ node { name } }", `1:10 The type "Node" has no field "name"`],
    ["{ owner { id } }", `1:11 The type "Owner" has no field "id"`],
    ["{ node }", `1:3 "Query.node" needs a selection of the fields of "Node"`],
    ["{ owner }", `1:3 "Query.owner" needs a selection of the fields of "Owner"`],
    ["{ __typename { x } }", `1:14 "Query.__typename" has no fields to select, because its type is "String!"`],
    ["{ __typename(a: 1) }", `1:14 "Query.__typename" has no argument "a"`],
    ["query ($n: Node, $o: Owner) { __typename }",
      `1:12 The variable "$n" cannot have the type "Node", because that is not an input type`,
      `1:22 The variable "$o" cannot have the type "Owner", because that is not an input type`,
      `1:8 The operation does not use the variable "$n"`, `1:18 The operation does not use the variable "$o"`],
    ["{ user { ... on Bot { id } } }", `1:10 A fragment on "Bot" never applies to "User"`],
    ["{ node { ... on Query { __typename } ... on Unused { x } } }", `1:10 A fragment on "Query" never applies to "Node"`, `1:38 A fragment on "Unused" never applies to "Node"`],
    ["{ owner { ...F } } fragment F on Unused { x }", `1:11 A fragment on "Unused" never applies to "Owner"`],
    // No object is of this type, so not even a fragment on the type itself applies.
    ["{ unused { x ... on Unused { x } } }", `1:14 A fragment on "Unused" never applies to "Unused"`],
    // A fragment on an interface may always be used within an interface that it implements, but not the other way around.
    ["{ unused { ... on Vacant { x } } }"],
    ["{ vacant { ... on Unused { x } } }", `1:12 A fragment on "Unused" never applies to "Vacant"`]
  ])("follow the rules for selections: %s", ([document, ...errors]) =>
    Effect.gen(function*() {
      expect(yield* messages(document)).toEqual(errors)
    }))

  it.effect.each<readonly [document: string, ...errors: ReadonlyArray<string>]>([
    // Another field with the same type is fine on two object types that cannot be the same object.
    ["{ nodes { ... on User { x: name } ... on Bot { x: title } } }"],
    ["{ nodes { ... on User { x: name } ... on User { x: id } } }", `1:25 1:49 The selections of "x" are different fields, so one of them needs another alias`],
    // A field of an interface can be on either.
    ["{ nodes { x: id ... on User { x: name } } }", `1:11 1:31 The selections of "x" are different fields, so one of them needs another alias`],
    ["{ nodes { ... on Named { x: name } ... on User { x: name(short: true) } } }", `1:26 1:50 The selections of "x" have different arguments, so one of them needs another alias`],
    ["{ nodes { ... on User { x: name } ... on Bot { x: title } x: id } }", `1:59 1:25 The selections of "x" are different fields, so one of them needs another alias`],
    // The first field agrees with the second, and with the third, which do not agree with each other.
    ["{ nodes { ... on User { x: name } ... on Bot { x: name } ... on Bot { x: title } } }", `1:48 1:71 The selections of "x" are different fields, so one of them needs another alias`],
    // The types of the values have to agree on every object.
    ["{ nodes { ... on User { x: name } ... on Bot { x: size } } }", `1:25 1:48 The selections of "x" have different types, so one of them needs another alias`],
    ["{ nodes { ... on User { size } ... on Bot { size } } }", `1:25 1:45 The selections of "size" have different types, so one of them needs another alias`],
    ["{ nodes { ... on User { size } ... on Named { size } } }", `1:25 1:47 The selections of "size" have different types, so one of them needs another alias`],
    ["{ nodes { ... on User { x: name } ... on Bot { x: tags } } }", `1:25 1:48 The selections of "x" have different types, so one of them needs another alias`],
    ["{ nodes { ... on User { x: owner { id } } ... on Bot { x: name } } }", `1:25 1:56 The selections of "x" have different types, so one of them needs another alias`],
    // Below fields that merge, the same holds.
    ["{ nodes { ... on User { owner { x: name } } ... on Bot { owner { x: size } } } }", `1:33 1:66 The selections of "x" have different types, so one of them needs another alias`],
    ["{ nodes { ... on User { owner { x: name } } ... on Bot { owner { x: id } } } }", `1:33 1:66 The selections of "x" have different types, so one of them needs another alias`],
    ["{ nodes { ... on User { owner { x: name } } ... on Bot { owner { x: name(short: true) } } } }"],
    ["{ nodes { ... on User { owner { x: name } } ... on Bot { owner { y: id } } owner { ... on Named { x: name(short: true) } } } }",
      `1:99 1:33 The selections of "x" have different arguments, so one of them needs another alias`]
  ])("merge fields with the same key only when that can be done: %s", ([document, ...errors]) =>
    Effect.gen(function*() {
      expect(yield* messages(document)).toEqual(errors)
    }))

  it.effect("compare the fields of each object type, but the same ones only once", () =>
    Effect.gen(function*() {
      const Tree: Gql.InterfaceType<"Tree"> = Gql.interface("Tree", () => ({ next: Gql.signature({ output: Tree }) }))
      const next = Gql.field({ output: Tree, resolve: () => Effect.succeed(null) })
      const types = ["A", "B"].map((name): Gql.ObjectType<{}> => Gql.object(name, Schema.Struct({}), { next }, { implements: [Tree] }))
      const compiled = yield* Gql.compile(Gql.schema({ query: { next }, types }))
      const nest = (depth: number, onA: (depth: number) => string, onB: (depth: number) => string): string =>
        depth === 0 ? "__typename" : `next { ${nest(depth - 1, onA, onB)} } ... on A { ${onA(depth)} } ... on B { ${onB(depth)} }`
      // Each level has two types, which add nothing to the level below it.
      const same = nest(60, () => "next { a: __typename }", () => "next { b: __typename }")
      expect(yield* Gql.execute(compiled, { document: `{ next { ${same} } }` })).toEqual({ data: { next: null } })
      // Here they add something to every level below it, so each combination of types is another comparison.
      expect(yield* Gql.execute(compiled, { document: `{ next { ${nest(6, chain("a"), chain("b"))} } }` })).toEqual({ data: { next: null } })
      expect((yield* Gql.execute(compiled, { document: `{ next { ${nest(16, chain("a"), chain("b"))} } }` })).errors)
        .toEqual([{ message: "The fields with the same key on different types need more than 100000 comparisons" }])
      // A conflict that only one combination has is found.
      const deep = nest(4, (depth) => depth === 4 ? "next { next { next { x: next { __typename } } } }" : "a: __typename", (depth) => depth === 1 ? "x: __typename" : "b: __typename")
      expect((yield* Gql.execute(compiled, { document: `{ next { ${deep} } }` })).errors).toHaveLength(1)
      // Only what the document has counts as its selections: seven.
      const document = "{ nodes { x: id x: id ... on User { x: id } ... on Bot { x: id } } }"
      expect(yield* messages(document, { selections: 7 })).toEqual([])
      expect(yield* messages(document, { selections: 6 })).toEqual(["The document has more than 6 selections, with its fragments in place"])
    }))

  it.effect("plan a selection for the types that a response has, and not for all combinations", () =>
    Effect.gen(function*() {
      const Tree: Gql.InterfaceType<"Tree"> = Gql.interface("Tree", () => ({ next: Gql.signature({ output: Tree }) }))
      // Ten object types, and a selection that is twenty deep.
      const kinds: ReadonlyArray<Gql.ObjectType<number, never, "Tree">> = Array.from({ length: 10 }, (_, kind) =>
        Gql.object(`Tree${kind}`, Schema.Number, {
          next: Gql.field({
            output: Tree,
            resolve: (depth) => Effect.sync(() => depth === 0 ? null : Gql.as(kinds[depth % 10] ?? leaf, depth - 1))
          })
        }, { implements: [Tree] }))
      const leaf = Gql.object("Leaf", Schema.Number, { next: Gql.field({ output: Tree, resolve: () => Effect.succeed(null) }) }, { implements: [Tree] })
      const tree = Gql.field({ output: Tree, resolve: () => Effect.succeed(Gql.as(kinds[0] ?? leaf, 18)) })
      const schema = yield* Gql.compile(Gql.schema({ query: { tree }, types: [...kinds, leaf] }))
      const { data } = yield* Gql.execute(schema, { document: `{ tree ${"{ __typename next ".repeat(19)}{ __typename }${" }".repeat(19)} }` })
      expect(JSON.stringify(data).match(/Tree\d/g)?.join(" ")).toBe("Tree0 Tree8 Tree7 Tree6 Tree5 Tree4 Tree3 Tree2 Tree1 Tree0 Tree9 Tree8 Tree7 Tree6 Tree5 Tree4 Tree3 Tree2 Tree1")
    }))
})

const Any = Schema.Struct({})
const of = (output: Gql.OutputType<never>, args: Gql.Arguments = {}) => Gql.field({ args, output, resolve: () => Effect.die("unused") })
const sig = (output: Gql.OutputType<never>, args: Gql.Arguments = {}) => Gql.signature({ args, output })
// These types do not know their fields or names, so that `compile` is the one to find the mistake.
type Loose = Gql.InterfaceType<"Base">
type LooseObject = Gql.ObjectType<{}>
const base = (field: Gql.Signature): Loose => Gql.interface("Base", { f: field })

describe("compile", () => {
  it.effect("compares types with more lists than calls can be deep", () =>
    Effect.gen(function*() {
      expect(yield* compileInLists(Gql.list(Gql.nonNull(Gql.Int)))).toBeDefined()
      expect((yield* Effect.flip(compileInLists(Gql.list(Gql.String)))).message).toMatch(/^Own.x: has the type "\[+String\]+", which does not fit/)
    }))

  const problems = (output: Gql.OutputType<never>, types: ReadonlyArray<LooseObject> = []) =>
    Gql.compile(Gql.schema({ query: { q: of(output) }, types })).pipe(
      Effect.match({ onFailure: ({ message }) => message.split("\n"), onSuccess: () => [] })
    )

  const Impl: LooseObject = Gql.object("Impl", Any, { f: of(Gql.String) }, { implements: [base(sig(Gql.String))] })
  const Parent = Gql.interface("Parent", { p: sig(Gql.Int) })
  const Child = Gql.interface("Child", { p: sig(Gql.Int) }, { implements: [Parent] })
  const Pair = Gql.union("Pair", [Impl])

  it.effect.each<readonly [name: string, own: Gql.OutputType<never>, expected: Gql.OutputType<never>, fits: boolean]>([
    ["the same type", Gql.String, Gql.String, true],
    ["another scalar", Gql.ID, Gql.String, false],
    ["a type that is never null", Gql.nonNull(Gql.String), Gql.String, true],
    ["a type that can be null", Gql.String, Gql.nonNull(Gql.String), false],
    ["a list with items that are never null", Gql.nonNull(Gql.list(Gql.nonNull(Gql.Int))), Gql.list(Gql.Int), true],
    ["a list with items that can be null", Gql.list(Gql.Int), Gql.list(Gql.nonNull(Gql.Int)), false],
    ["an item in place of a list", Gql.Int, Gql.list(Gql.Int), false],
    ["a list in place of an item", Gql.list(Gql.Int), Gql.Int, false],
    ["an interface that implements it", Child, Parent, true],
    ["an interface that it implements", Parent, Child, false],
    ["a member of the union", Impl, Pair, true],
    ["the union of a member", Pair, Impl, false],
    ["an object that is not a member", Gql.object("Other", Any, { f: of(Gql.Int) }), Pair, false]
  ])("compares the type of a field with that of the interface: %s", ([, own, expected, fits]) =>
    Effect.gen(function*() {
      const Top: Gql.InterfaceType<"Top"> = Gql.interface("Top", { t: sig(expected) })
      const found = yield* problems(Gql.object("Under", Any, { t: of(own) }, { implements: [Top] }))
      if (fits) expect(found).toEqual([])
      else expect(found).toEqual([expect.stringMatching(/^Under\.t: has the type ".*", which does not fit ".*" of "Top\.t"$/)])
    }))

  it.effect.each<readonly [name: string, type: () => Gql.OutputType<never>, ...problems: ReadonlyArray<string>]>([
    ["an interface without implementations", () => Parent],
    ["a field without a type", () => Gql.object("A", Any, { f: of(undefined as unknown as typeof Gql.Int) }, { implements: [base(sig(Gql.Int))] }), "A.f: does not have an output type"],
    ["an interface with a field without a type", () => Gql.object("A", Any, { f: of(Gql.Int) }, { implements: [base(sig(undefined as unknown as typeof Gql.Int))] }), "Base.f: does not have an output type"],
    ["a missing field", () => Gql.object("A", Any, { g: of(Gql.Int) }, { implements: [base(sig(Gql.Int))] }), `A: has no field "f", which "Base" has`],
    ["a missing field of an interface", () => Gql.interface("A", { g: sig(Gql.Int) }, { implements: [base(sig(Gql.Int))] }), `A: has no field "f", which "Base" has`],
    ["a missing argument", () => Gql.object("A", Any, { f: of(Gql.Int) }, { implements: [base(sig(Gql.Int, { x: Gql.Int }))] }), `A.f: has no argument "x", which "Base.f" has`],
    ["an argument of another type", () => Gql.object("A", Any, { f: of(Gql.Int, { x: Gql.nonNull(Gql.Int) }) }, { implements: [base(sig(Gql.Int, { x: Gql.Int }))] }),
      `A.f(x:): has the type "Int!", and not "Int" like in "Base.f"`],
    ["a required argument of its own", () => Gql.object("A", Any, { f: of(Gql.Int, { x: Gql.nonNull(Gql.Int) }) }, { implements: [base(sig(Gql.Int))] }), `A.f(x:): cannot be required, because "Base.f" does not have it`],
    ["other arguments of its own", () => Gql.object("A", Any, { f: of(Gql.Int, { x: Gql.Int, y: Gql.withDefault(Gql.nonNull(Gql.Int), 1) }) }, { implements: [base(sig(Gql.Int))] })],
    ["an interface twice", () => Gql.object("A", Any, { p: of(Gql.Int) }, { implements: [Parent, Parent] }), `A: implements "Parent" more than once`],
    ["an interface without its own interfaces", () => Gql.object("A", Any, { p: of(Gql.Int) }, { implements: [Child] }), `A: also has to implement "Parent", because "Child" does`],
    ["something that is not an interface", () => Gql.object("A", Any, { p: of(Gql.Int) }, { implements: [Impl as unknown as typeof Parent] }), "A: implements something that is not an interface"],
    ["nothing where an interface should be", () => Gql.object("A", Any, { p: of(Gql.Int) }, { implements: [undefined as unknown as typeof Parent] }), "A: implements something that is not an interface"],
    ["an interface with its own name", () => Gql.interface("Parent", { p: sig(Gql.Int) }, { implements: [Parent] }), `Parent: refers to a second type with the name "Parent"`],
    ["an interface without fields", () => Gql.interface("A", {}), "A: has no fields"],
    ["an interface with fields that cannot be read", () => Gql.interface("A", () => {
      throw new Error("Not ready")
    }), "A: its fields cannot be read: Error: Not ready"],
    ["an object with fields that cannot be read, which says nothing about its interfaces", () => Gql.object("A", Any, () => {
      throw new Error("Not ready")
    }, { implements: [base(sig(Gql.Int))] }), "A: its fields cannot be read: Error: Not ready"],
    ["an interface with something that is not a signature", () => Gql.interface("A", { x: Gql.Int as unknown as Gql.Signature }), "A.x: is not a signature"],
    ["an interface with a reserved name", () => Gql.interface("__A", { "a-b": sig(Gql.Int) }), `__A: "__A" is reserved, because it starts with "__"`, `__A.a-b: "a-b" is not a valid name`],
    ["an interface with a field and an argument that are not of a type for that", () => Gql.interface("A", { x: Gql.signature({ args: { y: Parent as unknown as Gql.InputType<string> }, output: Gql.input("I", { z: Gql.Int }) as unknown as typeof Gql.Int }) }),
      "A.x: does not have an output type", "A.x(y:): is not an input type"],
    ["a union without members", () => Gql.union("U", []), "U: has no members"],
    ["a union with the same member twice", () => Gql.union("U", [Impl, Impl]), `U: has the member "Impl" more than once`],
    ["a union of an interface", () => Gql.union("U", [Impl, Parent as unknown as typeof Impl]), "U: its member 2 is not an object type"],
    ["a union with members that cannot be read", () => Gql.union("U", () => {
      throw new Error("Not ready")
    }), "U: its members cannot be read: Error: Not ready"]
  ])("checks a schema with %s", ([, type, ...expected]) =>
    Effect.gen(function*() {
      expect(yield* problems(type())).toEqual(expected)
    }))

  it.effect("checks the types that no field refers to", () =>
    Effect.gen(function*() {
      const A: LooseObject = Gql.object("A", Any, { g: of(Gql.Int) }, { implements: [base(sig(Gql.Int))] })
      expect(yield* problems(Gql.Int, [A, Parent as unknown as LooseObject])).toEqual(["types[1]: is not an object type", `A: has no field "f", which "Base" has`])
    }))
})
