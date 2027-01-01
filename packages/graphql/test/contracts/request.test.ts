import { describe, expect, it } from "@effect/vitest"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Ref, Schema } from "effect"
import * as Gql from "../../src/index.ts"
import { settings } from "../../src/internal/definition.ts"
import { ada, grace, User, usersLayer, usersSchema, UserType } from "../fixtures/users.ts"

const text = (result: Gql.ExecutionResult): string => JSON.stringify(result)
const { Boolean, Float, ID, Int, list, nonNull, String, withDefault } = Gql

/** A field that returns the arguments it received, as JSON text. */
const echo = (args: Gql.Arguments) =>
  Gql.field({ args, output: nonNull(String), resolve: (_, received) => Effect.succeed(JSON.stringify(received)) })
const echoing = Gql.schema({
  query: {
    echo: echo({
      id: ID,
      int: Int,
      float: Float,
      text: String,
      on: Boolean,
      ids: list(nonNull(ID)),
      matrix: list(list(Int)),
      first: withDefault(nonNull(Int), 10),
      constructor: String
    })
  }
})
/** What the field `echo` received, or the errors as `line:column message`. */
const received = (document: string, variables?: Gql.Variables) =>
  Effect.gen(function*() {
    const { data, errors } = yield* Gql.execute(yield* Gql.compile(echoing), { document, variables })
    if (errors === undefined) return JSON.parse(`${data?.["echo"]}`) as unknown
    return errors.map(({ locations = [], message }) => [...locations.map(({ column, line }) => `${line}:${column}`), message].join(" "))
  })

describe("a text query", () => {
  // The name of the second user cannot be read.
  const document = `{
  health
  team: users { name }
}`
  const golden = <R>(type: Gql.OutputType<ReadonlyArray<User>, R>) =>
    Gql.compile(usersSchema(type)).pipe(
      Effect.flatMap((schema) => Gql.execute(schema, { document })),
      Effect.map(text),
      Effect.provide(usersLayer([ada, grace], [grace]))
    )
  const errors = `"errors":[{"message":"Name unavailable","path":["team",1,"name"],"locations":[{"line":3,"column":17}]}]`

  it.effect.each<readonly [string, Gql.OutputType<ReadonlyArray<User>, unknown>, string]>([
    ["[User]!", nonNull(list(UserType)), `{"health":"ok","team":[{"name":"Ada"},null]}`],
    ["[User!]", list(nonNull(UserType)), `{"health":"ok","team":null}`],
    ["[User!]!", nonNull(list(nonNull(UserType))), "null"]
  ])("gives the exact response for %s when an item fails", ([, type, data]) =>
    Effect.gen(function*() {
      expect(yield* golden(type as Gql.OutputType<ReadonlyArray<User>>)).toBe(`{${errors},"data":${data}}`)
    }))

  it.effect("merges fields with the same response key, and keeps the order in which keys appear first", () =>
    Effect.gen(function*() {
      const schema = yield* Gql.compile(usersSchema(nonNull(list(UserType))))
      const run = Effect.fn(function*(query: string) {
        return text(yield* Gql.execute(schema, { document: query }))
      }, Effect.provide(usersLayer([ada], [ada])))
      expect(yield* run("{ users { id } b: health users { a: id id } health }"))
        .toBe(`{"data":{"users":[{"id":"1","a":"1"}],"b":"ok","health":"ok"}}`)
      // The error has the place of each of them.
      expect(yield* run("{ users { name } users { name } }")).toBe(
        `{"errors":[{"message":"Name unavailable","path":["users",0,"name"],"locations":[{"line":1,"column":11},{"line":1,"column":26}]}],"data":{"users":[null]}}`
      )
    }))

  it.effect("cannot select what the objects of the application have and the schema does not", () =>
    Effect.gen(function*() {
      expect(ada).toHaveProperty("internalNote")
      const schema = yield* Gql.compile(usersSchema(nonNull(list(UserType))))
      const result = yield* Gql.execute(schema, { document: "{ users { id internalNote } }" }).pipe(Effect.provide(usersLayer([ada])))
      expect(result).toEqual({ errors: [{ message: `The type "User" has no field "internalNote"`, locations: [{ line: 1, column: 14 }] }] })
    }))

  it.effect("gives an empty object for a selection set without selections", () =>
    Effect.gen(function*() {
      const schema = yield* Gql.compile(usersSchema(nonNull(list(UserType))))
      const run = (query: string) => Effect.map(Gql.execute(schema, { document: query }), text).pipe(Effect.provide(usersLayer([ada])))
      expect(yield* run("{ users {} }")).toBe(`{"data":{"users":[{}]}}`)
      expect(yield* run("{}")).toBe(`{"data":{}}`)
    }))
})

describe("literals", () => {
  it.effect.each<readonly [string, unknown]>([
    ["int: -7, float: 0.1, text: \"a\\n\", on: false", { int: -7, float: 0.1, text: "a\n", on: false, first: 10 }],
    // A JavaScript number cannot hold this one.
    ["id: 12345678901234567890", { id: "12345678901234567890", first: 10 }],
    ["id: null, first: 1", { id: null, first: 1 }],
    ["ids: [1, \"b\"]", { ids: ["1", "b"], first: 10 }],
    ["ids: 1", { ids: ["1"], first: 10 }],
    ["matrix: [1, [2, null], null]", { matrix: [[1], [2, null], null], first: 10 }],
    ["matrix: 1", { matrix: [[1]], first: 10 }],
    ["constructor: \"a\"", { constructor: "a", first: 10 }]
  ])("reach the resolver: %s", ([args, expected]) =>
    Effect.gen(function*() {
      expect(yield* received(`{ echo(${args}) }`)).toEqual(expected)
    }))
})

describe("variables", () => {
  it.effect.each<readonly [name: string, document: string, variables: Gql.Variables | undefined, expected: unknown]>([
    ["a value", "query ($a: ID) { echo(id: $a) }", { a: 7 }, { id: "7", first: 10 }],
    ["null", "query ($a: ID) { echo(id: $a) }", { a: null }, { id: null, first: 10 }],
    ["no value", "query ($a: ID) { echo(id: $a) }", {}, { first: 10 }],
    ["no variables at all", "query ($a: ID) { echo(id: $a) }", undefined, { first: 10 }],
    ["undefined, which JSON cannot have", "query ($a: ID) { echo(id: $a) }", { a: undefined }, { first: 10 }],
    ["the default of the variable", "query ($a: ID = 1) { echo(id: $a) }", {}, { id: "1", first: 10 }],
    ["null instead of that default", "query ($a: ID = 1) { echo(id: $a) }", { a: null }, { id: null, first: 10 }],
    ["the default null", "query ($a: ID = null) { echo(id: $a) }", {}, { id: null, first: 10 }],
    ["the default of the argument", "query ($a: Int) { echo(first: $a) }", {}, { first: 10 }],
    ["the default of the variable before that", "query ($a: Int = 5) { echo(first: $a) }", {}, { first: 5 }],
    ["a list", "query ($a: [ID!]) { echo(ids: $a) }", { a: [1, "b"] }, { ids: ["1", "b"], first: 10 }],
    ["one item for a list", "query ($a: [ID!]) { echo(ids: $a) }", { a: 1 }, { ids: ["1"], first: 10 }],
    ["one item for the default of a list", "query ($a: [ID!] = 1) { echo(ids: $a) }", {}, { ids: ["1"], first: 10 }],
    ["an item of a list", "query ($a: Int) { echo(matrix: [[1, $a]]) }", { a: 2 }, { matrix: [[1, 2]], first: 10 }],
    ["null for an item without a value", "query ($a: Int) { echo(matrix: [[1, $a]]) }", {}, { matrix: [[1, null]], first: 10 }],
    ["a name that every object has", "query ($toString: String) { echo(text: $toString) }", {}, { first: 10 }],
    ["variables that the operation does not declare", "query ($a: ID) { echo(id: $a) }", { a: "1", b: {} }, { id: "1", first: 10 }]
  ])("give the resolver %s", ([, document, variables, expected]) =>
    Effect.gen(function*() {
      const result = yield* received(document, variables)
      expect(result).toEqual(expected)
      expect(Object.keys(result as object).toSorted()).toEqual(Object.keys(expected as object).toSorted())
    }))

  it.effect.each<readonly [name: string, document: string, variables: Gql.Variables, errors: ReadonlyArray<string>]>([
    ["a required one is missing", "query ($a: ID!) { echo(id: $a) }", {}, ["1:8 Variable \"$a\" is required"]],
    ["a required one is null", "query ($a: ID!) { echo(id: $a) }", { a: null }, ["1:8 Variable \"$a\" is required"]],
    ["a required one is null instead of its default", "query ($a: ID! = 1) { echo(id: $a) }", { a: null }, ["1:8 Variable \"$a\" is required"]],
    ["the type is wrong", "query ($a: Int) { echo(int: $a) }", { a: "private" }, ["1:8 Variable \"$a\" is not a valid Int"]],
    ["an item is wrong", "query ($a: [ID!]) { echo(ids: $a) }", { a: ["1", null] }, ["1:8 Variable \"$a[1]\" is required"]],
    ["more than one is wrong", "query (\n$a: Int, $b: Float) { echo(int: $a, float: $b) }", { a: 1.5, b: "1" }, [
      "2:1 Variable \"$a\" is not a valid Int",
      "2:10 Variable \"$b\" is not a valid Float"
    ]]
  ])("are refused when %s, without their value in the message", ([, document, variables, errors]) =>
    Effect.gen(function*() {
      expect(yield* received(document, variables)).toEqual(errors)
    }))

  it.effect("that are null fail a field that forbids it, at the place of the argument", () =>
    Effect.gen(function*() {
      // The default makes the document valid, and an explicit null is not replaced by it.
      expect(yield* received("query ($a: Int) { echo(id: 1, first: $a) }", { a: null })).toEqual(["1:38 Argument \"first\" is required"])
      expect(yield* received("query ($a: ID = 1) { echo(ids: [2, $a]) }", { a: null })).toEqual(["1:36 Argument \"ids[1]\" is required"])
    }))

  it.effect("that are null fail only the field that forbids it, and the other fields complete", () =>
    Effect.gen(function*() {
      const field = Gql.field({
        args: { first: withDefault(nonNull(Int), 10) },
        output: Int,
        resolve: (_, { first }) => Effect.succeed(first)
      })
      const schema = yield* Gql.compile(Gql.schema({ query: { count: field } }))
      const document = "query ($a: Int) { bad: count(first: $a) good: count }"
      expect(text(yield* Gql.execute(schema, { document, variables: { a: null } }))).toBe(
        `{"errors":[{"message":"Argument \\"first\\" is required","path":["bad"],"locations":[{"line":1,"column":37}]}],"data":{"bad":null,"good":10}}`
      )
    }))

  it.effect("belong to one request, also when a resolver changes a literal or a default", () =>
    Effect.gen(function*() {
      const addTo = (numbersType: Gql.ArgumentType<ReadonlyArray<number>>) => Gql.field({
        args: { to: numbersType },
        output: nonNull(String),
        resolve: (_, { to }) => {
          const changed = to as Array<number>
          changed.push(0)
          return Effect.succeed(JSON.stringify(changed))
        }
      })
      const numbers = nonNull(list(nonNull(Int)))
      const schema = yield* Gql.compile(Gql.schema({ query: { add: addTo(numbers), addToDefault: addTo(Gql.withDefault(numbers, [2])) } }))
      const operation = yield* Gql.prepare(schema, { document: "query ($a: Int! = 1) { a: add(to: [$a]) b: addToDefault }" })
      const withoutVariables = yield* Gql.prepare(schema, { document: "{ add(to: [1]) }" })
      for (let round = 0; round < 2; round++) {
        expect(text(yield* Gql.execute(schema, { operation }))).toBe(`{"data":{"a":"[1,0]","b":"[2,0]"}}`)
        expect(text(yield* Gql.execute(schema, { operation: withoutVariables }))).toBe(`{"data":{"add":"[1,0]"}}`)
      }
    }))
})

/** A schema whose only resolver counts how often it runs. */
const counted = Effect.gen(function*() {
  const reads = yield* Ref.make(0)
  const user = Gql.field({
    args: { id: nonNull(ID) },
    output: UserType,
    resolve: () => Effect.as(Ref.update(reads, (count) => count + 1), ada)
  })
  return { reads, schema: yield* Gql.compile(Gql.schema({ query: { user } })) }
})

describe("a request that cannot run", () => {
  it.effect.each<readonly [name: string, request: Gql.Request, message: string]>([
    ["a syntax error", { document: "{ user(id: 1) { id }" }, "Expected"],
    ["a validation error after a valid field", { document: "{ user(id: 1) { id } missing }" }, "has no field"],
    ["a validation error in another operation", { document: "query A { user(id: 1) { id } } query B { missing }", operationName: "A" }, "has no field"],
    ["an operation that the schema has no type for, after one that is valid", { document: "{ user(id: 1) { id } __schema { types { name } } } mutation M { a }", operationName: "M" }, "The schema has no mutation type"],
    ["a mutation", { document: "mutation { user(id: 1) { id } }" }, "The schema has no mutation type"],
    ["an unknown operation", { document: "query A { user(id: 1) { id } }", operationName: "B" }, "no operation with the name \"B\""],
    ["a long unknown operation", { document: "query A { user(id: 1) { id } }", operationName: "B".repeat(1_000) }, `no operation with the name "${"B".repeat(100)}…"`],
    ["a name for an operation without one", { document: "{ user(id: 1) { id } }", operationName: "" }, "no operation with the name \"\""],
    ["an ambiguous operation", { document: "query A { user(id: 1) { id } } query B { user(id: 1) { id } }" }, "more than one operation"],
    ["a variable that is missing", { document: "query ($id: ID!) { user(id: $id) { id } }" }, "is required"],
    ["a variable that does not fit", { document: "query ($id: ID!) { user(id: $id) { id } }", variables: { id: 4.5 } }, "not a valid ID"],
    ["too many bytes", { document: `{ user(id: "${"a".repeat(131_072)}") { id } }` }, "131072 bytes"],
    ["too many tokens", { document: `{ ${"user(id: 1) { id } ".repeat(2000)} }` }, "10000 tokens"],
    ["too many levels", { document: `{ user(id: 1) { id ${"{a".repeat(100)}` }, "64 levels"]
  ])("gives errors without data, and reads nothing: %s", ([, request, message]) =>
    Effect.gen(function*() {
      const { reads, schema } = yield* counted
      const result = yield* Gql.execute(schema, request)
      expect(Object.keys(result)).toEqual(["errors"])
      expect(result.errors?.map((error) => error.message)).toEqual([expect.stringContaining(message)])
      expect(yield* Ref.get(reads)).toBe(0)
    }).pipe(Effect.provide(usersLayer([]))))

  it.effect("is told apart from one that runs, which the counter sees", () =>
    Effect.gen(function*() {
      const { reads, schema } = yield* counted
      const document = "query A { user(id: 1) { id } } query B { a: user(id: 1) { id } b: user(id: 2) { id } }"
      expect(text(yield* Gql.execute(schema, { document, operationName: "B" }))).toBe(`{"data":{"a":{"id":"1"},"b":{"id":"1"}}}`)
      expect(yield* Ref.get(reads)).toBe(2)
      expect(text(yield* Gql.execute(schema, { document: "query A { user(id: 1) { id } }", operationName: null, variables: null })))
        .toBe(`{"data":{"user":{"id":"1"}}}`)
    }).pipe(Effect.provide(usersLayer([]))))

  it.effect("reports at most the configured number of variables", () =>
    Effect.gen(function*() {
      const schema = yield* Gql.compile(echoing, { limits: { errors: 2 } })
      const { errors } = yield* Gql.execute(schema, {
        document: "query ($a: Int!, $b: Int!, $c: Int!) { echo(matrix: [[$a, $b, $c]]) }"
      })
      expect(errors?.map(({ message }) => message)).toEqual([
        "Variable \"$a\" is required",
        "Variable \"$b\" is required",
        "The request has more than 2 errors"
      ])
      const { errors: exact } = yield* Gql.execute(schema, { document: "query ($a: Int!, $b: Int!) { echo(matrix: [[$a, $b]]) }" })
      expect(exact).toHaveLength(2)
    }))
})

describe("prepare", () => {
  it.effect.each<readonly [document: string, phase: string, message: string]>([
    ["{ echo", "parse", "1:7 Expected a name, found the end of the document"],
    ["{ a\n b }", "validate", "1:3 The type \"Query\" has no field \"a\"\n2:2 The type \"Query\" has no field \"b\""],
    ["mutation { a }", "validate", "1:1 The schema has no mutation type"],
    ["mutation { echo }", "validate", "1:1 The schema has no mutation type"],
    ["query A { echo } query B { echo }", "select", "The document has more than one operation, so the request has to name one"]
  ])("fails for %j with a typed error", ([document, phase, message]) =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(Gql.prepare(yield* Gql.compile(echoing), { document }))
      expect(error).toMatchObject({ _tag: "InvalidRequestError", phase, message })
    }))

  it.effect("returns an operation that runs with other variables each time, and runs nothing itself", () =>
    Effect.gen(function*() {
      const { reads, schema } = yield* counted
      const operation = yield* Gql.prepare(schema, { document: "query A($id: ID!) { user(id: $id) { id } } query B { user(id: 1) { id } }", operationName: "A" })
      expect(yield* Ref.get(reads)).toBe(0)
      expect(text(yield* Gql.execute(schema, { operation, variables: { id: 1 } }))).toBe(`{"data":{"user":{"id":"1"}}}`)
      expect(text(yield* Gql.execute(schema, { operation }))).toBe(`{"errors":[{"message":"Variable \\"$id\\" is required","locations":[{"line":1,"column":9}]}]}`)
      expect(yield* Ref.get(reads)).toBe(1)
    }).pipe(Effect.provide(usersLayer([]))))

  it.effect.each([
    ["conditions", "query ($first: Int!, $ids: Boolean!, $seen: Boolean!) { rows(first: $first) { id @include(if: $ids) seen(by: $first) @include(if: $seen) } }"],
    ["no conditions", "query ($first: Int!) { rows(first: $first) { id seen(by: $first) } }"]
  ] as const)("returns an operation that many requests can run at the same time, each with its own variables and services: %s", ([name, document]) =>
    Effect.gen(function*() {
      class Viewer extends Context.Service<Viewer, string>()("test/Viewer") {}
      const requests = 40
      let arrived = 0
      const all = yield* Deferred.make<void>()
      const Row = Gql.object("Row", Schema.Struct({ id: Schema.String }), {
        id: Gql.property("id", Gql.nonNull(Gql.ID)),
        seen: Gql.field({ args: { by: Gql.nonNull(Gql.Int) }, output: Gql.String, resolve: ({ id }, { by }) => Viewer.use((viewer) => Effect.succeed(`${id} by ${by} for ${viewer}`)) })
      })
      const rows = Gql.field({
        args: { first: Gql.nonNull(Gql.Int) },
        output: Gql.list(Row),
        // None of them goes on before all of them are here.
        resolve: (_, { first }) => Effect.suspend(() => ++arrived === requests ? Deferred.succeed(all, undefined) : Effect.void).pipe(
          Effect.andThen(Deferred.await(all)),
          Effect.as(Array.from({ length: first }, (_request, index) => ({ id: `${first}-${index}` })))
        )
      })
      const compiled = yield* Gql.compile(Gql.schema({ query: { rows } }))
      const operation = yield* Gql.prepare(compiled, { document })
      const inputs = Array.from({ length: requests }, (_, index) => ({ first: 40 + index, ids: name === "no conditions" || index % 2 === 0, seen: name === "no conditions" || index % 3 === 0 }))
      const results = yield* Effect.forEach(inputs, (variables, index) =>
        Gql.execute(compiled, { operation, variables }).pipe(Effect.provideService(Viewer, `viewer ${index}`)), { concurrency: "unbounded" })
      expect(results).toEqual(inputs.map(({ first, ids, seen }, index) => ({
        data: {
          rows: Array.from({ length: first }, (_item, row) => ({
            ...(ids ? { id: `${first}-${row}` } : {}),
            ...(seen ? { seen: `${first}-${row} by ${first} for viewer ${index}` } : {})
          }))
        }
      })))
    }))

  it.effect("belongs to one compiled schema, and using it for another one is a defect", () =>
    Effect.gen(function*() {
      const operation = yield* Gql.prepare(yield* Gql.compile(echoing), { document: "{ echo }" })
      const exit = yield* Effect.exit(Gql.execute(yield* Gql.compile(echoing), { operation }))
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain("prepared for another schema")
    }))
})

/** A field with an argument whose default is a list of this length. */
const withItems = (length: number) =>
  Gql.schema({ query: { a: Gql.field({ args: { x: Gql.withDefault(Gql.list(Int), Array.from({ length }, () => 0)) }, output: Int, resolve: () => Effect.succeed(1) }) } })

describe("options", () => {
  it.effect.each<readonly [string, Gql.CompileOptions, string]>([
    ...[0, -1, 1.5, Number.NaN, Infinity].map((concurrency) =>
      [`concurrency ${concurrency}`, { concurrency }, "options.concurrency: is not a whole number of at least 1"] as const),
    // A program without types can read it from the environment.
    ...["false", 0, 1, null].map((value) =>
      [`introspection ${JSON.stringify(value)}`, { introspection: value as unknown as boolean }, "options.introspection: is not true or false"] as const),
    ["bytes 0", { limits: { bytes: 0 } }, "options.limits.bytes: is not a whole number of at least 1"],
    ["tokens NaN", { limits: { tokens: Number.NaN } }, "options.limits.tokens: is not a whole number of at least 1"],
    ["errors 0", { limits: { errors: 0 } }, "options.limits.errors: is not a whole number of at least 1"],
    ["inputs 0", { limits: { inputs: 0 } }, "options.limits.inputs: is not a whole number of at least 1"],
    ["selections 0", { limits: { selections: 0 } }, "options.limits.selections: is not a whole number of at least 1"],
    ["work 0", { limits: { work: 0 } }, "options.limits.work: is not a whole number of at least 1"],
    ["work NaN", { limits: { work: Number.NaN } }, "options.limits.work: is not a whole number of at least 1"],
    ["listSize 0", { limits: { listSize: 0 } }, "options.limits.listSize: is not a whole number of at least 1"],
    ["depth 0", { limits: { depth: 0 } }, "options.limits.depth: is not a whole number from 1 to 256"],
    ["depth 257", { limits: { depth: 257 } }, "options.limits.depth: is not a whole number from 1 to 256"]
  ])("refuse %s", ([, options, message]) =>
    Effect.gen(function*() {
      expect((yield* Effect.flip(Gql.compile(echoing, options))).message).toBe(message)
    }))

  it.effect("bound how many resolvers run at the same time: 16, unless they say otherwise", () =>
    Effect.gen(function*() {
      const running = yield* Ref.make(0)
      const gate = yield* Deferred.make<void>()
      const wait = Gql.field({
        args: { x: Int },
        output: String,
        resolve: () => Effect.andThen(Ref.update(running, (count) => count + 1), Effect.as(Deferred.await(gate), "a"))
      })
      const aliases = Array.from({ length: 40 }, (_, index) => `a${index}: wait`).join(" ")
      const started = Effect.fn(function*(options?: Gql.CompileOptions) {
        yield* Ref.set(running, 0)
        const schema = yield* Gql.compile(Gql.schema({ query: { wait } }), options)
        const fiber = yield* Effect.forkChild(Gql.execute(schema, { document: `{ ${aliases} }` }))
        yield* Effect.repeat(Effect.yieldNow, { times: 100 })
        const count = yield* Ref.get(running)
        yield* Fiber.interrupt(fiber)
        return count
      })
      expect([yield* started(), yield* started({}), yield* started({ concurrency: 3 }), yield* started({ concurrency: 100 })]).toEqual([16, 16, 3, 40])
    }))

  it.effect("keep their default where they are undefined, as an environment variable may be", () =>
    Effect.gen(function*() {
      const none = { bytes: undefined, tokens: undefined, depth: undefined, inputs: undefined, work: undefined, listSize: undefined, errors: undefined }
      const schema = yield* Gql.compile(echoing, { concurrency: undefined, limits: none })
      const refusal = Effect.fn(function*(document: string) {
        const { errors = [] } = yield* Gql.execute(schema, { document })
        return errors.at(-1)?.message
      })
      expect(yield* refusal(`{ echo } #${" ".repeat(131_072)}`)).toBe("The document has more than 131072 bytes")
      expect(yield* refusal(`{ ${"echo ".repeat(10_000)} }`)).toBe("The document has more than 10000 tokens")
      expect(yield* refusal(nested(65))).toBe("The document is nested more than 64 levels deep")
      expect(yield* refusal(`{ ${"missing ".repeat(101)} }`)).toBe("The document has more than 100 errors")
      expect(yield* Gql.compile(echoing, { limits: undefined })).toBeDefined()

      expect(schema[settings].limits).toMatchObject({ inputs: 1_000_000, work: 100_000, listSize: 10 })
    }))

  it.effect("refuse a default that has more values than a whole request may have", () =>
    Effect.gen(function*() {
      expect(yield* Gql.compile(withItems(9), { limits: { inputs: 10 } })).toBeDefined()
      expect((yield* Effect.flip(Gql.compile(withItems(10), { limits: { inputs: 10 } }))).message)
        .toBe("Query.a(x:): has a default with 11 values, which is more than limits.inputs allows for a whole request")
    }))

  it.effect("change the limits of a document", () =>
    Effect.gen(function*() {
      const run = Effect.fn(function*(document: string, limits: Gql.CompileOptions["limits"] & {}) {
        const { errors } = yield* Gql.execute(yield* Gql.compile(echoing, { limits }), { document })
        return errors?.map(({ message }) => message) ?? "runs"
      })
      expect(yield* run("{ echo }", { bytes: 8 })).toBe("runs")
      expect(yield* run("{ echo }", { bytes: 7 })).toEqual(["The document has more than 7 bytes"])
      expect(yield* run("{ echo }", { tokens: 3 })).toBe("runs")
      expect(yield* run("{ echo }", { tokens: 2 })).toEqual(["The document has more than 2 tokens"])
      expect(yield* run("{ echo(ids: [1]) }", { depth: 2 })).toBe("runs")
      expect(yield* run("{ echo(ids: [1]) }", { depth: 1 })).toEqual(["The document is nested more than 1 levels deep"])
    }))
})

/** A document that contains selection sets this deep. */
const nested = (levels: number, innermost = "") => `{ node ${"{ next ".repeat(levels - 2)}{ ${innermost} }${" }".repeat(levels - 1)}`

describe("depth", () => {
  const isWaiting = Deferred.makeUnsafe<void>()
  /** `type Node { next: [[[[Node!]!]!]!]!  fails: String!  waits: String! }`, whose lists have one item. */
  const Node: Gql.ObjectType<{}> = Gql.object("Node", Schema.Struct({}), () => ({
    next: Gql.field({
      output: nonNull(list(nonNull(list(nonNull(list(nonNull(list(nonNull(Node))))))))),
      resolve: () => Effect.succeed([[[[{}]]]])
    }),
    fails: Gql.field({ output: nonNull(String), resolve: () => Effect.fail("no"), errors: (message) => ({ message }) }),
    waits: Gql.field({ output: nonNull(String), resolve: () => Effect.andThen(Deferred.succeed(isWaiting, undefined), Effect.never) })
  }))
  const deep = Gql.schema({ query: { node: Gql.field({ output: Node, resolve: () => Effect.succeed({}) }) } })

  it.effect("runs a query at the deepest level that can be configured, and refuses one level more", () =>
    Effect.gen(function*() {
      const schema = yield* Gql.compile(deep, { limits: { depth: 256, work: Number.MAX_SAFE_INTEGER } })
      const { data, errors } = yield* Gql.execute(schema, { document: nested(256) })
      expect(errors).toBeUndefined()
      expect(JSON.stringify(data)).toBe(`{"node":${`{"next":[[[[`.repeat(254)}{}${"]]]]}".repeat(254)}}`)

      const refused = yield* Gql.execute(schema, { document: nested(257) })
      expect(refused).toEqual({ errors: [{ message: "The document is nested more than 256 levels deep", locations: [expect.anything()] }] })
      expect(yield* Gql.execute(schema, { document: nested(10_000) })).toEqual(refused)
    }))

  it.effect("does not matter to a failure or an interruption at the deepest level", () =>
    Effect.gen(function*() {
      const schema = yield* Gql.compile(deep, { limits: { depth: 256, work: Number.MAX_SAFE_INTEGER } })
      const { data, errors } = yield* Gql.execute(schema, { document: nested(256, "fails") })
      expect(data).toEqual({ node: null })
      expect(errors?.map(({ message, path }) => [message, path?.length])).toEqual([["no", 1 + 254 * 5 + 1]])

      const fiber = yield* Effect.forkChild(Gql.execute(schema, { document: nested(256, "waits") }))
      yield* Deferred.await(isWaiting)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    }))
})

it.effect("interrupting a request releases the resources of its resolvers, and stays an interruption", () =>
  Effect.gen(function*() {
    const started = yield* Deferred.make<void>()
    const released = yield* Ref.make(0)
    const slow = Gql.field({
      output: String,
      resolve: () =>
        Effect.scoped(
          Effect.acquireRelease(Effect.void, () => Ref.update(released, (count) => count + 1)).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Effect.never)
          )
        )
    })
    const schema = yield* Gql.compile(Gql.schema({ query: { slow } }))
    const fiber = yield* Effect.forkChild(Gql.execute(schema, { document: "{ slow }" }))
    yield* Deferred.await(started)
    yield* Fiber.interrupt(fiber)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    expect(yield* Ref.get(released)).toBe(1)
  }))
