import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Logger, Schema, Scheduler } from "effect"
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
      const operation = yield* Gql.prepare(schema, { document: "query ($list: Boolean!) { item { id } items @include(if: $list) { id } }" })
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

  it.effect("counts what the document has for a type once for two lists, whenever the scheduler changes fibers", () =>
    Effect.gen(function*() {
      const Row = Gql.object("Row", Schema.Struct({ id: Schema.String }), { id: Gql.property("id", Gql.ID) })
      const User = Gql.object("User", Schema.Struct({}), { rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed([{ id: "1" }]) }) })
      const schema = Gql.schema({ query: { users: Gql.field({ output: Gql.list(User), resolve: () => Effect.succeed([{}, {}]) }) } })
      const document = `{ users { rows { ${"id ".repeat(10)} } } }`
      // The field and its 2 items, a field and an item for each of these, and for the rows 10 selections at first and then 1 field.
      const work = 18
      const [enough, tooLow] = [yield* Gql.compile(schema, { limits: { work, listSize: 1 } }), yield* Gql.compile(schema, { limits: { work: work - 1, listSize: 1 } })]
      // A fiber gives way after this many steps, so it stops at another place in each round, and in the last one nowhere.
      for (const steps of [...Array.from({ length: 58 }, (_, index) => index + 3), 2_048]) {
        const execute = (compiled: typeof enough) => Effect.provideService(Gql.execute(compiled, { document }), Scheduler.MaxOpsBeforeYield, steps)
        expect(yield* execute(enough), `with ${steps} steps`).toEqual({ data: { users: [{ rows: [{ id: "1" }] }, { rows: [{ id: "1" }] }] } })
        expect(yield* execute(tooLow), `with ${steps} steps`).toEqual({ errors: [stopped(work - 1)], data: null })
      }
    }))

  it.effect("counts what the document has for a type also when the first object has a value that is wrong", () =>
    Effect.gen(function*() {
      const Row = Gql.object("Row", Schema.Struct({ id: Schema.Int }), { id: Gql.property("id", Gql.Int) })
      const schema = Gql.schema({ query: { rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed([{ id: 1.5 }]) }) } })
      const document = `{ rows { ${"__typename ".repeat(10)} id } }`
      const execute = Effect.fnUntraced(function*(work: number) {
        return yield* Gql.execute(yield* Gql.compile(schema, { limits: { work, listSize: 1 } }), { document })
      })
      // The field and its item, 11 selections, and an error with a path of 3 and a place.
      expect((yield* execute(18)).data).toEqual({ rows: [{ __typename: "Row", id: null }] })
      expect((yield* execute(17)).data).toBeNull()
    }).pipe(Effect.provide(Logger.layer([]))))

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
      const operation = yield* Gql.prepare(schema, { document: "{ items { id } }" })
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

/** Rows with two properties, a resolver and one with arguments. The first `absent` rows are null. */
const declareRows = (length: number, absent: number) => {
  const started: Array<string> = []
  const Row = Gql.object("Row", Schema.Struct({ id: Schema.String, title: Schema.String, code: Schema.String }), {
    id: Gql.property("id", Gql.nonNull(Gql.ID)),
    title: Gql.property("title", Gql.String),
    code: Gql.property("code", Gql.ID),
    slow: Gql.field({ output: Gql.Int, resolve: () => Effect.sync(() => started.push("slow")) }),
    sum: Gql.field({ args: { of: Gql.list(Gql.Int) }, output: Gql.Int, resolve: () => Effect.succeed(1) })
  })
  const values = <A>(make: (index: number) => A) => Array.from({ length }, (_, index) => index < absent ? null : make(index))
  const fields = {
    rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed(values((index) => ({ id: `${index}`, title: "t".repeat(100), code: "c".repeat(100) }))) }),
    texts: Gql.field({ output: Gql.list(Gql.String), resolve: () => Effect.succeed(values(() => "t".repeat(199))) }),
    ids: Gql.field({ output: Gql.list(Gql.ID), resolve: () => Effect.succeed(values((index) => `${index}`)) }),
    codes: Gql.field({ output: Gql.list(Gql.ID), resolve: () => Effect.succeed(values(() => "c".repeat(199))) }),
    ten: Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed(Array.from({ length: 10 }, () => 1)) }),
    after: Gql.field({ args: { of: Gql.list(Gql.Int) }, output: Gql.Int, resolve: () => Effect.sync(() => started.push("after")) })
  }
  return { schema: Gql.schema({ query: fields, mutation: fields }), started }
}

describe("the limits for the objects of a list", () => {
  const lengths = [1, 2, 49, 50, 51, 101, 1_201]
  const shapes: ReadonlyArray<readonly [list: string, each: number]> = [
    ["rows { id }", 1],
    ["rows { id a: id b: id c: id d: id }", 5],
    // The text and the code have 100 characters, and those below 199.
    ["rows { id title }", 3],
    ["rows { code }", 2],
    ["rows { id slow }", 2],
    [`rows { ${key(100)}: id __typename }`, 3],
    ["texts", 1],
    ["codes", 1],
    ["ids", 0]
  ]

  it.effect.each(shapes)("count each item that is there, and only the place of one that is null: %s", ([list, each]) =>
    Effect.gen(function*() {
      // The estimate takes one item for each list, so the ten others let the shortest list run too, instead of a refusal before that.
      const document = `{ ${list} ten }`
      const ran: Array<number> = []
      for (const length of lengths) for (const absent of new Set([0, 1, length])) {
        // The field itself, a place for each item, what an item has, and the other field with its ten items.
        const work = 1 + length + (length - absent) * each + 11
        const { schema } = declareRows(length, absent)
        const [enough, tooLow] = [yield* Gql.compile(schema, { limits: { work, listSize: 1 } }), yield* Gql.compile(schema, { limits: { work: work - 1, listSize: 1 } })]
        const { data, errors } = yield* Gql.execute(enough, { document })
        expect(errors, `${length} items, ${absent} of them null`).toBeUndefined()
        expect(Object.values(data ?? {})[0]).toHaveLength(length)
        expect(yield* Gql.execute(tooLow, { document }), `${length} items, ${absent} of them null`).toEqual({ errors: [stopped(work - 1)], data: null })
        ran.push(length)
      }
      expect([...new Set(ran)]).toEqual(lengths)
    }))

  it.effect.each([1, 16])("start no resolver after the request was stopped, and no next root field of a mutation, with %i at a time", (concurrency) =>
    Effect.gen(function*() {
      for (const document of ["{ rows { slow } }", "{ rows { id slow } }", "mutation { rows { id } after }", "mutation { ids after }"]) {
        const { schema, started } = declareRows(120, 0)
        const result = yield* Gql.execute(yield* Gql.compile(schema, { concurrency, limits: { work: 100, listSize: 1 } }), { document })
        expect(result).toEqual({ errors: [{ message: expect.stringContaining(stopped(100).message) }], data: null })
        // Each of them has to be counted before it starts.
        const before = [...started]
        expect(before.length).toBeLessThanOrEqual(100)
        expect(before).not.toContain("after")
        yield* Effect.repeat(Effect.yieldNow, { times: 20 })
        expect(started).toEqual(before)
      }
    }))

  it.effect("count the values of an argument for each object that is there, and none for a null", () =>
    Effect.gen(function*() {
      // The list and its three items, for each row and then for the field after them.
      const values = 4
      const document = "mutation { rows { id sum(of: [1, 2, 3]) } after(of: [1, 2, 3]) }"
      for (const [length, absent] of [[1, 0], [1, 1], [2, 1], [51, 0], [51, 1], [51, 51]] as const) {
        const inputs = values * (length - absent + 1)
        const { schema } = declareRows(length, absent)
        const [enough, tooFew] = [yield* Gql.compile(schema, { limits: { inputs } }), yield* Gql.compile(schema, { limits: { inputs: inputs - 1 } })]
        expect((yield* Gql.execute(enough, { document })).errors).toBeUndefined()
        const { data, errors } = yield* Gql.execute(tooFew, { document })
        expect(data?.["after"]).toBeNull()
        expect(errors?.map(({ path }) => path)).toEqual([["after"]])
      }
    }))
})
