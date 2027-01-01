import { describe, expect, it } from "@effect/vitest"
import { Effect, Result, Schema, Stream } from "effect"
import * as Gql from "../../src/index.ts"

const number = Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) })
const User: Gql.ObjectType<{ readonly id: string }> = Gql.object("User", Schema.Struct({ id: Schema.String }), () => ({
  id: Gql.property("id", Gql.ID),
  friends: Gql.field({ output: Gql.list(User), resolve: () => Effect.succeed([{ id: "2" }, { id: "3" }]) }),
  names: Gql.field({ output: Gql.nonNull(Gql.list(Gql.String)), resolve: () => Effect.succeed(["a", "b"]) })
}))
const user = Gql.field({ output: User, resolve: () => Effect.succeed({ id: "1" }) })
const fields = { n: number, user, users: Gql.field({ output: Gql.list(User), resolve: () => Effect.succeed([{ id: "1" }]) }) }
const withDirectives = (directives: ReadonlyArray<Gql.DirectiveType<never>>) => Gql.compile(Gql.schema({ query: fields, mutation: fields, directives }))
const both = withDirectives([Gql.defer, Gql.stream])
const execute = (document: string, variables: Gql.Variables = {}) => Effect.flatMap(both, (schema) => Gql.execute(schema, { document, variables }))
const problems = ({ errors = [] }: Gql.ExecutionResult) => errors.map(({ locations = [], message }) => [...locations.map(({ column, line }) => `${line}:${column}`), message].join(" "))

describe("a schema that lists @defer and @stream", () => {
  it.effect("declares them as the proposal does", () =>
    Effect.gen(function*() {
      const text = Gql.toSDL(yield* both)
      expect(text).toContain(`"Allows the fields of this fragment to come later than the rest of the response."
directive @defer(
  "When it is false, this directive does nothing."
  if: Boolean! = true
  "A name for the part that comes later. It is unique in the document, and not a variable."
  label: String
) on FRAGMENT_SPREAD | INLINE_FRAGMENT
`)
      expect(text).toContain(`
  label: String
  "How many items come with the rest at least."
  initialCount: Int! = 0
) on FIELD
`)
    }))

  it.effect("shows them in introspection", () =>
    Effect.gen(function*() {
      const { data } = yield* execute("{ __schema { directives { name isRepeatable locations args { name defaultValue } } } }")
      expect(data).toMatchObject({ __schema: { directives: expect.arrayContaining([
        { name: "defer", isRepeatable: false, locations: ["FRAGMENT_SPREAD", "INLINE_FRAGMENT"], args: [{ name: "if", defaultValue: "true" }, { name: "label", defaultValue: null }] },
        { name: "stream", isRepeatable: false, locations: ["FIELD"], args: [{ name: "if", defaultValue: "true" }, { name: "label", defaultValue: null }, { name: "initialCount", defaultValue: "0" }] }
      ]) as unknown } })
    }))

  it.effect("can have one of them without the other", () =>
    Effect.gen(function*() {
      const document = "{ user { ... @defer { friends @stream { id } } } }"
      expect(problems(yield* Gql.execute(yield* withDirectives([Gql.defer]), { document }))).toEqual([`1:31 The schema has no directive "@stream"`])
      expect(problems(yield* Gql.execute(yield* withDirectives([Gql.defer]), { document: "mutation { users @stream { id } }" }))).toEqual([`1:18 The schema has no directive "@stream"`])
      expect(problems(yield* Gql.execute(yield* withDirectives([Gql.stream]), { document }))).toEqual([`1:14 The schema has no directive "@defer"`])
    }))
})

it.effect("a schema whose introspection is turned off accepts them in the same way, and its errors say no more than others do", () =>
  Effect.gen(function*() {
    const schema = yield* Gql.compile(Gql.schema({ query: fields, mutation: fields, directives: [Gql.defer, Gql.stream] }), { introspection: false })
    const run = (document: string) => Gql.execute(schema, { document })
    expect(yield* run("{ __typename user { ... @defer { id } names @stream } }")).toEqual({ data: { __typename: "Query", user: { id: "1", names: ["a", "b"] } } })
    // A field that exists gives its type, as when its selections are missing. One that does not exist gives nothing.
    expect(problems(yield* run("{ user @stream { id } }"))).toEqual([`1:8 The directive "@stream" cannot be used here, because the type "User" is not a list`])
    expect(problems(yield* run("{ guess @stream { id } }"))).toEqual([`1:3 The type "Query" has no field "guess"`])
    expect(problems(yield* run("{ __schema { types @stream { name } } }"))).toEqual([`1:3 "__schema" is not available, because introspection is turned off`])
  }))

it.effect("a schema that does not list @defer and @stream neither shows nor accepts them", () =>
  Effect.gen(function*() {
    const schema = yield* withDirectives([])
    expect(Gql.toSDL(schema)).not.toMatch(/@defer|@stream/)
    expect((yield* Gql.execute(schema, { document: "{ __schema { directives { name } } }" })).data).toEqual({
      __schema: { directives: ["skip", "include", "deprecated", "specifiedBy", "oneOf"].map((name) => ({ name })) }
    })
    expect(problems(yield* Gql.execute(schema, { document: `{ ... @defer(label: "a") { n } users @stream(label: "a") { id } }` }))).toEqual([
      `1:7 The schema has no directive "@defer"`,
      `1:38 The schema has no directive "@stream"`
    ])
  }))

it.effect.each(["defer", "stream"])("no other directive can have the name @%s, whether clients can use it or not", (name) =>
  Effect.gen(function*() {
    const own = Gql.directive(name, { locations: ["FIELD", "OBJECT"] })
    const message = `has the name of a directive of the GraphQL proposal for incremental delivery, which is "Gql.${name}"`
    expect((yield* Effect.flip(withDirectives([own]))).message).toContain(message)
    const Applied = Gql.object("Applied", Schema.Struct({}), { n: number }, { appliedDirectives: [Gql.apply(own)] })
    const schema = Gql.schema({ query: { applied: Gql.field({ output: Applied, resolve: () => Effect.succeed({}) }) } })
    expect((yield* Effect.flip(Gql.compile(schema))).message).toContain(message)
  }))

describe("execute gives one complete result", () => {
  it.effect.each<readonly [document: string, data: object]>([
    ["{ user { id ... @defer { names } } }", { user: { id: "1", names: ["a", "b"] } }],
    [`{ ...F @defer(label: "f") n } fragment F on Query { user { id } }`, { user: { id: "1" }, n: 1 }],
    [`{ user { friends @stream(initialCount: 1, label: "s") { id } names @stream } }`, { user: { friends: [{ id: "2" }, { id: "3" }], names: ["a", "b"] } }],
    ["mutation { user { ... @defer { friends @stream { id } } } }", { user: { friends: [{ id: "2" }, { id: "3" }] } }],
    // What is left out stays out.
    ["{ n ... @defer @skip(if: true) { user { id } } }", { n: 1 }]
  ])("%s", ([document, data]) =>
    Effect.gen(function*() {
      expect(yield* execute(document)).toEqual({ data })
    }))

  it.effect("whatever their arguments are, because it does not read them", () =>
    Effect.gen(function*() {
      const document = "query ($if: Boolean = true, $count: Int = 0) { user { ... @defer(if: $if) { id } names @stream(if: $if, initialCount: $count) } }"
      for (const variables of [{}, { if: false }, { if: null, count: null }, { count: -1 }]) {
        expect(yield* execute(document, variables)).toEqual({ data: { user: { id: "1", names: ["a", "b"] } } })
      }
    }))

  it.effect("in which a field runs once, also when it is selected with and without @defer", () =>
    Effect.gen(function*() {
      let calls = 0
      const counted = Gql.field({ output: Gql.Int, resolve: () => Effect.sync(() => ++calls) })
      const schema = yield* Gql.compile(Gql.schema({ query: { counted }, directives: [Gql.defer] }))
      expect(yield* Gql.execute(schema, { document: "{ counted ... @defer { counted } ... @defer { counted } }" })).toEqual({ data: { counted: 1 } })
      expect(calls).toBe(1)
    }))
})

describe("a document is refused", () => {
  it.effect.each<readonly [rule: string, document: string, errors: ReadonlyArray<string>]>([
    ["@defer at the root of a mutation", "mutation { ... @defer { n } }", [`1:16 The directive "@defer" cannot be used at the root of a mutation`]],
    ["@defer at the root, also when it is switched off", "mutation { ... { ...F @defer(if: false) } } fragment F on Mutation { n }", [`1:23 The directive "@defer" cannot be used at the root of a mutation`]],
    ["@stream at the root of a mutation, in a fragment", "mutation { ...F } fragment F on Mutation { users @stream { id } }", [`1:50 The directive "@stream" cannot be used at the root of a mutation`]],
    ["@stream at the root of two mutations, in one fragment", "mutation A { ...F } mutation B { ...F } fragment F on Mutation { users @stream { id } }", [`1:72 The directive "@stream" cannot be used at the root of a mutation`]],
    ["@defer on the first use of a fragment at the root", "mutation { ...F @defer ...F } fragment F on Mutation { n }", [`1:17 The directive "@defer" cannot be used at the root of a mutation`]],
    ["@defer in a mutation after one that uses the same fragment without it", "mutation A { ...F } mutation B { ...F @defer } fragment F on Mutation { n }", [`1:39 The directive "@defer" cannot be used at the root of a mutation`]],
    ["a label that is a variable", "query ($l: String) { ... @defer(label: $l) { n } }", [`1:40 The label of "@defer" cannot be a variable, because it has to be known before the operation runs`]],
    ["a label that is used twice", `{ ... @defer(label: "a") { n } users @stream(label: "a") { id } ...F } fragment F on Query { ... @defer(label: "a") { user { id } } }`, [
      `1:21 1:53 1:112 There is more than one "@defer" or "@stream" with the label "a"`
    ]],
    ["a label that is used in two operations", `query A { ... @defer(label: "a") { n } } query B { ... @defer(label: "a") { n } }`, [`1:29 1:70 There is more than one "@defer" or "@stream" with the label "a"`]],
    ["@stream on a field that is not a list", "{ user @stream { id } }", [`1:8 The directive "@stream" cannot be used here, because the type "User" is not a list`]],
    ["@stream on a field that is not a list, below a fragment on its type", "{ user { ...F } } fragment F on User { ... on User { id @stream } }", [`1:57 The directive "@stream" cannot be used here, because the type "ID" is not a list`]],
    ["@defer on a field, and @stream on a fragment", "{ user @defer { id } ... @stream { n } }", [
      `1:8 The directive "@defer" cannot be used here, because it is not for FIELD`,
      `1:26 The directive "@stream" cannot be used here, because it is not for INLINE_FRAGMENT`
    ]],
    ["@stream on a fragment at the root of a mutation, and not twice", "mutation { ... @stream { n } }", [`1:16 The directive "@stream" cannot be used here, because it is not for INLINE_FRAGMENT`]],
    ["@stream on a field that is not a list, below a fragment without a type", "{ user { ... { id @stream } } }", [`1:19 The directive "@stream" cannot be used here, because the type "ID" is not a list`]],
    ["a streamed field next to one with the same key", "{ users { id } users @stream { id } }", [`1:16 1:3 The selections of "users" cannot be merged when one has "@stream", so one of them needs another alias`]],
    ["two streamed fields with the same key and arguments", "{ users @stream { id } ...F } fragment F on Query { users @stream { id } }", [`1:3 1:53 The selections of "users" cannot be merged when one has "@stream", so one of them needs another alias`]],
    ["a streamed field next to one with the same key, below fields that merge", "{ user { names } user { names @stream } }", [`1:25 1:10 The selections of "names" cannot be merged when one has "@stream", so one of them needs another alias`]]
  ])("for %s", ([, document, errors]) =>
    Effect.gen(function*() {
      const result = yield* execute(document)
      expect(problems(result)).toEqual(errors)
      expect(result).not.toHaveProperty("data")
    }))

  it.effect("for a streamed field with the key of one on another object type", () =>
    Effect.gen(function*() {
      const list = Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed([1]) })
      const [A, B] = [Gql.object("A", Schema.Struct({}), { list }), Gql.object("B", Schema.Struct({}), { list })]
      const either = Gql.field({ output: Gql.union("Either", [A, B]), resolve: () => Effect.succeed(Gql.as(A, {})) })
      const schema = yield* Gql.compile(Gql.schema({ query: { either }, directives: [Gql.stream] }))
      const run = (document: string) => Gql.execute(schema, { document })
      expect(yield* run("{ either { ... on A { list } ... on B { list } } }")).toEqual({ data: { either: { list: [1] } } })
      expect(problems(yield* run("{ either { ... on A { list } ... on B { list @stream } } }"))).toEqual([
        `1:41 1:23 The selections of "list" cannot be merged when one has "@stream", so one of them needs another alias`
      ])
    }))

  it.effect.each<readonly [what: string, document: string]>([
    ["different labels and no label", `{ ... @defer(label: "a") { n } ... @defer(label: "b") { n } ... @defer { n } ... @defer(label: null) { n } ... @defer(label: null) { n } }`],
    ["one fragment in many places", `{ a: user { ...F } b: user { ...F } } fragment F on User { names @stream(label: "a") ... @defer(label: "b") { id } }`],
    ["both at the root of a query", "{ ... @defer { n } users @stream { id } }"],
    ["@stream on a list that cannot be null", "{ user { names @stream } }"],
    ["@defer on a fragment that the root of a mutation already has", "mutation { ...F ... { ...F @defer } } fragment F on Mutation { n }"],
    ["both below the root of a mutation", "mutation { user { names @stream ... @defer { id } } }"]
  ])("but not for %s", ([, document]) =>
    Effect.gen(function*() {
      expect(yield* execute(document)).not.toHaveProperty("errors")
    }))

  it.effect.each<readonly [what: string, selection: string]>([
    ["directives", `... ${"@mark ".repeat(50_000)} { n }`],
    ["selections on an unknown type", `... on Missing { ${"... { n } ".repeat(20_000)} }`]
  ])("about as fast in mutations as in queries, also when many operations share a fragment with many %s", ([, selection]) =>
    Effect.gen(function*() {
      const mark = Gql.directive("mark", { locations: ["INLINE_FRAGMENT"], repeatable: true })
      const schema = yield* Gql.compile(Gql.schema({ query: fields, mutation: fields, directives: [Gql.defer, mark] }), {
        limits: { bytes: 10_000_000, tokens: 1_000_000, selections: 1_000_000 }
      })
      const time = Effect.fnUntraced(function*(type: "query" | "mutation", root: string) {
        const operations = Array.from({ length: 15_000 }, (_, index) => `${type} A${index} { ...F }`).join(" ")
        const document = `${operations} fragment F on ${root} { ${selection} }`
        // The fastest of three, because another process can take the time of one.
        let fastest = Number.POSITIVE_INFINITY
        for (let attempt = 0; attempt < 3; attempt++) {
          const start = performance.now()
          yield* Effect.exit(Gql.prepare(schema, { document, operationName: "A0" }))
          fastest = Math.min(fastest, performance.now() - start)
        }
        return fastest
      })
      const asQuery = yield* time("query", "Query")
      // Reading these again for each operation takes many times as long.
      expect((yield* time("mutation", "Mutation")) / asQuery).toBeLessThan(5)
    }), 60_000)

  it.effect("but not for @defer on an ordinary type with the name of a root type", () =>
    Effect.gen(function*() {
      const Mutation = Gql.object("Mutation", Schema.Struct({}), { n: number })
      const schema = yield* Gql.compile(Gql.schema({ query: { change: Gql.field({ output: Mutation, resolve: () => Effect.succeed({}) }) }, directives: [Gql.defer] }))
      expect(yield* Gql.execute(schema, { document: "{ change { ... @defer { n } } }" })).toEqual({ data: { change: { n: 1 } } })
    }))
})

describe("a subscription", () => {
  const open = Effect.fnUntraced(function*(document: string, variables: Gql.Variables = {}) {
    let sources = 0
    const users = Gql.subscription({
      output: Gql.list(User),
      subscribe: () => Effect.sync(() => {
        sources++
        return Stream.make([{ id: "1" }])
      }),
      resolve: (event) => Effect.succeed(event)
    })
    const schema = yield* Gql.compile(Gql.schema({ query: fields, subscription: { users }, directives: [Gql.defer, Gql.stream] }))
    const started = yield* Gql.subscribe(schema, { document, variables })
    return { results: Result.isSuccess(started) ? yield* Stream.runCollect(started.success) : problems(started.failure), sources }
  })
  const complete = { results: [{ data: { users: [{ id: "1", names: ["a", "b"] }] } }], sources: 1 }

  it.effect.each<readonly [place: string, document: string, errors: ReadonlyArray<string>]>([
    ["at its root", "subscription ($x: Boolean!) { users @stream(if: $x) { id } }", [`1:37 The directive "@stream" cannot be used at the root of a subscription`]],
    ["that is always active", "subscription { users { ... @defer { id } names @stream(if: true) } }", [
      `1:28 A subscription cannot use "@defer" without an argument "if" that can be false`,
      `1:48 A subscription cannot use "@stream" without an argument "if" that can be false`
    ]],
    ["that is always active, in a fragment of two subscriptions", "subscription A { users { ...F } } subscription B { users { ...F } } fragment F on User { ... @skip(if: false) @include(if: true) { ... @defer { id } } }", [
      `1:136 A subscription cannot use "@defer" without an argument "if" that can be false`
    ]]
  ])("is not valid with a directive %s", ([, document, errors]) =>
    Effect.gen(function*() {
      expect(yield* open(document)).toEqual({ results: errors, sources: 0 })
    }))

  it.effect("starts when its variables switch the directives off, and is refused before its source is created when they do not", () =>
    Effect.gen(function*() {
      const document = "subscription ($d: Boolean!, $s: Boolean = true) { users { ...F names @stream(if: $s) } } fragment F on User { ... @defer(if: $d) { id } }"
      expect(yield* open(document, { d: false, s: false })).toEqual(complete)
      expect(yield* open(document, { d: true, s: false })).toEqual({ results: [`1:115 A subscription can only use "@defer" when its argument "if" is false`], sources: 0 })
      expect(yield* open(document, { d: false })).toEqual({ results: [`1:70 A subscription can only use "@stream" when its argument "if" is false`], sources: 0 })
      expect((yield* open("subscription ($d: Boolean) { users { ... @defer(if: $d) { id } } }")).sources).toBe(0)
      const nullable = "subscription ($d: Boolean = false) { users { id names ... @defer(if: $d) { id } } }"
      expect(yield* open(nullable)).toEqual(complete)
      expect(yield* open(nullable, { d: null })).toEqual({ results: [`1:59 A subscription can only use "@defer" when its argument "if" is false`], sources: 0 })
    }))

  it.effect("does not count what @skip and @include leave out", () =>
    Effect.gen(function*() {
      const document = "subscription ($x: Boolean!) { users { id names ... @include(if: $x) { ...F } ...F @skip(if: true) } } fragment F on User { ... @defer { id } }"
      expect(yield* open(document, { x: false })).toEqual(complete)
      expect(yield* open(document, { x: true })).toEqual({ results: [`1:128 A subscription can only use "@defer" when its argument "if" is false`], sources: 0 })
    }))
})
