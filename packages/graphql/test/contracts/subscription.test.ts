import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Result, Schema, Stream } from "effect"
import * as Gql from "../../src/index.ts"

const one = Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) })
const query = { one }

/** A schema with a subscription, and the list of what the application did for it. */
const counting = () => {
  const calls: Array<string> = []
  const ticks = Gql.subscription({
    description: "Counts.",
    args: { from: Gql.withDefault(Gql.Int, 0) },
    output: Gql.nonNull(Gql.Int),
    subscribe: ({ from }) => Effect.sync(() => {
      calls.push("subscribe")
      return Stream.succeed(from ?? 0)
    }),
    resolve: (tick) => Effect.sync(() => {
      calls.push("resolve")
      return tick
    })
  })
  return { calls, schema: Gql.schema({ query, subscription: { ticks } }) }
}

describe("a schema with subscriptions", () => {
  it.effect("tells clients which type a subscription starts with", () =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(counting().schema)
      const document = "{ __schema { mutationType { name } subscriptionType { name fields { name description args { name defaultValue } type { kind } } } } }"
      expect((yield* Gql.execute(compiled, { document })).data).toEqual({
        __schema: {
          mutationType: null,
          subscriptionType: { name: "Subscription", fields: [{ name: "ticks", description: "Counts.", args: [{ name: "from", defaultValue: "0" }], type: { kind: "NON_NULL" } }] }
        }
      })
    }))

  it.effect("is not every schema with a type of that name", () =>
    Effect.gen(function*() {
      const Subscription = Gql.object("Subscription", Schema.Struct({}), { one })
      const compiled = yield* Gql.compile(Gql.schema({ query: { mine: Gql.field({ output: Subscription, resolve: () => Effect.succeed({}) }) } }))
      expect((yield* Gql.execute(compiled, { document: "{ __schema { subscriptionType { name } } }" })).data).toEqual({ __schema: { subscriptionType: null } })
    }))

  it.effect("has them in its text", () =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(counting().schema)
      expect(Gql.toSDL(compiled)).toBe("type Query {\n  one: Int\n}\n\ntype Subscription {\n  \"Counts.\"\n  ticks(from: Int = 0): Int!\n}\n")
    }))

  it.effect("names the types of all operations in its text when it says something about itself", () =>
    Effect.gen(function*() {
      const ticks = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.empty), resolve: () => Effect.succeed(1) })
      const compiled = yield* Gql.compile(Gql.schema({ description: "About", query, mutation: { one }, subscription: { ticks } }))
      expect(Gql.toSDL(compiled)).toMatch(/^"About"\nschema \{\n {2}query: Query\n {2}mutation: Mutation\n {2}subscription: Subscription\n\}\n/)
    }))

  it.effect.each<readonly [string, (ticks: never) => Gql.SchemaDefinition<unknown>, string, string]>([
    ["a field without a source as a subscription", () => Gql.schema({ query, subscription: { one: one as never } }), "Subscription.one", "is not made with `subscription`, so it has no source of events"],
    ["a subscription in a query", (ticks) => Gql.schema({ query: { ticks } }), "Query.ticks", "is made with `subscription`, which is only for the fields of the subscription type"],
    ["a subscription in a mutation", (ticks) => Gql.schema({ query, mutation: { ticks } }), "Mutation.ticks", "is made with `subscription`, which is only for the fields of the subscription type"],
    ["a subscription in an object", (ticks) => {
      const Clock = Gql.object("Clock", Schema.Struct({}), { ticks })
      return Gql.schema({ query: { clock: Gql.field({ output: Clock, resolve: () => Effect.succeed({}) }) } })
    }, "Clock.ticks", "is made with `subscription`, which is only for the fields of the subscription type"],
    ["a subscription type without fields", () => Gql.schema({ query, subscription: {} }), "Subscription", "has no fields"],
    ["another type with its name", (ticks) => {
      const Other = Gql.object("Subscription", Schema.Struct({}), { one })
      return Gql.schema({ query: { other: Gql.field({ output: Other, resolve: () => Effect.succeed({}) }) }, subscription: { ticks } })
    }, "Query.other", "refers to a second type with the name \"Subscription\""]
  ])("cannot have %s", ([, declare, path, message]) =>
    Effect.gen(function*() {
      // TypeScript refuses most of these, and code without types can still write them.
      const ticks = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.empty), resolve: () => Effect.succeed(1) })
      const error = yield* Effect.flip(Gql.compile(declare(ticks as never)))
      expect(error.diagnostics).toEqual([{ path, message }])
    }))
})

describe("a document with a subscription", () => {
  const problems = Effect.fnUntraced(function*(document: string) {
    const compiled = yield* Gql.compile(counting().schema)
    const error = yield* Effect.flip(Gql.prepare(compiled, { document }))
    return error.errors.map(({ locations = [], message }) => [...locations.map(({ column }) => column), message].join(" "))
  })
  const conditional = `The field of a subscription cannot have "@skip" or "@include", also not on a fragment around it`

  // The corpus has a case for each part of the rule. These say what the client reads.
  it.effect.each<readonly [string, ReadonlyArray<string>]>([
    ["subscription { }", ["1 A subscription has to select a field"]],
    ["subscription { ticks b: ticks c: ticks }", ["16 22 A subscription can only select one field"]],
    ["subscription { ticks ticks __typename }", [`28 A subscription cannot select "__typename" at its root`, "16 28 A subscription can only select one field"]],
    ["subscription { ...F @skip(if: true) } fragment F on Subscription { ticks @include(if: true) }", [`21 ${conditional}`]],
    ["subscription { __schema { __typename } }", [`16 The type "Subscription" has no field "__schema"`]],
    ["subscription { ticks ... on Query { one } }", [`22 A fragment on "Query" never applies to "Subscription"`]]
  ])("is refused when it breaks the rule of one field: %s", ([document, expected]) =>
    Effect.gen(function*() {
      expect(yield* problems(document)).toEqual(expected)
    }))

  it.effect("reports a problem in a fragment once for each operation, and no more than the limit", () =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(counting().schema, { limits: { errors: 2 } })
      const operations = Array.from({ length: 10 }, (_, index) => `subscription S${index} { ...F }`).join(" ")
      const error = yield* Effect.flip(Gql.prepare(compiled, { document: `${operations} fragment F on Subscription { ticks other: ticks }` }))
      expect(error.errors.map(({ message }) => message)).toEqual([
        "A subscription can only select one field", "A subscription can only select one field", "The document has more than 2 errors"
      ])
    }))

  it.effect.each([
    ["conditions", `ticks ${"@skip(if: true) ".repeat(400)}`],
    ["fields", Array.from({ length: 90 }, (_, index) => `f${index}: ticks`).join(" ")],
    ["fields for introspection", Array.from({ length: 90 }, (_, index) => `f${index}: __typename`).join(" ")]
  ])("gets a short response when many operations share a fragment with many %s", ([, selections]) =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(counting().schema)
      const operations = Array.from({ length: 101 }, (_, index) => `subscription S${index} { ...F }`).join(" ")
      const result = yield* Gql.execute(compiled, { document: `${operations} fragment F on Subscription { ${selections} }` })
      expect(result.errors?.length).toBe(101)
      expect(JSON.stringify(result).length).toBeLessThan(25_000)
    }))

  it.effect("is checked about as fast as a query, also when many operations share a fragment with many directives", () =>
    Effect.gen(function*() {
      const mark = Gql.directive("mark", { locations: ["FIELD"], repeatable: true })
      const ticks = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.empty), resolve: () => Effect.succeed(1) })
      const compiled = yield* Gql.compile(Gql.schema({ query: { ticks: one }, subscription: { ticks }, directives: [mark] }), {
        limits: { bytes: 10_000_000, tokens: 1_000_000, selections: 1_000_000 }
      })
      const time = Effect.fnUntraced(function*(type: "query" | "subscription", root: string) {
        const operations = Array.from({ length: 4_000 }, (_, index) => `${type} S${index} { ...F }`).join(" ")
        const document = `${operations} fragment F on ${root} { ticks ${"@mark ".repeat(40_000)}}`
        // The fastest of three, which other programs disturb least.
        let fastest = Number.POSITIVE_INFINITY
        for (let run = 0; run < 3; run++) {
          const start = performance.now()
          yield* Gql.prepare(compiled, { document, operationName: "S0" })
          fastest = Math.min(fastest, performance.now() - start)
        }
        return fastest
      })
      const asQuery = yield* time("query", "Query")
      // Reading the directives again for each operation takes 20 times as long.
      expect((yield* time("subscription", "Subscription")) / asQuery).toBeLessThan(5)
      // Only the ratio says something. On a busy machine both take long.
    }), 60_000)

  it.effect("can run its queries", () => {
    const { calls, schema } = counting()
    return Effect.gen(function*() {
      const compiled = yield* Gql.compile(schema)
      const document = "query Q { one } subscription S { ticks }"
      expect(yield* Gql.execute(compiled, { document, operationName: "Q" })).toEqual({ data: { one: 1 } })
      expect(calls).toEqual([])
    })
  })

  it.effect.each([["Q", "query"], ["M", "mutation"], ["S", "subscription"]] as const)("says of the operation %s its name, and that it is a %s", ([operationName, type]) =>
    Effect.gen(function*() {
      const ticks = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.empty), resolve: () => Effect.succeed(1) })
      const compiled = yield* Gql.compile(Gql.schema({ query, mutation: { one }, subscription: { ticks } }))
      const operation = yield* Gql.prepare(compiled, { document: "query Q { one } mutation M { one } subscription S { ticks }", operationName })
      expect(operation).toMatchObject({ name: operationName, type })
    }))

  it.effect("has the name that the document gives it, also when the request names none", () =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(Gql.schema({ query }))
      expect((yield* Gql.prepare(compiled, { document: "query Only { one }" })).name).toBe("Only")
      expect("name" in (yield* Gql.prepare(compiled, { document: "{ one }" }))).toBe(false)
    }))

  it.effect("is not run by `execute` when a copy of its operation says that it is a query", () => {
    const { calls, schema } = counting()
    return Effect.gen(function*() {
      const compiled = yield* Gql.compile(schema)
      const operation = yield* Gql.prepare(compiled, { document: "subscription { ticks }" })
      expect(yield* Gql.execute(compiled, { operation: { ...operation, type: "query" } })).toMatchObject({ errors: [{ message: "Subscriptions are not available here" }] })
      expect(calls).toEqual([])
    })
  })

  it.effect("is the only one that `subscribe` runs, also when a copy of a query says that it is a subscription", () => {
    const { calls, schema } = counting()
    return Effect.gen(function*() {
      const compiled = yield* Gql.compile(schema)
      const operation = yield* Gql.prepare(compiled, { document: "{ one }" })
      expect(yield* Gql.subscribe(compiled, { operation: { ...operation, type: "subscription" } })).toMatchObject(Result.fail({ errors: [{ message: "Only subscriptions are available here" }] }))
      expect(calls).toEqual([])
    }).pipe(Effect.scoped)
  })

  it.effect("needs its services only when a client subscribes", () => {
    class Ticks extends Context.Service<Ticks, Stream.Stream<number>>()("test/Ticks") {}
    const ticks = Gql.subscription({ output: Gql.Int, subscribe: () => Ticks, resolve: (tick) => Ticks.use(() => Effect.succeed(tick)) })
    // Nothing provides `Ticks`, which TypeScript accepts for `execute`.
    return Effect.gen(function*() {
      const compiled = yield* Gql.compile(Gql.schema({ query, mutation: { one }, subscription: { ticks } }))
      expect(yield* Gql.execute(compiled, { document: "{ one }" })).toEqual({ data: { one: 1 } })
      expect(yield* Gql.execute(compiled, { document: "mutation { one }" })).toEqual({ data: { one: 1 } })
      expect(yield* Gql.execute(compiled, { document: "subscription { ticks }" })).toEqual({
        errors: [{ message: "Subscriptions are not available here", locations: [{ line: 1, column: 1 }] }]
      })
    })
  })

  it.effect("is not run by `execute`, not even in part", () => {
    const { calls, schema } = counting()
    return Effect.gen(function*() {
      const compiled = yield* Gql.compile(schema)
      const refused = { errors: [{ message: "Subscriptions are not available here", locations: [{ line: 1, column: 1 }] }] }
      expect(yield* Gql.execute(compiled, { document: "subscription { ticks }" })).toEqual(refused)
      const operation = yield* Gql.prepare(compiled, { document: "subscription { ticks }" })
      expect(yield* Gql.execute(compiled, { operation })).toEqual(refused)
      expect(calls).toEqual([])
    })
  })
})
