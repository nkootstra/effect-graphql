import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Logger, Result, Schema, SchemaGetter, Stream } from "effect"
import * as Gql from "../../src/index.ts"
import { definition } from "../../src/internal/definition.ts"
import { executeIncrementally } from "../../src/internal/incremental-execution.ts"
import { parseDocument } from "../../src/internal/language/parser.ts"
import { planOperation } from "../../src/internal/plan.ts"

const everywhere = ["QUERY", "MUTATION", "SUBSCRIPTION", "FIELD", "FRAGMENT_DEFINITION", "FRAGMENT_SPREAD", "INLINE_FRAGMENT"] as const
const Pick = Gql.oneOf("Pick", { a: Gql.Int, b: Gql.Int })
const In = Gql.input("In", { n: Gql.nonNull(Gql.Int), ns: Gql.list(Gql.nonNull(Gql.Int)), pick: Pick })

/** A scalar that writes down what it reads, and that reads a value with this effect. */
const makeScalar = (read: (json: Schema.Json) => Effect.Effect<Schema.Json> = Effect.succeed) => {
  const reads: Array<unknown> = []
  const Json = Gql.scalar("Json", {
    codec: Schema.Json.pipe(Schema.decodeTo(Schema.Json, {
      decode: SchemaGetter.transformEffect((json: Schema.Json) => Effect.suspend(() => {
        reads.push(json)
        return read(json)
      })),
      encode: SchemaGetter.passthrough<Schema.Json>()
    }))
  })
  return { Json, reads }
}

const makeApi = ({ items = 2, options, read }: { readonly items?: number; readonly options?: Gql.CompileOptions; readonly read?: (json: Schema.Json) => Effect.Effect<Schema.Json> } = {}) => {
  const calls: Array<string> = []
  const { Json, reads } = makeScalar(read)
  const Needs = Gql.directive("needs", { args: { n: Gql.withDefault(Gql.nonNull(Gql.Int), 1), in: In, json: Json, free: Gql.Int }, locations: everywhere, repeatable: true })
  const called = (name: string, output: Gql.OutputType<number> = Gql.Int) => Gql.field({ output, resolve: () => Effect.sync(() => calls.push(name)) })
  const Item: Gql.ObjectType<{ readonly id: number }> = Gql.object("Item", Schema.Struct({ id: Schema.Number }), () => ({
    id: Gql.property("id", Gql.nonNull(Gql.Int)),
    maybe: Gql.property("id", Gql.Int),
    run: called("run"),
    item: Gql.field({ output: Item, resolve: ({ id }) => Effect.succeed({ id: id * 10 }) })
  }))
  const Other = Gql.object("Other", Schema.Struct({}), { run: called("other") })
  const Thing = Gql.object("Thing", Schema.Struct({ id: Schema.Number }), { id: Gql.property("id", Gql.Int) })
  const Any = Gql.union("Any", [Thing, Other])
  const root = { a: called("a"), b: called("b"), must: called("must", Gql.nonNull(Gql.Int)) }
  const schema = Gql.compile(Gql.schema({
    query: {
      ...root,
      item: Gql.field({ output: Item, resolve: () => Effect.succeed({ id: 1 }) }),
      nothing: Gql.field({ output: Item, resolve: () => Effect.succeed(null) }),
      items: Gql.field({ output: Gql.list(Item), resolve: () => Effect.succeed(Array.from({ length: items }, (_, id) => ({ id }))) }),
      any: Gql.field({ output: Any, resolve: () => Effect.succeed(Gql.as(Thing, { id: 1 })) })
    },
    mutation: root,
    subscription: {
      ticks: Gql.subscription({
        output: Gql.Int,
        subscribe: () => Effect.sync(() => {
          calls.push("source")
          return Stream.range(1, 2)
        }),
        resolve: (tick) => Effect.succeed(tick)
      })
    },
    directives: [Needs]
  }), options)
  /** `$x` can be null, but has a default. */
  const run = (selections: string, variables: Gql.Variables = { x: null }, type = "query") =>
    Effect.flatMap(schema, (compiled) => Gql.execute(compiled, { document: `${type} ($x: Int = 1) ${selections}`, variables }))
  return { calls, reads, run, schema }
}

/**
 * A request with two objects that have the same directive. In the first one a field that may not be null fails after
 * `fail`, which interrupts what waits beside it. The second one comes after `second`.
 */
const makeFailing = ({ fail, onInterrupted = Effect.void, read, second }: {
  readonly read: (json: Schema.Json) => Effect.Effect<Schema.Json>
  readonly fail: Effect.Effect<unknown>
  readonly second: Effect.Effect<unknown>
  readonly onInterrupted?: Effect.Effect<unknown>
}) => {
  const Needs = Gql.directive("needs", { args: { json: makeScalar(read).Json }, locations: ["FIELD"] })
  const Item = Gql.object("Item", Schema.Struct({ id: Schema.Number }), {
    id: Gql.property("id", Gql.Int),
    fails: Gql.field({ output: Gql.nonNull(Gql.Int), resolve: () => Effect.as(fail, null as unknown as number) }),
    waits: Gql.field({ output: Gql.Int, resolve: () => Effect.onInterrupt(Effect.never, () => onInterrupted) })
  })
  const schema = Gql.schema({
    query: {
      first: Gql.field({ output: Item, resolve: () => Effect.succeed({ id: 1 }) }),
      second: Gql.field({ output: Item, resolve: () => Effect.as(second, { id: 2 }) })
    },
    directives: [Needs]
  })
  const document = "query ($x: Int) { first { ...F waits fails } second { ...F } } fragment F on Item { id @needs(json: { x: $x }) }"
  return { execute: Effect.flatMap(Gql.compile(schema), (compiled) => Gql.execute(compiled, { document, variables: { x: 1 } })) }
}

const isRequired = `Argument "@needs(n:)" is required`
/** What a client sees of the errors, without their places in the document. */
const errorsOf = ({ errors = [] }: Gql.ExecutionResult) => errors.map(({ message, path }) => path === undefined ? message : `${path.join(".")}: ${message}`)

/** Keeps what is logged. */
const logging = (logged: Array<unknown>) => Logger.layer([Logger.make(({ message }) => {
  logged.push(message)
})])

describe("a null from a variable in a directive of the application", () => {
  it.effect("is an error of the field that has the directive, whose resolver does not run", () =>
    Effect.gen(function*() {
      const { calls, run } = makeApi()
      expect(yield* run("{ a @needs(n: $x) b }")).toEqual({
        data: { a: null, b: 1 },
        errors: [{ message: isRequired, path: ["a"], locations: [{ line: 1, column: 35 }] }]
      })
      expect(calls).toEqual(["b"])
    }))

  it.effect("makes the object null when the field may not be null", () =>
    Effect.gen(function*() {
      const { run } = makeApi()
      const result = yield* run("{ item { id @needs(n: $x) run } b }")
      expect(result.data).toEqual({ item: null, b: expect.any(Number) as number })
      expect(errorsOf(result)).toEqual([`item.id: ${isRequired}`])
      const typename = yield* run("{ item { t: __typename @needs(n: $x) } }")
      expect(typename.data).toEqual({ item: null })
      expect(errorsOf(typename)).toEqual([`item.t: ${isRequired}`])
    }))

  it.effect("is found inside an input object and a list", () =>
    Effect.gen(function*() {
      const { run } = makeApi()
      const result = yield* run("{ a @needs(in: { n: $x }) b @needs(in: { n: 1, ns: [1, $x] }) c: a @needs(in: { n: 1, pick: { a: $x } }) }")
      expect(result.data).toEqual({ a: null, b: null, c: null })
      expect(errorsOf(result)).toEqual([`a: Argument "@needs(in:).n" is required`, `b: Argument "@needs(in:).ns[1]" is required`, `c: Argument "@needs(in:).pick.a" is required`])
    }))

  it.effect("is an error for each item of a list, also when its fields only read properties", () =>
    Effect.gen(function*() {
      const { run } = makeApi()
      const result = yield* run("{ items { id maybe @needs(n: $x) } }")
      expect(result.data).toEqual({ items: [{ id: 0, maybe: null }, { id: 1, maybe: null }] })
      expect(errorsOf(result)).toEqual([`items.0.maybe: ${isRequired}`, `items.1.maybe: ${isRequired}`])
    }))

  it.effect.each<readonly [name: string, document: string]>([
    ["a directive that is repeated", "{ a @needs(n: $x) @needs(n: $x) }"],
    ["the second of two that is wrong", "{ a @needs(json: { x: $x }) @needs(n: $x) }"],
    ["fields that merge", "{ a @needs(n: $x) a @needs(n: $x) }"],
    ["only the second of fields that merge", "{ a a @needs(n: $x) }"],
    ["the second of fields that merge, when the first is right", "{ a @needs(json: { x: $x }) a @needs(n: $x) }"]
  ])("is one error for one field: %s", ([, selections]) =>
    Effect.gen(function*() {
      const { calls, run } = makeApi()
      const result = yield* run(selections)
      expect(result.data).toEqual({ a: null })
      expect(errorsOf(result)).toEqual([`a: ${isRequired}`])
      expect(calls).toEqual([])
    }))

  it.effect.each<readonly [name: string, document: string]>([
    ["an inline fragment", "{ item { run ... @needs(n: $x) { id } } b }"],
    ["a fragment spread", "{ item { run ...F @needs(n: $x) } b } fragment F on Item { id }"],
    ["a fragment definition", "{ item { run ...F } b } fragment F on Item @needs(n: $x) { id }"],
    ["a fragment in a fragment", "{ item { run ...F } b } fragment F on Item { ... on Item @needs(n: $x) { id } }"],
    ["a fragment without fields that are left", "{ item { ... @needs(n: $x) { id @skip(if: true) } } b }"],
    ["several places", "{ item { ... @needs(n: $x) { id } ...F @needs(n: $x) } b } fragment F on Item @needs(n: $x) { id }"]
  ])("is one error of the object that a fragment is read for: %s", ([, selections]) =>
    Effect.gen(function*() {
      const { calls, run } = makeApi()
      const result = yield* run(selections)
      expect(result.data).toEqual({ item: null, b: 1 })
      expect(errorsOf(result)).toEqual([`item: ${isRequired}`])
      expect(calls).toEqual(["b"])
    }))

  it.effect.each<readonly [name: string, document: string]>([
    ["the operation", "@needs(n: $x) { a b }"],
    ["a fragment of the root", "{ a ... @needs(n: $x) { b } }"]
  ])("makes all of the data null at %s, and runs no resolver", ([, selections]) =>
    Effect.gen(function*() {
      const { calls, run } = makeApi()
      const result = yield* run(selections)
      expect(result.data).toBeNull()
      expect(errorsOf(result)).toEqual([isRequired])
      expect(calls).toEqual([])
    }))

  it.effect.each<readonly [name: string, selections: string, data: object]>([
    ["a field that is left out", "{ a @needs(n: $x) @skip(if: true) b }", { b: 1 }],
    ["a field that is not included", "{ a @needs(n: $x) @include(if: false) b }", { b: 1 }],
    ["a fragment that is left out", "{ ... @needs(n: $x) @skip(if: true) { a } b }", { b: 1 }],
    ["a field in a fragment that is left out", "{ ...F @skip(if: true) b } fragment F on Query @needs(n: $x) { a @needs(n: $x) }", { b: 1 }],
    ["a field below null", "{ nothing { id @needs(n: $x) ... @needs(n: $x) { maybe } } }", { nothing: null }],
    ["a fragment on another type", "{ any { ... on Thing { id } ... on Other @needs(n: $x) { run @needs(n: $x) } ...F @needs(n: $x) } } fragment F on Other @needs(n: $x) { run }", { any: { id: 1 } }],
    ["an argument that can be null", "{ b @needs(free: $x) }", { b: 1 }],
    ["a field of an input object without a value", "{ b @needs(in: { n: 1, ns: [] }, free: $x) }", { b: 1 }]
  ])("is no error for %s", ([, selections, data]) =>
    Effect.gen(function*() {
      const { run } = makeApi()
      expect(yield* run(selections)).toEqual({ data })
    }))

  it.effect("stops no other root field of a mutation, and its own does not write", () =>
    Effect.gen(function*() {
      const { calls, run } = makeApi()
      const result = yield* run("{ first: b a @needs(n: $x) last: b }", { x: null }, "mutation")
      expect(result.data).toEqual({ first: 1, a: null, last: 2 })
      expect(errorsOf(result)).toEqual([`a: ${isRequired}`])
      expect(calls).toEqual(["b", "b"])
    }))

  it.effect.each<readonly [name: string, document: string]>([
    ["its root field", "subscription ($x: Int = 1) { ticks @needs(n: $x) }"],
    ["its operation", "subscription ($x: Int = 1) @needs(n: $x) { ticks }"],
    ["a fragment around its root field", "subscription ($x: Int = 1) { ... @needs(n: $x) { ticks } }"]
  ])("starts no subscription when it is at %s", ([, document]) =>
    Effect.gen(function*() {
      const { calls, schema } = makeApi()
      const compiled = yield* schema
      const refused = yield* Gql.subscribe(compiled, { document, variables: { x: null } })
      expect(Result.isFailure(refused) && refused.failure).toEqual({ errors: [{ message: isRequired, locations: [{ line: 1, column: document.indexOf("$x", 20) + 1 }] }] })
      expect(calls).toEqual([])
      const started = yield* Gql.subscribe(compiled, { document })
      if (Result.isFailure(started)) return expect.fail(JSON.stringify(started.failure))
      expect(yield* Stream.runCollect(started.success)).toEqual([{ data: { ticks: 1 } }, { data: { ticks: 2 } }])
    }))

  it.effect("is looked for in each request of an operation that is prepared once", () =>
    Effect.gen(function*() {
      const compiled = yield* makeApi().schema
      const operation = yield* Gql.prepare(compiled, { document: "query ($x: Int = 1) @needs(n: $x) { item { id maybe @needs(n: $x) } }" })
      for (let round = 0; round < 2; round++) {
        expect(yield* Gql.execute(compiled, { operation })).toEqual({ data: { item: { id: 1, maybe: 1 } } })
        expect(yield* Gql.execute(compiled, { operation, variables: { x: 3 } })).toEqual({ data: { item: { id: 1, maybe: 1 } } })
        expect((yield* Gql.execute(compiled, { operation, variables: { x: null } })).data).toBeNull()
      }
    }))
})

describe("the fields below a directive of the application with a variable", () => {
  const Needs = Gql.directive("needs", { args: { n: Gql.withDefault(Gql.nonNull(Gql.Int), 1) }, locations: everywhere })

  it.effect("still run one after another in a mutation", () =>
    Effect.gen(function*() {
      const events: Array<string> = []
      const write = (name: string) => Gql.field({ output: Gql.Int, resolve: () => Effect.gen(function*() {
        events.push(`${name} starts`)
        yield* Effect.yieldNow
        events.push(`${name} ends`)
        return 1
      }) })
      const compiled = yield* Gql.compile(Gql.schema({ query: { a: write("a") }, mutation: { a: write("a"), b: write("b") }, directives: [Needs] }))
      expect(yield* Gql.execute(compiled, { document: "mutation ($x: Int = 1) @needs(n: $x) { a b }" })).toEqual({ data: { a: 1, b: 1 } })
      expect(events).toEqual(["a starts", "a ends", "b starts", "b ends"])
    }))

  const runInParts = Effect.fnUntraced(function*(document: string, x: number | null) {
    const compiled = yield* Gql.compile(Gql.schema({
      query: {
        a: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }),
        b: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(2) }),
        fails: Gql.field({ output: Gql.nonNull(Gql.Int), errors: () => ({ message: "It failed" }), resolve: () => Effect.fail("broken") })
      },
      directives: [Needs, Gql.defer]
    }))
    return yield* Stream.runCollect(executeIncrementally(compiled, { document, variables: { x } }))
  })

  it.effect("still come later when they have @defer", () =>
    Effect.gen(function*() {
      expect(yield* runInParts("query ($x: Int = 1) @needs(n: $x) { a ... @defer { b } }", 1)).toEqual([
        { data: { a: 1 }, pending: [{ id: "0", path: [] }], hasNext: true },
        { incremental: [{ id: "0", data: { b: 2 } }], completed: [{ id: "0" }], hasNext: false }
      ])
    }))

  it.effect("leave their error out of a part that fails as a whole for another reason", () =>
    Effect.gen(function*() {
      const results = yield* runInParts("query ($x: Int = 1) { a ... @defer { b @needs(n: $x) fails } }", null)
      expect(results.slice(1)).toEqual([
        { completed: [{ id: "0", errors: [{ message: "It failed", path: ["fails"], locations: [{ line: 1, column: 54 }] }] }], hasNext: false }
      ])
    }))
})

describe("a literal of a custom scalar with a variable inside, in a directive of the application", () => {
  const selections = "{ items { id maybe @needs(json: { x: $x }) } }"

  it.effect("is read with the value of the variable, once for all places in the response", () =>
    Effect.gen(function*() {
      const { reads, run } = makeApi({ items: 1_000 })
      const result = yield* run(selections, { x: 7 })
      expect(result.errors).toBeUndefined()
      expect(reads).toEqual([{ x: 7 }])
    }))

  it.effect("is read once when all places wait for its codec", () =>
    Effect.gen(function*() {
      const { reads, run } = makeApi({ items: 200, read: (json) => Effect.as(Effect.yieldNow, json) })
      expect((yield* run(selections, { x: 7 })).errors).toBeUndefined()
      expect(reads).toEqual([{ x: 7 }])
    }))

  it.effect("is read again for a place that comes after an interrupted one", () =>
    Effect.gen(function*() {
      const isReading = yield* Deferred.make<void>()
      const isInterrupted = yield* Deferred.make<void>()
      let reads = 0
      const { execute } = makeFailing({
        read: (json) => reads++ > 0 ? Effect.succeed(json) : Effect.andThen(Deferred.succeed(isReading, undefined), Effect.never).pipe(Effect.onInterrupt(() => Deferred.succeed(isInterrupted, undefined))),
        fail: Deferred.await(isReading),
        second: Deferred.await(isInterrupted)
      })
      const result = yield* execute
      expect(result.data).toEqual({ first: null, second: { id: 2 } })
      expect(errorsOf(result)).toEqual(["first.fails: The value of this field may not be null"])
      expect(reads).toBe(2)
    }))

  it.effect("goes on for a place that still waits when the one that started it is interrupted", () =>
    Effect.gen(function*() {
      const isReading = yield* Deferred.make<void>()
      const isInterrupted = yield* Deferred.make<void>()
      let reads = 0
      const { execute } = makeFailing({
        read: (json) => Effect.suspend(() => {
          reads++
          return Effect.as(Effect.andThen(Deferred.succeed(isReading, undefined), Deferred.await(isInterrupted)), json)
        }),
        fail: Deferred.await(isReading),
        second: Effect.void,
        onInterrupted: Deferred.succeed(isInterrupted, undefined)
      })
      const result = yield* execute
      expect(result.data).toEqual({ first: null, second: { id: 2 } })
      expect(reads).toBe(1)
    }))

  it.effect("is read for each request by itself, also when another one is interrupted", () =>
    Effect.gen(function*() {
      const isReading = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const { reads, schema } = makeApi({ read: (json) => Effect.andThen(Deferred.succeed(isReading, undefined), Effect.as(Deferred.await(gate), json)) })
      const compiled = yield* schema
      const operation = yield* Gql.prepare(compiled, { document: "query ($x: Int) { a @needs(json: { x: $x }) }" })
      const first = yield* Effect.forkChild(Gql.execute(compiled, { operation, variables: { x: 1 } }))
      yield* Deferred.await(isReading)
      yield* Fiber.interrupt(first)
      yield* Deferred.succeed(gate, undefined)
      expect(yield* Gql.execute(compiled, { operation, variables: { x: 2 } })).toEqual({ data: { a: 1 } })
      expect(reads).toEqual([{ x: 1 }, { x: 2 }])
    }))

  it.effect("keeps what its codec says from the client, and logs a defect once", () =>
    Effect.gen(function*() {
      const logged: Array<unknown> = []
      const { run } = makeApi({ read: () => Effect.die(new Error("password=hunter2")) })
      const result = yield* run(selections, { x: 7 }).pipe(Effect.provide(logging(logged)))
      expect(result.data).toEqual({ items: [{ id: 0, maybe: null }, { id: 1, maybe: null }] })
      expect(errorsOf(result)).toEqual([0, 1].map((index) => `items.${index}.maybe: Argument "@needs(json:)" is not a valid Json`))
      expect(result.errors?.[0]?.locations).toEqual([{ line: 1, column: 40 }])
      expect(logged.flat()).toEqual([expect.stringContaining("The scalar Json failed to read a value")])
    }))

  it.effect("counts once for the limit on input values", () =>
    Effect.gen(function*() {
      // The list, its two numbers, and the value of the variable, which the codec reads again.
      const document = "{ items { id maybe @needs(json: [1, 2, $x]) } }"
      const limited = (inputs: number) => makeApi({ items: 50, options: { limits: { inputs } } }).run(document, { x: 7 })
      expect((yield* limited(5)).errors).toBeUndefined()
      const refused = yield* limited(3)
      expect(errorsOf(refused)[0]).toBe(`items.0.maybe: Argument "@needs(json:)" is over the limit of input values for one request`)
      expect(refused.errors).toHaveLength(50)
    }))
})

describe("the work of checking a directive of the application", () => {
  it.effect("does not count, so that a request that fits its limit with an estimate also runs", () =>
    Effect.gen(function*() {
      const { run } = makeApi({ options: { limits: { work: 2 } } })
      const variables = { x: 3 }
      expect(yield* run("@needs(n: $x) { a b }", variables)).toEqual({ data: { a: 1, b: 2 } })
      expect((yield* run("@needs(n: $x) { a b c: a }", variables)).data).toBeUndefined()
    }))

  it.effect("does not grow with the places that a fragment brings its directives to", () =>
    Effect.gen(function*() {
      const compiled = yield* makeApi().schema
      const places = Array.from({ length: 50 }, (_, index) => `i${index}: item { ...F }`).join(" ")
      const parsed = parseDocument(`query ($x: Int = 1) { ${places} } fragment F on Item { id @needs(n: $x) }`, { bytes: 10_000, tokens: 10_000, depth: 64, errors: 100, selections: 10_000 })
      if (Result.isFailure(parsed)) return expect.fail(parsed.failure.message)
      const [operation] = parsed.success.operations
      const [fragment] = parsed.success.fragments
      const [field] = fragment?.selectionSet.selections ?? []
      const [directive] = field?.directives ?? []
      if (operation === undefined || fragment === undefined || field === undefined || directive === undefined) return expect.fail("There is no directive")
      let reads = 0
      const counted = { ...field, directives: [{ ...directive, get name() {
        reads++
        return directive.name
      } }] }
      const { bind } = planOperation(operation, new Map([["F", { ...fragment, selectionSet: { ...fragment.selectionSet, selections: [counted] } }]]), compiled[definition], () => ({ line: 1, column: 1 }))
      const readOnce = () => bind(new Map(), { left: 0 }).slice(0, 1).map(({ selections }) => selections?.("Item"))
      expect(readOnce()[0]?.[0]?.check).toBeDefined()
      const once = reads
      bind(new Map(), { left: 0 }).forEach(({ selections }) => selections?.("Item"))
      expect(reads).toBe(once)
    }))
})

describe("a directive of the application that no variable can make wrong", () => {
  it.effect.each<readonly [name: string, document: string]>([
    ["without a variable", "query ($x: Int = 1) @needs(n: 1) { items { id @needs(n: 2, json: { a: 1 }) ...F @needs(in: { n: 1 }) } echo: __typename @skip(if: false) b @needs(free: $x) } fragment F on Item @needs { maybe }"],
    ["with a variable inside a literal that fits whatever it is", "query ($x: Int!, $y: Int) { items { id @needs(in: { n: $x, ns: [$x] }, free: $y) ...F @needs(in: { n: 1, pick: { a: $x } }) } } fragment F on Item { maybe }"],
    ["with a variable that cannot be null", "query ($x: Int!) @needs(n: $x) { items { id @needs(n: $x) ...F @needs(n: $x) } } fragment F on Item @needs(n: $x) { maybe }"]
  ])("adds nothing to what runs a request: %s", ([, document]) =>
    Effect.gen(function*() {
      const operation = yield* Gql.prepare(yield* makeApi().schema, { document })
      const selections = operation[definition].bind(new Map(), { left: 0 })
      const items = selections.find(({ field }) => field === "items")
      expect([...selections, ...items?.selections?.("Item") ?? []].flatMap(({ check, guard }) => [check, guard]).every((added) => added === undefined)).toBe(true)
      // The objects of the list are still completed in groups.
      expect(items?.properties?.("Item")?.fields.map(({ responseKey }) => responseKey)).toEqual(["id", "maybe"])
    }))
})
