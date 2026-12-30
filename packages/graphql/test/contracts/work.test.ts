import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Schema } from "effect"
import * as Gql from "../../src/index.ts"

const Json = Gql.scalar("Json", { codec: Schema.Json })
const Item = Gql.object("Item", Schema.Struct({}), {
  id: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }),
  tags: Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed([1, 2]) }),
  broken: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1.5) })
})

/** `items` has this many items, and `calls` counts the resolvers of the root that ran. */
const declare = (length: number) => {
  let calls = 0
  const root = <A>(value: A) => Effect.sync(() => {
    calls++
    return value
  })
  const query = {
    items: Gql.field({ output: Gql.nonNull(Gql.list(Gql.nonNull(Item))), resolve: () => root(Array.from({ length }, () => ({}))) }),
    grid: Gql.field({ output: Gql.list(Gql.list(Gql.Int)), resolve: () => root([[1, 2, 3], [4]]) }),
    item: Gql.field({ output: Item, resolve: () => root({}) }),
    text: Gql.field({ args: { length: Gql.nonNull(Gql.Int) }, output: Gql.String, resolve: (_, args) => root("x".repeat(args.length)) }),
    json: Gql.field({ output: Json, resolve: () => root({ a: [1, 2], b: "y".repeat(250) }) })
  }
  return { api: Gql.schema({ query }), calls: () => calls }
}

const run = Effect.fnUntraced(function*(document: string, limits: Gql.CompileOptions["limits"], length = 0, variables: Gql.Variables = {}) {
  const { api, calls } = declare(length)
  const schema = yield* Gql.compile(api, { limits })
  const result = yield* Gql.execute(schema, { document, variables })
  return { result, calls: calls() }
})

const refused = (work: number, listSize = 10) => ({
  result: { errors: [{ message: `The operation can need more work than the limit of ${work}, if each list has ${listSize} items`, locations: [{ line: 1, column: 1 }] }] },
  calls: 0
})
const stopped = (work: number) => ({ message: `The operation was stopped, because it needs more work than the limit of ${work}` })

const key = (length: number) => "k".repeat(length)

describe("the work that is known before a request runs", () => {
  it.effect.each<readonly [name: string, document: string, work: number, listSize?: number]>([
    ["a field", "{ item { id } }", 2],
    ["a list of objects", "{ items { id } }", 21],
    ["another size of a list", "{ items { id } }", 7, 3],
    ["lists inside lists", "{ items { tags } }", 121],
    ["a list of lists", "{ grid }", 13, 3],
    ["a field that is written twice", "{ item { id } item { id } }", 4],
    ["__typename", "{ items { __typename } }", 21],
    ["the schema", "{ __schema { types { name } } }", 22],
    ["a fragment in two places", "{ a: items { ...F } b: items { ...F } } fragment F on Item { id tags }", 282],
    ["fragments inside fragments", "{ items { ...A ... on Item { id } } } fragment A on Item { ...B ...B } fragment B on Item { id }", 81],
    ["a selection that is left out, without those below it", "{ items { id } items @skip(if: true) { id tags } }", 22],
    ["a key of 99 characters", `{ item { ${key(99)}: id } }`, 2],
    ["a key of 100 characters", `{ item { ${key(100)}: id } }`, 3]
  ])("counts %s", ([, document, work, listSize = 10]) =>
    Effect.gen(function*() {
      // It then runs, and the lists can still be longer than that.
      expect((yield* run(document, { work, listSize })).result.data).toBeDefined()
      expect(yield* run(document, { work: work - 1, listSize })).toEqual(refused(work - 1, listSize))
    }))

  it.effect("depends on the variables of the request, also for an operation that is prepared once", () =>
    Effect.gen(function*() {
      const { api } = declare(0)
      const schema = yield* Gql.compile(api, { limits: { work: 5 } })
      const operation = yield* Gql.prepare(schema, "query ($list: Boolean!) { item { id } items @include(if: $list) { id } }")
      const withList = (list: boolean) => Gql.execute(schema, { operation, variables: { list } })
      expect((yield* withList(true)).data).toBeUndefined()
      expect(yield* withList(false)).toEqual({ data: { item: { id: 1 } } })
      expect((yield* withList(true)).data).toBeUndefined()
    }))

  it.effect("stays a number for lists of any size at any depth", () =>
    Effect.gen(function*() {
      const Node: Gql.ObjectType<object, never> = Gql.object("Node", Schema.Struct({}), () => ({ next }))
      const next: Gql.Field<unknown, never> = Gql.field({ output: Gql.list(Gql.list(Node)), resolve: () => Effect.succeed([]) })
      const limits = { depth: 256, listSize: Number.MAX_SAFE_INTEGER }
      const document = `query ($no: Boolean!) { ${"next { ".repeat(250)} next @include(if: $no) { __typename } ${"} ".repeat(250)} }`
      const some = yield* Gql.compile(Gql.schema({ query: { next } }), { limits })
      expect((yield* Gql.execute(some, { document, variables: { no: false } })).data).toBeUndefined()
      const all = yield* Gql.compile(Gql.schema({ query: { next } }), { limits: { ...limits, work: Number.MAX_SAFE_INTEGER } })
      expect(yield* Gql.execute(all, { document, variables: { no: false } })).toEqual({ data: { next: [] } })
    }))
})

/** `nodes` has one item of each of 10 types, as many as the estimate expects. */
const declareNodes = () => {
  const Node = Gql.interface("Node", { id: Gql.signature({ output: Gql.Int }) })
  const types = Array.from({ length: 10 }, (_, index) => Gql.object(`T${index}`, Schema.Struct({ id: Schema.Int }), { id: Gql.property("id", Gql.Int) }, { implements: [Node] }))
  return Gql.schema({ query: { nodes: Gql.field({ output: Gql.list(Node), resolve: () => Effect.succeed(types.map((type, id) => Gql.as(type, { id }))) }) }, types })
}

describe("the work that a request really needs", () => {
  it.effect.each<readonly [name: string, document: string, length: number, work: number]>([
    ["the items of a list and their fields", "{ items { id __typename } }", 12, 37],
    ["lists below a list", "{ items { tags } }", 5, 21],
    ["a list of lists", "{ grid }", 0, 7],
    ["fields that merge once, and each of them where the document is read", "{ items { id } items { id } }", 30, 62],
    ["what the document has for a type once, also for a list whose objects wait for a turn", `{ items { ${"id ".repeat(2000)} } }`, 100, 2200],
    ["a text of 199 characters", "{ text(length: 199) }", 0, 2],
    ["a text of 200 characters", "{ text(length: 200) }", 0, 3],
    ["a key of 100 characters for each object", `{ items { ${key(100)}: id } }`, 20, 61],
    ["the values in a scalar of your own", "{ json }", 0, 5]
  ])("counts %s", ([, document, length, work]) =>
    Effect.gen(function*() {
      const limits = { listSize: 1 }
      expect((yield* run(document, { ...limits, work }, length)).result.errors).toBeUndefined()
      expect((yield* run(document, { ...limits, work: work - 1 }, length)).result).toEqual({ errors: [stopped(work - 1)], data: null })
    }))

  it.effect("counts an error with its path and each place of its field", () =>
    Effect.gen(function*() {
      const document = "{ items { broken broken broken } }"
      // A field, and for each of 2 items: itself, 3 selections at first and then 1 field, and an error with a path of 3 and 3 places.
      const { errors, data } = (yield* run(document, { listSize: 1, work: 21 }, 2)).result
      expect(data).toEqual({ items: [{ broken: null }, { broken: null }] })
      expect(errors).toHaveLength(2)
      const { result } = yield* run(document, { listSize: 1, work: 20 }, 2)
      expect(result.data).toBeNull()
      expect(result.errors).toHaveLength(2)
      expect(result.errors?.at(-1)).toEqual(stopped(20))
    }))

  it.effect.each<readonly [name: string, document: string, work: number]>([
    ["what each type reads", `{ nodes { ... on Node { ${"id ".repeat(100)} } } }`, 1021],
    ["nothing below a fragment that is left out", `{ nodes { id ... on T0 @include(if: false) { ${"id ".repeat(100)} } } }`, 31],
    ["nothing below a fragment for another type, except for its own", `{ nodes { ... on T0 { id } ...F } } fragment F on T1 { id }`, 51]
  ])("is not more than the estimate for lists of that size: %s", ([, document, work]) =>
    Effect.gen(function*() {
      const [enough, tooLow] = [yield* Gql.compile(declareNodes(), { limits: { work } }), yield* Gql.compile(declareNodes(), { limits: { work: work - 1 } })]
      const { data, errors } = yield* Gql.execute(enough, { document })
      expect(errors).toBeUndefined()
      expect(data).toBeDefined()
      expect((yield* Gql.execute(tooLow, { document })).data).toBeUndefined()
    }))

  it.effect("starts from zero for each request", () =>
    Effect.gen(function*() {
      const schema = yield* Gql.compile(declare(12).api, { limits: { listSize: 1, work: 25 } })
      const operation = yield* Gql.prepare(schema, "{ items { id } }")
      const all = yield* Effect.forEach(Array.from({ length: 5 }), () => Gql.execute(schema, { operation }), { concurrency: "unbounded" })
      expect(all.map(({ errors }) => errors)).toEqual([undefined, undefined, undefined, undefined, undefined])
    }))

  it.effect("interrupts the resolvers that still run, at every level, and waits for their finalizers", () =>
    Effect.gen(function*() {
      const events: Array<string> = []
      const [first, second] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const waits = (name: string, started: Deferred.Deferred<void>) => Gql.field({
        output: Gql.Int,
        resolve: () => Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Effect.andThen(Effect.yieldNow, Effect.sync(() => events.push(name))))
        )
      })
      const Inner = Gql.object("Inner", Schema.Struct({}), {
        waits: waits("beside", first),
        numbers: Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.as(Effect.andThen(Deferred.await(first), Deferred.await(second)), Array.from({ length: 100 }, () => 1)) })
      })
      const query = { inner: Gql.field({ output: Inner, resolve: () => Effect.succeed({}) }), waits: waits("above", second) }
      const schema = yield* Gql.compile(Gql.schema({ query }), { limits: { listSize: 1, work: 50 } })
      expect(yield* Gql.execute(schema, { document: "{ inner { waits numbers } waits }" })).toEqual({ errors: [stopped(50)], data: null })
      expect(events.toSorted()).toEqual(["above", "beside"])
    }))

  it.effect("keeps the writes that a mutation did before, says so, and starts no other one", () =>
    Effect.gen(function*() {
      const written: Array<string> = []
      const write = (name: string, length: number) =>
        Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.sync(() => {
          written.push(name)
          return Array.from({ length }, () => 1)
        }) })
      const mutation = { first: write("first", 1), second: write("second", 100), third: write("third", 1) }
      const schema = yield* Gql.compile(Gql.schema({ query: { ok: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) }, mutation }), { limits: { listSize: 1, work: 50 } })
      expect(yield* Gql.execute(schema, { document: "mutation { first second third }" })).toEqual({
        errors: [{ message: "The operation was stopped, because it needs more work than the limit of 50. What it wrote before that is not undone" }],
        data: null
      })
      expect(written).toEqual(["first", "second"])
    }))

  it.effect("ends a request with a very long list before it starts many resolvers", () =>
    Effect.gen(function*() {
      let started = 0
      const Slow = Gql.object("Slow", Schema.Struct({}), { value: Gql.field({ output: Gql.Int, resolve: () => Effect.as(Effect.andThen(Effect.sync(() => started++), Effect.yieldNow), 1) }) })
      const slow = Gql.field({ output: Gql.list(Slow), resolve: () => Effect.succeed(Array.from({ length: 90_000 }, () => ({}))) })
      const schema = yield* Gql.compile(Gql.schema({ query: { slow } }))
      expect(yield* Gql.execute(schema, { document: "{ slow { value } }" })).toEqual({ errors: [stopped(100_000)], data: null })
      expect(started).toBeLessThanOrEqual(10_000)
    }))
})
