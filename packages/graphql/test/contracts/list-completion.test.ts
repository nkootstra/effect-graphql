import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Logger, Schema, SchemaGetter } from "effect"
import * as Gql from "../../src/index.ts"

const quiet = Logger.layer([])
const nullError = "The value of this field may not be null"

/** Groups of 50 items start together, so these are the sizes around one group, two groups, and more than one turn. */
const sizes = [0, 1, 2, 49, 50, 51, 99, 100, 101, 1_201]

const run = Effect.fnUntraced(function*<R>(query: Gql.SchemaDefinition<R>, document: string, options?: Gql.CompileOptions, variables: Gql.Variables = {}) {
  const compiled = yield* Gql.compile(query, options)
  const result = yield* Gql.execute(compiled, { document, variables })
  return { result, json: JSON.stringify(result.data) }
})

/** The errors as text, in an order that does not depend on which field finished first. Duplicates stay. */
const failures = ({ errors = [] }: Gql.ExecutionResult) => errors.map(({ message, path }) => `${path?.join(".")}: ${message}`).toSorted()

const Row = Gql.object("Row", Schema.Struct({ id: Schema.String, title: Schema.NullOr(Schema.String) }), {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  title: Gql.property("title", Gql.String),
  label: Gql.field({ args: { end: Gql.String }, output: Gql.String, resolve: ({ id }, { end }) => Effect.succeed(`${id}${end}`) })
})
type Row = { readonly id: string; readonly title: string | null }

const rowsOf = (length: number): Array<Row> => Array.from({ length }, (_, index) => ({ id: `${index}`, title: `Title ${index}` }))
const makeRows = (rows: ReadonlyArray<Row | null>) => Gql.schema({
  mutation: { rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed(rows) }) },
  query: {
    rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed(rows) }),
    required: Gql.field({ output: Gql.list(Gql.nonNull(Row)), resolve: () => Effect.succeed(rows as ReadonlyArray<Row>) }),
    // Untyped code can return null here.
    missing: Gql.field({ output: Gql.nonNull(Gql.String), resolve: () => Effect.succeed(null as unknown as string) }),
    optional: Gql.field({ output: Gql.String, resolve: () => Effect.succeed(1 as unknown as string) })
  }
})

const Role = Gql.enum("Role", { ADMIN: "admin", GUEST: 2 })

/** Replaces what reading a part of the value gives. */
const define = <A extends object>(value: A, key: PropertyKey, get: () => unknown): A => Object.defineProperty(value, key, { enumerable: true, get })
/** What a client learns about an object that throws, at an even place, or that has no text there. */
const messageAt = (index: number) => index % 2 === 0 ? "Internal error" : "The value of this field is not a valid String"
const throws = (): never => {
  throw new Error("password=hunter2")
}

describe("a list", () => {
  it.effect.each(sizes)("has each of its %i objects at its own place", (length) =>
    Effect.gen(function*() {
      const rows = rowsOf(length)
      const [ids, both, mixed] = [
        rows.map(({ id }) => `{"id":"${id}"}`), rows.map(({ id, title }) => `{"title":"${title}","id":"${id}"}`), rows.map(({ id }) => `{"id":"${id}","label":"${id}!"}`)
      ]
      for (const field of ["rows", "required"]) {
        expect((yield* run(makeRows(rows), `{ ${field} { id } }`)).json).toBe(`{"${field}":[${ids.join()}]}`)
        expect((yield* run(makeRows(rows), `{ ${field} { title id } }`)).json).toBe(`{"${field}":[${both.join()}]}`)
        expect((yield* run(makeRows(rows), `{ ${field} { id label(end: "!") } }`)).json).toBe(`{"${field}":[${mixed.join()}]}`)
      }
    }))

  it.effect.each(sizes.filter((length) => length > 0))("has null only for the objects that are not there, first, last and all of %i", (length) =>
    Effect.gen(function*() {
      const cases = [[0], [length - 1], Array.from({ length }, (_, index) => index)]
      for (const absent of cases) {
        const rows = rowsOf(length).map((row, index) => absent.includes(index) ? null : row)
        const { json, result } = yield* run(makeRows(rows), "{ rows { id } }")
        expect(json).toBe(`{"rows":[${rows.map((row) => row === null ? "null" : `{"id":"${row.id}"}`).join()}]}`)
        expect(result.errors).toBeUndefined()
        // The list cannot be right without this object, so it is null itself.
        const required = (yield* run(makeRows(rows), "{ required { id } }")).result
        expect(required.data).toEqual({ required: null })
        const reported = failures(required)
        expect(reported.length).toBeGreaterThan(0)
        expect(new Set(reported).size).toBe(reported.length)
        expect(absent.map((index) => `required.${index}: ${nullError}`)).toEqual(expect.arrayContaining(reported))
      }
    }))

  it.effect.each([2, 49, 50, 51, 101])("of %i items is read once at each place, and each property once for each key", (length) =>
    Effect.gen(function*() {
      const [positions, properties]: [Array<number>, Array<string>] = [[], []]
      const rows = rowsOf(length)
      const list = rows.map((_, index) => index) as Array<unknown>
      rows.forEach((row, index) => {
        define(row, "id", () => {
          properties.push(`id ${index}`)
          return `${index}`
        })
        define(row, "title", () => {
          properties.push(`title ${index}`)
          return null
        })
        define(list, index, () => {
          positions.push(index)
          return row
        })
      })
      const { json } = yield* run(makeRows(list as ReadonlyArray<Row>), "{ rows { id title id ... on Row { title other: id } } }")
      expect(json).toBe(`{"rows":[${rows.map((_, index) => `{"id":"${index}","title":null,"other":"${index}"}`).join()}]}`)
      // Up to 50 items are read in order. The groups of a longer list may take turns.
      expect(length > 50 ? positions.toSorted((a, b) => a - b) : positions).toEqual(Array.from({ length }, (_, index) => index))
      expect(properties.toSorted()).toEqual(Array.from({ length }, (_, index) => [`id ${index}`, `id ${index}`, `title ${index}`]).flat().toSorted())
    }))

  it.effect.each([0, 1, 49, 50, 100])("reads nothing twice when item %i cannot be completed", (at) =>
    Effect.gen(function*() {
      const failing: ReadonlyArray<readonly [name: string, give: () => unknown]> = [["throws", throws], ["is not text", () => ({ private: 1 })], ["is null", () => null]]
      for (const [name, give] of failing) {
        const reads = new Map<string, number>()
        const count = (place: string) => reads.set(place, (reads.get(place) ?? 0) + 1)
        const rows = rowsOf(101)
        rows.forEach((row, index) => define(row, "id", () => {
          count(`id ${index}`)
          return index === at ? give() : `${index}`
        }))
        const list = rowsOf(101).map((_, index) => index) as Array<unknown>
        rows.forEach((row, index) => define(list, index, () => {
          count(`${index}`)
          return row
        }))
        const { json, result } = yield* run(makeRows(list as ReadonlyArray<Row>), "{ rows { id title } }")
        expect(failures(result), name).toHaveLength(1)
        expect(json, name).toBe(`{"rows":[${rows.map((_, index) => index === at ? "null" : `{"id":"${index}","title":"Title ${index}"}`).join()}]}`)
        expect(reads.size, name).toBe(202)
        expect(Math.max(...reads.values()), name).toBe(1)
      }
    }).pipe(Effect.provide(quiet)))

  it.effect("reads nothing twice, and counts the same work, when the last value of an object cannot be completed", () =>
    Effect.gen(function*() {
      const reads: Array<string> = []
      const rows = rowsOf(50).map((row, index) => {
        define(row, "id", () => {
          reads.push(`id ${index}`)
          return `${index}`
        })
        return define(row, "title", () => {
          reads.push(`title ${index}`)
          return index === 1 ? 7 : "T".repeat(80)
        })
      })
      const needs = Effect.fnUntraced(function*(work: number) {
        reads.length = 0
        return yield* run(makeRows(rows), "{ rows { id title } }", { limits: { work } })
      })
      // It stops at the same place as when each object is completed on its own.
      yield* needs(100)
      expect(reads.length).toBe(44)
      let work = 100
      while (!(yield* needs(work)).result.data) work++
      expect(reads).toHaveLength(100)
      expect(new Set(reads).size).toBe(100)
      expect(work).toBe(156)
    }).pipe(Effect.provide(quiet)))

  it.effect("reads nothing more when a request needs more work than it may", () =>
    Effect.gen(function*() {
      let reads = 0
      const rows = rowsOf(50).map((row, index) => {
        for (const key of ["id", "title"]) {
          define(row, key, () => {
            reads++
            return `${index}`
          })
        }
        return row
      })
      const needs = Effect.fnUntraced(function*(work: number) {
        reads = 0
        return yield* run(makeRows(rows), "{ rows { id title } }", { limits: { work } })
      })
      let work = 1
      while (!(yield* needs(work)).result.data) work++
      expect(reads).toBe(100)
      // The names of the two fields of the last object are what is too much, so nothing of it is read.
      expect((yield* needs(work - 1)).result.data).toBeNull()
      expect(reads).toBe(98)
    }).pipe(Effect.provide(quiet)))

  // The value of an enum in the response is its name, and not what was read.
  it.effect("has the name of an enum value that was read before a value that cannot be completed", () =>
    Effect.gen(function*() {
      const Member = Gql.object("Member", Schema.Struct({ role: Schema.Literals(["admin", 2]), age: Schema.Int }), { role: Gql.property("role", Role), age: Gql.property("age", Gql.Int) })
      const members = Gql.field({ output: Gql.list(Member), resolve: () => Effect.succeed([{ role: "admin" as const, age: 1 }, { role: 2 as const, age: 1.5 }]) })
      const { json, result } = yield* run(Gql.schema({ query: { members } }), "{ members { role age } }")
      expect(json).toBe(`{"members":[{"role":"ADMIN","age":1},{"role":"GUEST","age":null}]}`)
      expect(failures(result)).toEqual(["members.1.age: The value of this field is not a valid Int"])
    }).pipe(Effect.provide(quiet)))

  it.effect.each([0, 1, 49, 50, 100])("reads item %i once, also when it is null, is missing or throws", (at) =>
    Effect.gen(function*() {
      const absent: ReadonlyArray<readonly [name: string, give: () => unknown, errors: ReadonlyArray<string>]> = [
        ["is null", () => null, []], ["is missing", () => undefined, []], ["throws", throws, [`rows.${at}: Internal error`]]
      ]
      for (const [name, give, errors] of absent) {
        const reads: Array<number> = []
        const list = rowsOf(101)
        for (const [index, row] of rowsOf(101).entries()) define(list, index, () => {
          reads.push(index)
          return index === at ? give() : row
        })
        const { json, result } = yield* run(makeRows(list), "{ rows { id } }")
        expect(json, name).toBe(`{"rows":[${Array.from({ length: 101 }, (_, index) => index === at ? "null" : `{"id":"${index}"}`).join()}]}`)
        expect(failures(result), name).toEqual(errors)
        expect(reads.toSorted((a, b) => a - b), name).toEqual(Array.from({ length: 101 }, (_, index) => index))
      }
    }).pipe(Effect.provide(quiet)))
})

// Larger ones wait for a turn of their own, which a caller that runs synchronously cannot give them.
describe("a list that is all of a request", () => {
  it.effect("reads the properties of 50 objects without a fiber for each, also after resolvers had to wait", () =>
    Effect.gen(function*() {
      const fibers = new Set<number | undefined>()
      const rows = rowsOf(50).map((row) => define(row, "id", () => {
        fibers.add(Fiber.getCurrent()?.id)
        return "0"
      }))
      const query = { before: Gql.field({ output: Gql.Int, resolve: () => Effect.as(Effect.yieldNow, 1) }), rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed(rows) }) }
      const compiled = yield* Gql.compile(Gql.schema({ query, mutation: query }), { concurrency: 1 })
      yield* Gql.execute(compiled, { document: "mutation { before again: before rows { id } }" })
      expect(fibers.size).toBe(1)
    }))

  it.effect("lets others go on between its objects when each has many selections", () =>
    Effect.gen(function*() {
      let reads = 0
      const rows = rowsOf(50).map((row) => define(row, "id", () => {
        reads++
        return "0"
      }))
      const document = `{ rows { ${Array.from({ length: 100 }, (_, index) => `k${index}: id`).join(" ")} } }`
      const request = yield* Effect.forkChild(run(makeRows(rows), document))
      let most = 0
      while (request.pollUnsafe() === undefined) {
        const before = reads
        yield* Effect.yieldNow
        most = Math.max(most, reads - before)
      }
      expect(reads).toBe(5_000)
      // A turn is full after about 1,000 selections, and two can come right after each other. All objects together would be one.
      expect(most).toBeLessThan(2_500)
    }))

  it.effect.each([[500, "{ rows { id } }"], [1_000, "{ ids }"]] as const)("completes at once with %i items: %s", ([length, document]) =>
    Effect.gen(function*() {
      const ids = Array.from({ length }, (_, index) => `${index}`)
      const query = {
        rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed(rowsOf(length)) }),
        ids: Gql.field({ output: Gql.list(Gql.nonNull(Gql.ID)), resolve: () => Effect.succeed(ids) })
      }
      const compiled = yield* Gql.compile(Gql.schema({ query }))
      const { data } = Effect.runSync(Gql.execute(compiled, { document }))
      expect(data).toEqual(document === "{ ids }" ? { ids } : { rows: ids.map((id) => ({ id })) })
    }))
})

describe("a list that another resolver changes", () => {
  const changes: Readonly<Record<string, (rows: Array<Row | null>) => void>> = {
    "sets its items to null": (rows) => {
      rows.fill(null)
    },
    "replaces its objects": (rows) => {
      for (const index of rows.keys()) rows[index] = { id: "other", title: null }
    },
    "empties it": (rows) => {
      rows.length = 0
    },
    "adds to it": (rows) => {
      rows.push({ id: "other", title: null })
    }
  }

  // The items are read before anything of the list waits for a permit. When exactly is not part of this,
  // so the change comes many turns later. A list of many hundreds of objects also waits for turns of its own.
  it.effect.each(Object.keys(changes).flatMap((change) => [1, 2, 16].map((concurrency) => ({ change, concurrency }))))(
    "is in the response as its resolver returned it: one that $change, with $concurrency resolvers at a time",
    ({ change, concurrency }) =>
      Effect.gen(function*() {
        for (const length of [1, 2, 50, 51, 101]) for (const selection of ["id", "__typename id", "id label(end: \"!\")"]) {
          const rows: Array<Row | null> = rowsOf(length)
          const changed = yield* Deferred.make<void>()
          const schema = Gql.schema({
            query: {
              rows: Gql.field({ output: Gql.list(Row), resolve: () => Effect.as(Effect.yieldNow, rows) }),
              // It starts when the list is there, because the others have every other permit until it ends.
              change: Gql.field({ output: Gql.Boolean, resolve: () => Effect.gen(function*() {
                for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
                changes[change]?.(rows)
                yield* Deferred.succeed(changed, undefined)
                return true
              }) }),
              holds: Gql.field({ output: Gql.Boolean, resolve: () => Effect.as(Deferred.await(changed), true) })
            }
          })
          const holding = Array.from({ length: concurrency - 1 }, (_, index) => `h${index}: holds`).join(" ")
          const { result } = yield* run(schema, `{ rows { ${selection} } ${holding} change }`, { concurrency })
          expect(result.errors).toBeUndefined()
          expect(result.data?.["rows"], `${length} with ${selection}`).toEqual(rowsOf(length).map(({ id }) => ({
            id, ...(selection.startsWith("__typename") ? { __typename: "Row" } : {}), ...(selection.includes("label") ? { label: `${id}!` } : {})
          })))
          expect(rows).not.toEqual(rowsOf(length))
        }
      })
  )
})

const Loud = Gql.scalar("Loud", {
  codec: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.decode({
    decode: SchemaGetter.transform((text: string) => text.toLowerCase()),
    encode: SchemaGetter.transform((text: string) => text.toUpperCase())
  }))
})
const leaves = { Int: Gql.Int, Float: Gql.Float, Boolean: Gql.Boolean, String: Gql.String, ID: Gql.ID, Loud, Role }

/** What the response has for a value, or nothing when the value does not fit the type. */
const leafCases: ReadonlyArray<readonly [type: keyof typeof leaves, value: unknown, json?: string]> = [
  ["Int", 2_147_483_647, "2147483647"], ["Int", -2_147_483_648, "-2147483648"], ["Int", 0, "0"], ["Int", -0, "0"],
  ["Int", 2_147_483_648], ["Int", -2_147_483_649], ["Int", 1.5], ["Int", Number.NaN], ["Int", Number.POSITIVE_INFINITY], ["Int", "1"],
  ["Float", 1.5, "1.5"], ["Float", 7, "7"], ["Float", -0, "0"], ["Float", Number.MAX_VALUE, "1.7976931348623157e+308"], ["Float", 2_147_483_648, "2147483648"],
  ["Float", Number.NaN], ["Float", Number.POSITIVE_INFINITY], ["Float", Number.NEGATIVE_INFINITY], ["Float", "1.5"],
  ["Boolean", true, "true"], ["Boolean", false, "false"], ["Boolean", 0], ["Boolean", 1], ["Boolean", "true"],
  ["String", "", `""`], ["String", "\u{1F600}", `"\u{1F600}"`], ["String", "x".repeat(150), `"${"x".repeat(150)}"`], ["String", "\uD800"], ["String", "a\uDE00"], ["String", 7], ["String", {}],
  ["ID", "7", `"7"`], ["ID", "", `""`], ["ID", "\uD800"], ["ID", true],
  ["Loud", "ada", `"ADA"`], ["Loud", ""], ["Loud", 7],
  ["Role", "admin", `"ADMIN"`], ["Role", 2, `"GUEST"`], ["Role", "ADMIN"], ["Role", "constructor"]
]
const good = { Int: 1, Float: 1, Boolean: true, String: "a", ID: "a", Loud: "a", Role: "admin" } as const
const goodJson = { Int: "1", Float: "1", Boolean: "true", String: `"a"`, ID: `"a"`, Loud: `"A"`, Role: `"ADMIN"` }

describe("a value of a scalar or an enum", () => {
  it.effect.each(leafCases)("is the same in a list, in a property and from a resolver: %s %s", ([type, value, json]) =>
    Effect.gen(function*() {
      const output = leaves[type] as Gql.ScalarType<unknown>
      const Holder = Gql.object("Holder", Schema.Struct({ value: Schema.Unknown }), {
        value: Gql.property("value", output),
        resolved: Gql.field({ output, resolve: ({ value: own }: { readonly value: unknown }) => Effect.succeed(own) })
      })
      const message = `The value of this field is not a valid ${type}`
      for (const [length, at] of [[1, 0], [2, 1], [51, 0], [51, 50]] as const) {
        const values = Array.from({ length }, (_, index) => index === at ? value : good[type])
        const query = {
          items: Gql.field({ output: Gql.list(output), resolve: () => Effect.succeed(values) }),
          holders: Gql.field({ output: Gql.list(Holder), resolve: () => Effect.succeed(values.map((own) => ({ value: own }))) })
        }
        const { json: text, result } = yield* run(Gql.schema({ query }), "{ items holders { value a: value resolved } }")
        const expected = values.map((_, index) => index === at ? json ?? "null" : goodJson[type])
        expect(text).toBe(`{"items":[${expected.join()}],"holders":[${expected.map((own) => `{"value":${own},"a":${own},"resolved":${own}}`).join()}]}`)
        expect(failures(result)).toEqual(json !== undefined ? [] : [
          `holders.${at}.a: ${message}`, `holders.${at}.resolved: ${message}`, `holders.${at}.value: ${message}`, `items.${at}: ${message}`
        ])
      }
    }).pipe(Effect.provide(quiet)))
})

describe("the objects of a list", () => {
  const rows = rowsOf(51)
  const listOf = (part: (row: Row) => string) => `{"rows":[${rows.map(part).join()}]}`

  it.effect.each<readonly [document: string, part: (row: Row) => string]>([
    ["{ rows { b: title a: id b: title } }", ({ id, title }) => `{"b":"${title}","a":"${id}"}`],
    ["{ rows { ...F id } } fragment F on Row { title ... on Row { id } }", ({ id, title }) => `{"title":"${title}","id":"${id}"}`],
    ["{ rows { ...F } rows { id } } fragment F on Row { title }", ({ id, title }) => `{"title":"${title}","id":"${id}"}`],
    ["{ rows { __typename kind: __typename id } }", ({ id }) => `{"__typename":"Row","kind":"Row","id":"${id}"}`],
    ["{ rows { __typename } }", () => `{"__typename":"Row"}`],
    ["{ rows { __proto__: id constructor: title hasOwnProperty: id } }", ({ id, title }) => `{"__proto__":"${id}","constructor":"${title}","hasOwnProperty":"${id}"}`],
    ["{ rows { __proto__: id } }", ({ id }) => `{"__proto__":"${id}"}`],
    ["query ($on: Boolean = true) { rows { id @skip(if: $on) title @include(if: $on) } }", ({ title }) => `{"title":"${title}"}`],
    ["query ($off: Boolean = false) { rows { id ...F @include(if: $off) } } fragment F on Row { title }", ({ id }) => `{"id":"${id}"}`],
    ["{ rows { id @skip(if: true) } }", () => "{}"],
    [`{ rows { last: label(end: "?") id } }`, ({ id }) => `{"last":"${id}?","id":"${id}"}`]
  ])("have the keys of the document, in its order: %s", ([document, part]) =>
    Effect.gen(function*() {
      const { json, result } = yield* run(makeRows(rows), document)
      expect(json).toBe(listOf(part))
      expect(result.errors).toBeUndefined()
    }))

  it.effect.each([1, 2, 51])("have no members but their keys, also in a list of %i", (length) =>
    Effect.gen(function*() {
      const many = Array.from({ length: 51 }, (_, index) => `key${index}: id`).join(" ")
      for (const document of ["{ rows { id } }", "{ rows { id title } }", "{ rows { id __proto__: title } }", "{ rows { id @skip(if: true) } }", `{ rows { ${many} } }`, "mutation { rows { id } }"]) {
        const { result } = yield* run(makeRows(rowsOf(length)), document)
        const objects = [result.data, ...(result.data?.["rows"] ?? []) as ReadonlyArray<Gql.ResponseMap>]
        expect(objects).toHaveLength(length + 1)
        for (const object of objects) expect(Object.getPrototypeOf(object), document).toBeNull()
      }
    }))
})

describe("several failures in one response", () => {
  /** Every 25th object fails, so groups have none, one and more of them, also at both ends. */
  const failing = [0, 25, 50, 75, 100]

  it.effect.each([1, 16])("where null is allowed give one error for each place, with %i resolvers at a time", (concurrency) =>
    Effect.gen(function*() {
      const rows = rowsOf(101).map((row, index) => failing.includes(index) ? define(row, "title", index % 2 === 0 ? throws : () => 7) : row)
      const { json, result } = yield* run(makeRows(rows), "{ optional rows { id title again: title } }", { concurrency })
      expect(json).toBe(`{"optional":null,"rows":[${rows.map((_, index) => {
        const title = failing.includes(index) ? "null" : `"Title ${index}"`
        return `{"id":"${index}","title":${title},"again":${title}}`
      }).join()}]}`)
      expect(failures(result)).toEqual([
        "optional: The value of this field is not a valid String",
        ...failing.flatMap((index) => [`rows.${index}.title: ${messageAt(index)}`, `rows.${index}.again: ${messageAt(index)}`])
      ].toSorted())
    }).pipe(Effect.provide(quiet)))

  it.effect.each([1, 16])("below an object that may be null leave the other objects as they are, with %i resolvers at a time", (concurrency) =>
    Effect.gen(function*() {
      const rows = rowsOf(101).map((row, index) => failing.includes(index) ? define(row, "id", () => null) : row)
      const { json, result } = yield* run(makeRows(rows), "{ rows { title id } }", { concurrency })
      expect(json).toBe(`{"rows":[${rows.map((_, index) => failing.includes(index) ? "null" : `{"title":"Title ${index}","id":"${index}"}`).join()}]}`)
      expect(failures(result)).toEqual(failing.map((index) => `rows.${index}.id: ${nullError}`).toSorted())
    }))

  // A failure may cancel the others that it makes useless, so the response has some of these errors, and none twice.
  it.effect.each([
    ["an object that cannot be null", "{ required { id title } }", `{"required":null}`, /^required\.(0|25|50|75|100)\.id: /],
    ["a field before the list", "{ missing rows { id title } }", "null", /^(missing|rows\.(0|25|50|75|100)\.id): /],
    ["a field after the list", "{ rows { id title } missing }", "null", /^(missing|rows\.(0|25|50|75|100)\.id): /]
  ] as const)("end what they make useless: %s", ([, document, data, possible]) =>
    Effect.gen(function*() {
      for (const length of [1, 3, 50, 51, 101]) for (const concurrency of [1, 16]) {
        const rows = rowsOf(length).map((row, index) => failing.includes(index) ? define(row, "id", () => null) : row)
        const { json, result } = yield* run(makeRows(rows), document, { concurrency })
        expect(json).toBe(data)
        const reported = failures(result)
        expect(reported.length).toBeGreaterThan(0)
        expect(new Set(reported).size).toBe(reported.length)
        for (const text of reported) expect(text).toMatch(possible)
        if (document.includes("missing")) expect(reported).toContain(`missing: ${nullError}`)
      }
    }))

  it.effect("in an item that throws when it is read fail that item only, or the whole list", () =>
    Effect.gen(function*() {
      for (const at of [0, 1, 50]) {
        const list = define(rowsOf(51), at, throws)
        const { json, result } = yield* run(makeRows(list), "{ rows { id } required { id } }")
        expect(json).toBe(`{"rows":[${Array.from({ length: 51 }, (_, index) => index === at ? "null" : `{"id":"${index}"}`).join()}],"required":null}`)
        expect(failures(result)).toEqual([`required.${at}: Internal error`, `rows.${at}: Internal error`])
      }
    }).pipe(Effect.provide(quiet)))
})
