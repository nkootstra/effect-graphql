import { describe, expect, it } from "@effect/vitest"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Ref, Schema, Scheduler } from "effect"
import * as Gql from "../../src/index.ts"
import { execute, type ExecutionResult } from "../../src/internal/execution.ts"
import { decodeArgument, trusted } from "../../src/internal/coercion.ts"
import { definition } from "../../src/internal/definition.ts"
import type { Selection } from "../../src/internal/operation.ts"
import { ada, grace, User, usersLayer, usersSchema, UserType } from "../fixtures/users.ts"

/** `field { selections }`, or `alias: field { selections }`. */
const select = (field: string, selections?: ReadonlyArray<Selection>, alias = field): Selection =>
  selections === undefined ? { responseKey: alias, field } : { responseKey: alias, field, selections: () => selections }
const aliased = (alias: string, field: string): Selection => ({ responseKey: alias, field })

/** Compiles the schema and runs the selections, with a permit for every resolver unless the test says otherwise. */
const run = <R>(schema: Gql.SchemaDefinition<R>, selections: ReadonlyArray<Selection>, concurrency = 100) =>
  Effect.flatMap(Gql.compile(schema), (compiled) => execute(compiled, { type: "query", selections }, { concurrency, inputs: { left: 100 }, work: 1_000_000 }))

/** Decodes these inputs with the types that the field declares. */
const given = (declared: Gql.Arguments, inputs: ReadonlyArray<readonly [name: string, input: unknown]>) =>
  new Map(inputs.flatMap(([name, input]) => {
    const type = declared[name]?.[definition]
    return type === undefined ? [] : [[name, decodeArgument(trusted(new Map(), { left: 100_000 }), type.kind === "Place" ? type.type : type, 1, () => input)] as const]
  }))

/** Objects compare as equal when their keys have another order, and text does not. */
const text = (result: ExecutionResult): string => JSON.stringify(result)

/** For object types whose resolvers do not read their parent. */
const Empty = Schema.Struct({})
const NonNullString = Gql.nonNull(Gql.String)

class Failed extends Schema.TaggedError<Failed>()("Failed", { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}
const failed = (reason: string) => Effect.fail(new Failed({ reason }))
const reason = (error: Failed) => ({ message: error.reason })

// { health team: users { name } }, where the name of the second user cannot be read
const golden = <R>(type: Gql.OutputType<ReadonlyArray<User>, R>) =>
  run(usersSchema(type), [select("health"), select("users", [select("name")], "team")]).pipe(
    Effect.map(text),
    Effect.provide(usersLayer([ada, grace], [grace]))
  )

describe("null propagation", () => {
  const nameError = `"errors":[{"message":"Name unavailable","path":["team",1,"name"]}]`

  it.effect("[User]! turns only the item into null", () =>
    Effect.gen(function*() {
      expect(yield* golden(Gql.nonNull(Gql.list(UserType))))
        .toBe(`{${nameError},"data":{"health":"ok","team":[{"name":"Ada"},null]}}`)
    }))

  it.effect("[User!] turns the list into null", () =>
    Effect.gen(function*() {
      expect(yield* golden(Gql.list(Gql.nonNull(UserType)))).toBe(`{${nameError},"data":{"health":"ok","team":null}}`)
    }))

  it.effect("[User!]! turns the response into null", () =>
    Effect.gen(function*() {
      expect(yield* golden(Gql.nonNull(Gql.list(Gql.nonNull(UserType))))).toBe(`{${nameError},"data":null}`)
    }))

  it.effect("keeps the errors of siblings that fail at the same time, and adds none for their parent", () =>
    Effect.gen(function*() {
      const waiting = yield* Ref.make(0)
      const bothWaiting = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const failTogether = (name: string) =>
        Gql.field({
          output: NonNullString,
          resolve: () =>
            Ref.updateAndGet(waiting, (count) => count + 1).pipe(
              Effect.tap((count) => count === 2 ? Deferred.succeed(bothWaiting, undefined) : Effect.void),
              Effect.andThen(Deferred.await(gate)),
              Effect.andThen(failed(name))
            ),
          errors: reason
        })
      const Pair = Gql.object("Pair", Empty, { a: failTogether("a failed"), b: failTogether("b failed") })
      const Outer = Gql.object("Outer", Empty, {
        pair: Gql.field({ output: Gql.nonNull(Pair), resolve: () => Effect.succeed({}) })
      })
      const schema = Gql.schema({ query: { outer: Gql.field({ output: Outer, resolve: () => Effect.succeed({}) }) } })

      const fiber = yield* Effect.forkChild(run(schema, [select("outer", [select("pair", [select("a"), select("b")])])]))
      yield* Deferred.await(bothWaiting)
      // The second resolver continues from its signal to the gate.
      yield* Effect.yieldNow
      yield* Deferred.succeed(gate, undefined)
      const { data, errors } = yield* Fiber.join(fiber)

      expect(JSON.stringify(data)).toBe(`{"outer":null}`)
      expect(errors?.map(({ message, path }) => `${message}: ${path?.join(".")}`).toSorted())
        .toEqual(["a failed: outer.pair.a", "b failed: outer.pair.b"])
    }))

  it.effect.each([
    { fields: "without arguments", given: "" },
    { fields: "with arguments", given: "(n: 1)" }
  ])("does not wait for siblings again at each level above a failure, for fields $fields", ({ given: written }) =>
    Effect.gen(function*() {
      let hasEnded = false
      const args = written === "" ? {} : { n: Gql.Int }
      const Level: Gql.ObjectType<{}> = Gql.object("Level", Empty, () => ({
        next,
        fails: Gql.field({ args, output: NonNullString, resolve: () => failed("too deep"), errors: reason })
      }))
      const next = Gql.field({ args, output: Gql.nonNull(Level), resolve: () => Effect.succeed({}) })
      const late = Gql.field({
        output: NonNullString,
        resolve: () => Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 20 }), Effect.sync(() => {
          hasEnded = true
          return "late"
        }))
      })
      const compiled = yield* Gql.compile(Gql.schema({ query: { next, late } }))
      const { data, errors } = yield* Gql.execute(compiled, { document: `{ late ${`next${written} { `.repeat(40)}fails${written}${" }".repeat(40)} }` })

      expect(data).toBeNull()
      expect(errors?.map(({ message }) => message)).toEqual(["too deep"])
      expect(hasEnded).toBe(false)
    }))

  it.effect("reports every error that a policy has judged, whenever the scheduler changes fibers", () =>
    Effect.gen(function*() {
      // A fiber gives way after this many steps, so it stops at another place in each round.
      for (let steps = 3; steps <= 30; steps++) {
        const judged: Array<string> = []
        const gate = yield* Deferred.make<void>()
        const waiting = yield* Ref.make(0)
        const bothWaiting = yield* Deferred.make<void>()
        const arrive = Ref.updateAndGet(waiting, (count) => count + 1).pipe(
          Effect.tap((count) => count === 2 ? Deferred.succeed(bothWaiting, undefined) : Effect.void)
        )
        const gated = (name: string, fails: Effect.Effect<never, Failed>) =>
          Gql.field({
            output: NonNullString,
            resolve: () => arrive.pipe(Effect.andThen(Deferred.await(gate)), Effect.andThen(fails)),
            errors: (error) => {
              judged.push(name)
              return { message: error.reason }
            }
          })
        const schema = Gql.schema({
          query: { a: gated("a", failed("a")), b: gated("b", Effect.ensuring(failed("b"), Effect.void)) }
        })
        const fiber = yield* run(schema, [select("a"), select("b")]).pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, steps),
          Effect.forkChild
        )
        yield* Deferred.await(bothWaiting)
        // The second resolver may need more turns from its signal to the gate.
        yield* Effect.repeat(Effect.yieldNow, { times: 20 })
        yield* Deferred.succeed(gate, undefined)
        const { errors } = yield* Fiber.join(fiber)
        expect(errors?.map(({ message }) => message), `with ${steps} steps`).toEqual(judged)
      }
    }))

  it.effect("interrupts only the siblings that can no longer contribute", () =>
    Effect.gen(function*() {
      const slowStarted = yield* Deferred.make<void>()
      const slowEnded = yield* Deferred.make<void>()
      const Pair = Gql.object("Pair", Empty, {
        fails: Gql.field({
          output: NonNullString,
          resolve: () => Effect.andThen(Deferred.await(slowStarted), failed("no")),
          errors: reason
        }),
        slow: Gql.field({
          output: Gql.String,
          resolve: () =>
            Deferred.succeed(slowStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(slowEnded, undefined))
            )
        })
      })
      const schema = Gql.schema({
        query: {
          pair: Gql.field({ output: Pair, resolve: () => Effect.succeed({}) }),
          // Still running when its sibling `pair` has already become null.
          other: Gql.field({ output: Gql.String, resolve: () => Effect.as(Deferred.await(slowEnded), "still here") })
        }
      })

      expect(text(yield* run(schema, [select("pair", [select("fails"), select("slow")]), select("other")])))
        .toBe(`{"errors":[{"message":"no","path":["pair","fails"]}],"data":{"pair":null,"other":"still here"}}`)
    }))

  it.effect("lets the siblings of a failed nullable field finish", () =>
    Effect.gen(function*() {
      const ended = yield* Deferred.make<void>()
      const schema = Gql.schema({
        query: {
          fails: Gql.field({
            output: Gql.String,
            resolve: () => Effect.ensuring(failed("no"), Deferred.succeed(ended, undefined)),
            errors: reason
          }),
          other: Gql.field({ output: NonNullString, resolve: () => Effect.as(Deferred.await(ended), "finished") })
        }
      })

      expect(text(yield* run(schema, [select("fails"), select("other")])))
        .toBe(`{"errors":[{"message":"no","path":["fails"]}],"data":{"fails":null,"other":"finished"}}`)
    }))
})

const valueOf = <A>(output: Gql.OutputType<A>, value: A) =>
  Effect.map(
    run(Gql.schema({ query: { value: Gql.field({ output, resolve: () => Effect.succeed(value) }) } }), [select("value")]),
    text
  )

describe("value completion", () => {
  it.effect("completes nested lists, with null where the types allow it", () =>
    Effect.gen(function*() {
      expect(yield* valueOf(Gql.list(Gql.list(Gql.String)), [["a", null], null, []]))
        .toBe(`{"data":{"value":[["a",null],null,[]]}}`)
      expect(yield* valueOf(Gql.list(Gql.String), null)).toBe(`{"data":{"value":null}}`)
    }))

  it.effect("reads every position of a list once and in order, whatever methods the list has", () =>
    Effect.gen(function*() {
      const own = { keys: () => [1, 1, 0].values(), [Symbol.iterator]: () => ["x"].values() }
      expect(yield* valueOf(Gql.list(Gql.String), Object.assign(["a", "b", "c"], own))).toBe(`{"data":{"value":["a","b","c"]}}`)
    }))

  // A resolver that is not type checked can return anything.
  it.effect.each<readonly [string, Gql.OutputType<never>, unknown, string]>([
    ["null for a non-null type", NonNullString, null, `{"errors":[{"message":"The value of this field may not be null","path":["value"]}],"data":null}`],
    ["undefined for a non-null type", NonNullString, undefined, `{"errors":[{"message":"The value of this field may not be null","path":["value"]}],"data":null}`],
    ["null for a non-null item", Gql.list(Gql.list(NonNullString)), [["a"], ["b", null]], `{"errors":[{"message":"The value of this field may not be null","path":["value",1,1]}],"data":{"value":[["a"],null]}}`],
    ["a number for a String", Gql.String, 42, `{"errors":[{"message":"The value of this field is not a valid String","path":["value"]}],"data":{"value":null}}`],
    ["text for a list", Gql.list(Gql.String), "ab", `{"errors":[{"message":"The value of this field is not a list","path":["value"]}],"data":{"value":null}}`]
  ])("reports %s", ([, output, value, expected]) =>
    Effect.gen(function*() {
      expect(yield* valueOf(output, value as never)).toBe(expected)
    }).pipe(Effect.provide(Logger.layer([]))))
})

describe("response maps", () => {
  it.effect("keep the order of the selection when the fields finish in another order", () =>
    Effect.gen(function*() {
      const lastDone = yield* Deferred.make<void>()
      const schema = Gql.schema({
        query: {
          first: Gql.field({ output: Gql.String, resolve: () => Effect.as(Deferred.await(lastDone), "1") }),
          last: Gql.field({ output: Gql.String, resolve: () => Effect.as(Deferred.succeed(lastDone, undefined), "2") })
        }
      })
      expect(text(yield* run(schema, [select("first"), select("last")]))).toBe(`{"data":{"first":"1","last":"2"}}`)
    }))

  it.effect("treat the names of object members as normal keys", () =>
    Effect.gen(function*() {
      const selections = [aliased("__proto__", "health"), aliased("constructor", "health")]
      const { data } = yield* run(usersSchema(Gql.list(UserType)), selections).pipe(Effect.provide(usersLayer([])))

      expect(JSON.stringify(data)).toBe(`{"__proto__":"ok","constructor":"ok"}`)
      expect(Object.keys(data ?? {})).toEqual(["__proto__", "constructor"])
      // Not selected, so it must not be found on a prototype either.
      expect(data?.["toString"]).toBeUndefined()
    }))
})

describe("arguments", () => {
  const declared = { id: Gql.nonNull(Gql.ID), constructor: Gql.String }
  const schema = Gql.schema({
    query: {
      echo: Gql.field({
        args: declared,
        output: NonNullString,
        resolve: (_, args) => Effect.succeed(JSON.stringify([args, args.constructor === undefined]))
      })
    }
  })
  const echo = (args: ReadonlyArray<readonly [string, unknown]>) =>
    Effect.map(run(schema, [{ responseKey: "echo", field: "echo", args: given(declared, args) }]), ({ data, errors }) =>
      errors === undefined ? data?.["echo"] : errors)

  it.effect("reach the resolver decoded, and tell null from absent", () =>
    Effect.gen(function*() {
      expect(yield* echo([["id", "a"], ["constructor", "b"]])).toBe(`[{"id":"a","constructor":"b"},false]`)
      expect(yield* echo([["id", 7], ["constructor", null]])).toBe(`[{"id":"7","constructor":null},false]`)
      expect(yield* echo([["id", "a"]])).toBe(`[{"id":"a"},true]`)
    }))

  it.effect("have the members that TypeScript gives every object, except where an argument has that name", () =>
    Effect.gen(function*() {
      const names = { id: Gql.ID, toString: Gql.String }
      const members = Gql.schema({
        query: {
          members: Gql.field({
            args: names,
            output: NonNullString,
            resolve: (_, args) => {
              const found: Array<string> = []
              for (const name in args) found.push(name)
              return Effect.succeed(JSON.stringify([args.hasOwnProperty("id"), args.hasOwnProperty("toString"), args.toString === undefined, ...found]))
            }
          })
        }
      })
      const membersOf = (args: ReadonlyArray<readonly [string, unknown]>) =>
        Effect.map(run(members, [{ responseKey: "members", field: "members", args: given(names, args) }]), text)
      expect(yield* membersOf([["id", "a"]])).toBe(`{"data":{"members":"[true,false,true,\\"id\\"]"}}`)
      expect(yield* membersOf([["toString", "b"]])).toBe(`{"data":{"members":"[false,true,false,\\"toString\\"]"}}`)
      expect(yield* membersOf([])).toBe(`{"data":{"members":"[false,false,true]"}}`)
    }))

  it.effect.each<readonly [string, ReadonlyArray<readonly [string, unknown]>, string]>([
    ["is missing", [], `Argument "id" is required`],
    ["is null", [["id", null]], `Argument "id" is required`],
    ["has the wrong type", [["id", true]], `Argument "id" is not a valid ID`],
    ["is a fraction", [["id", 1.5]], `Argument "id" is not a valid ID`]
  ])("fail the field when a required one %s", ([, args, message]) =>
    Effect.gen(function*() {
      expect(yield* echo(args)).toEqual([{ message, path: ["echo"] }])
    }))
})

/** The arguments that a resolver receives, as text, or the messages of the errors. */
const received = (args: Gql.Arguments, inputs: ReadonlyArray<readonly [string, unknown]>) => {
  const echo = Gql.field({ args, output: NonNullString, resolve: (_, decoded) => Effect.succeed(JSON.stringify(decoded)) })
  return Effect.map(run(Gql.schema({ query: { echo } }), [{ responseKey: "echo", field: "echo", args: given(args, inputs) }]), ({ data, errors }) =>
    errors === undefined ? data?.["echo"] : errors.map(({ message }) => message))
}

/** How many lists of one item are around a value. */
const depthOf = (value: unknown): number => {
  let depth = 0
  for (let inner = value; Array.isArray(inner); inner = inner[0]) depth++
  return depth
}

describe("lists and defaults of arguments", () => {
  const { Boolean, Int, ID, list, nonNull, withDefault } = Gql
  it.effect.each<readonly [string, Gql.InputType<unknown>, unknown, string]>([
    ["a list", list(Int), [1, 2], "[1,2]"],
    ["an empty list", list(nonNull(Int)), [], "[]"],
    ["null instead of a list", list(nonNull(Int)), null, "null"],
    ["a list with null", list(Int), [1, null], "[1,null]"],
    ["one item without a list", nonNull(list(nonNull(Int))), 1, "[1]"],
    ["one item for a list of lists", list(list(Int)), 1, "[[1]]"],
    ["items for a list of lists", list(list(Int)), [1, [2, 3], null], "[[1],[2,3],null]"],
    ["items that are decoded", list(ID), [1, "b"], `["1","b"]`]
  ])("accept %s", ([, type, input, output]) =>
    Effect.gen(function*() {
      expect(yield* received({ a: type }, [["a", input]])).toBe(`{"a":${output}}`)
    }))

  it.effect.each<readonly [string, Gql.InputType<unknown>, unknown, string]>([
    ["an item of the wrong type", list(Int), [1, "2"], `Argument "a[1]" is not a valid Int`],
    ["a wrong item in a list of lists", list(list(Int)), [[1], [2, true]], `Argument "a[1][1]" is not a valid Int`],
    ["null for a non-null item", list(nonNull(Int)), [1, null], `Argument "a[1]" is required`],
    ["null for a non-null list", nonNull(list(Int)), null, `Argument "a" is required`],
    ["one item of the wrong type", list(Boolean), 1, `Argument "a" is not a valid Boolean`],
    ["a list where one value belongs", Int, [1], `Argument "a" is not a valid Int`]
  ])("refuse %s", ([, type, input, message]) =>
    Effect.gen(function*() {
      expect(yield* received({ a: type }, [["a", input]])).toEqual([message])
    }))

  it.effect("accept one item for any number of lists", () =>
    Effect.gen(function*() {
      let type: Gql.InputType<unknown> = Gql.Int
      for (let depth = 0; depth < 50_000; depth++) type = Gql.list(type as Gql.InputOutputType<unknown>)
      const depth = Gql.field({ args: { a: type }, output: Gql.Int, resolve: (_, { a }) => Effect.succeed(depthOf(a)) })
      const selection = { responseKey: "depth", field: "depth", args: given({ a: type }, [["a", 1]]) }
      expect(text(yield* run(Gql.schema({ query: { depth } }), [selection]))).toBe(`{"data":{"depth":50000}}`)
    }))

  it.effect("give each request its own default, also after a resolver changes one", () =>
    Effect.gen(function*() {
      const add = Gql.field({
        args: { to: Gql.withDefault(nonNull(list(nonNull(Int))), [1]) },
        output: NonNullString,
        resolve: (_, { to }) => {
          const changed = to as Array<number>
          changed.push(2)
          return Effect.succeed(JSON.stringify(changed))
        }
      })
      const compiled = yield* Gql.compile(Gql.schema({ query: { add } }))
      const request = execute(compiled, { type: "query", selections: [select("add")] }, { concurrency: 1, inputs: { left: 100 }, work: 1_000_000 })
      expect([text(yield* request), text(yield* request)]).toEqual([`{"data":{"add":"[1,2]"}}`, `{"data":{"add":"[1,2]"}}`])
    }))

  it.effect("use a default only for an argument that the client leaves out", () =>
    Effect.gen(function*() {
      const args = { first: withDefault(Int, 2), last: withDefault(nonNull(list(ID)), ["x"]), none: withDefault(Int, null), plain: Int }
      expect(yield* received(args, [])).toBe(`{"first":2,"last":["x"],"none":null}`)
      expect(yield* received(args, [["first", null], ["last", ["y"]], ["none", 1], ["plain", 3]])).toBe(`{"first":null,"last":["y"],"none":1,"plain":3}`)
      expect(yield* received(args, [["last", null]])).toEqual([`Argument "last" is required`])
    }))
})

describe("concurrency", () => {
  /** A tree of three levels, whose resolvers count how many of them run at the same time. */
  const countingTree = Effect.gen(function*() {
    const running = yield* Ref.make(0)
    const most = yield* Ref.make(0)
    const work = Effect.gen(function*() {
      const now = yield* Ref.updateAndGet(running, (count) => count + 1)
      yield* Ref.update(most, (count) => Math.max(count, now))
      yield* Effect.yieldNow
      yield* Ref.update(running, (count) => count - 1)
      return {}
    })
    const Leaf = Gql.object("Leaf", Empty, {
      a: Gql.field({ output: Gql.String, resolve: () => Effect.as(work, "a") }),
      b: Gql.field({ output: Gql.String, resolve: () => Effect.as(work, "b") })
    })
    const Node = Gql.object("Node", Empty, {
      x: Gql.field({ output: Leaf, resolve: () => work }),
      y: Gql.field({ output: Leaf, resolve: () => work })
    })
    const schema = Gql.schema({ query: { node: Gql.field({ output: Node, resolve: () => work }) } })
    const leaf = [select("a"), select("b")]
    return { most: Ref.get(most), schema, selections: [select("node", [select("x", leaf), select("y", leaf)])] }
  })

  it.effect.each([1, 2, 3])("runs %i resolvers at a time, and nested fields do not wait for their parent", (limit) =>
    Effect.gen(function*() {
      const { most, schema, selections } = yield* countingTree
      expect(text(yield* run(schema, selections, limit)))
        .toBe(`{"data":{"node":{"x":{"a":"a","b":"b"},"y":{"a":"a","b":"b"}}}}`)
      expect(yield* most).toBe(limit)
    }))
})

it.effect("completes the items of a list concurrently", () =>
  Effect.gen(function*() {
    const waiting = yield* Ref.make(0)
    const bothWaiting = yield* Deferred.make<void>()
    const Item = Gql.object("Item", User, {
      name: Gql.field({
        output: Gql.String,
        resolve: ({ name }) =>
          Ref.updateAndGet(waiting, (count) => count + 1).pipe(
            Effect.tap((count) => count === 2 ? Deferred.succeed(bothWaiting, undefined) : Effect.void),
            Effect.andThen(Deferred.await(bothWaiting)),
            Effect.as(name)
          )
      })
    })
    const schema = Gql.schema({ query: { items: Gql.field({ output: Gql.list(Item), resolve: () => Effect.succeed([ada, grace]) }) } })
    expect(text(yield* run(schema, [select("items", [select("name")])]))).toBe(`{"data":{"items":[{"name":"Ada"},{"name":"Grace"}]}}`)
  }))

describe("interruption", () => {
  it.effect("releases the resources of blocked resolvers once, and stays interruption", () =>
    Effect.gen(function*() {
      const blocked = yield* Ref.make(0)
      const allBlocked = yield* Deferred.make<void>()
      const releases = yield* Ref.make(0)
      const blocks = Gql.field({
        output: Gql.String,
        resolve: () =>
          Effect.acquireRelease(Effect.void, () => Ref.update(releases, (count) => count + 1)).pipe(
            Effect.andThen(Ref.updateAndGet(blocked, (count) => count + 1)),
            Effect.tap((count) => count === 2 ? Deferred.succeed(allBlocked, undefined) : Effect.void),
            Effect.andThen(Effect.never),
            Effect.scoped
          )
      })
      const Inner = Gql.object("Inner", Empty, { blocks })
      const schema = Gql.schema({ query: { blocks, inner: Gql.field({ output: Inner, resolve: () => Effect.succeed({}) }) } })

      const fiber = yield* Effect.forkChild(run(schema, [select("blocks"), select("inner", [select("blocks")])]))
      yield* Deferred.await(allBlocked)
      expect(yield* Ref.get(releases)).toBe(0)
      yield* Fiber.interrupt(fiber)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect(yield* Ref.get(releases)).toBe(2)
    }))

  it.effect("that starts in a resolver fails only the field of that resolver", () =>
    Effect.gen(function*() {
      const schema = Gql.schema({
        query: {
          stops: Gql.field({ output: Gql.String, resolve: () => Effect.interrupt }),
          other: Gql.field({ output: Gql.String, resolve: () => Effect.succeed("still here") })
        }
      })
      expect(text(yield* run(schema, [select("stops"), select("other")])))
        .toBe(`{"errors":[{"message":"Internal error","path":["stops"]}],"data":{"stops":null,"other":"still here"}}`)
    }))
})

describe("services", () => {
  const selections = [select("users", [select("id"), select("name")])]

  it.effect("come from the layer of the application, which can change without the schema", () =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(usersSchema(Gql.list(UserType)))
      const request = Effect.map(execute(compiled, { type: "query", selections }, { concurrency: 2, inputs: { left: 100 }, work: 1_000_000 }), text)

      expect(yield* Effect.provide(request, usersLayer([ada]))).toBe(`{"data":{"users":[{"id":"1","name":"Ada"}]}}`)
      expect(yield* Effect.provide(request, usersLayer([grace]))).toBe(`{"data":{"users":[{"id":"2","name":"Grace"}]}}`)
    }))

  it.effect("belong to one request, as do its errors, when requests overlap", () =>
    Effect.gen(function*() {
      class Viewer extends Context.Service<Viewer, { readonly name: string; readonly allowed: boolean }>()("test/Viewer") {}
      const arrived = yield* Ref.make(0)
      const bothRunning = yield* Deferred.make<void>()
      const compiled = yield* Gql.compile(Gql.schema({
        query: {
          viewer: Gql.field({
            output: Gql.String,
            resolve: () =>
              Effect.gen(function*() {
                const { allowed, name } = yield* Viewer
                if ((yield* Ref.updateAndGet(arrived, (count) => count + 1)) === 2) yield* Deferred.succeed(bothRunning, undefined)
                yield* Deferred.await(bothRunning)
                return allowed ? name : yield* failed(`${name} is not allowed`)
              }),
            errors: reason
          })
        }
      }))
      // Each request has one permit, so a shared limit would keep them from overlapping.
      const request = (viewer: Viewer["Service"]) =>
        execute(compiled, { type: "query", selections: [select("viewer")] }, { concurrency: 1, inputs: { left: 100 }, work: 1_000_000 }).pipe(
          Effect.map(text),
          Effect.provide(Layer.succeed(Viewer, viewer))
        )

      expect(yield* Effect.all([request({ name: "Ada", allowed: true }), request({ name: "Eve", allowed: false })], { concurrency: 2 }))
        .toEqual([
          `{"data":{"viewer":"Ada"}}`,
          `{"errors":[{"message":"Eve is not allowed","path":["viewer"]}],"data":{"viewer":null}}`
        ])
    }))
})

/** Runs the request, and returns what it logs. */
const withLog = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const logged: Array<string> = []
    const logger = Logger.make<unknown, void>(({ cause }) => {
      logged.push(Cause.pretty(cause))
    })
    return Effect.map(Effect.provide(request, Logger.layer([logger])), (result) => ({ result, logged }))
  })

describe("the response", () => {
  const secret = "password=hunter2"

  it.effect.each<readonly [string, Gql.Field<unknown>]>([
    ["a defect", Gql.field({ output: Gql.String, resolve: () => Effect.die(new Error(secret)) })],
    ["a declared error with the mask policy", Gql.field({ output: Gql.String, resolve: () => failed(secret), errors: Gql.mask })],
    ["a policy with a message that is not a text", Gql.field({ output: Gql.String, resolve: () => failed(secret), errors: () => ({ message: 42 as unknown as string }) })]
  ])("hides %s, and the log has it", ([, broken]) =>
    Effect.gen(function*() {
      const { logged, result } = yield* withLog(run(Gql.schema({ query: { broken } }), [select("broken")]))

      expect(text(result)).toBe(`{"errors":[{"message":"Internal error","path":["broken"]}],"data":{"broken":null}}`)
      expect(logged).toEqual([expect.stringContaining(secret)])
    }))
})

it.effect.each([
  ["[String] turns only the item into null", Gql.list(Gql.String), `["a",null,"c"]`],
  ["[String!] turns the list into null", Gql.list(NonNullString), "null"]
] as const)("an item that throws when it is read: %s", ([, output, data]) =>
  Effect.gen(function*() {
    const lazy = ["a", "b", "c"]
    Object.defineProperty(lazy, 1, {
      get: () => {
        throw new Error("secret")
      }
    })
    const schema = Gql.schema({ query: { items: Gql.field({ output, resolve: () => Effect.succeed(lazy) }) } })
    const { logged, result } = yield* withLog(run(schema, [select("items")]))

    expect(text(result)).toBe(`{"errors":[{"message":"Internal error","path":["items",1]}],"data":{"items":${data}}}`)
    expect(logged).toEqual([expect.stringContaining("secret")])
  }))

it.effect("a cancelled sibling whose finalizer dies does not change the response, and the log has the defect", () =>
  Effect.gen(function*() {
    const started = yield* Deferred.make<void>()
    const Pair = Gql.object("Pair", Empty, {
      fails: Gql.field({ output: NonNullString, resolve: () => Effect.andThen(Deferred.await(started), failed("no")), errors: reason }),
      slow: Gql.field({
        output: Gql.String,
        resolve: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.ensuring(Effect.die(new Error("secret"))))
      })
    })
    // The failure passes the inner object, which may not be null, on its way to the outer one.
    const Outer = Gql.object("Outer", Empty, { pair: Gql.field({ output: Gql.nonNull(Pair), resolve: () => Effect.succeed({}) }) })
    const schema = Gql.schema({
      query: {
        outer: Gql.field({ output: Outer, resolve: () => Effect.succeed({}) }),
        other: Gql.field({ output: Gql.String, resolve: () => Effect.succeed("ok") })
      }
    })
    const selections = [select("outer", [select("pair", [select("fails"), select("slow")])]), select("other")]
    const { logged, result } = yield* withLog(run(schema, selections))

    expect(text(result)).toBe(`{"errors":[{"message":"no","path":["outer","pair","fails"]}],"data":{"outer":null,"other":"ok"}}`)
    expect(logged).toEqual([expect.stringContaining("secret")])
  }))

it.effect.each([1, 31, 32, 33, 100])("a finalizer that dies %i levels below a cancelled sibling reaches the log, and only the log", (levels) =>
  Effect.gen(function*() {
    const started = yield* Deferred.make<void>()
    const Level: Gql.ObjectType<{}> = Gql.object("Level", Empty, () => ({
      next: Gql.field({ output: Gql.nonNull(Level), resolve: () => Effect.succeed({}) }),
      slow: Gql.field({
        output: Gql.String,
        resolve: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.ensuring(Effect.die(new Error("secret"))))
      })
    }))
    const schema = Gql.schema({
      query: {
        fails: Gql.field({ output: NonNullString, resolve: () => Effect.andThen(Deferred.await(started), failed("no")), errors: reason }),
        level: Gql.field({ output: Level, resolve: () => Effect.succeed({}) })
      }
    })
    let selection = select("slow")
    for (let level = 1; level < levels; level++) selection = select("next", [selection])
    const { logged, result } = yield* withLog(run(schema, [select("fails"), select("level", [selection])]))

    expect(text(result)).toBe(`{"errors":[{"message":"no","path":["fails"]}],"data":null}`)
    expect(logged).toEqual([expect.stringContaining("secret")])
  }))

it.effect("an operation that does not fit the schema is a defect", () =>
  Effect.gen(function*() {
    const schema = Gql.schema({ query: { a: Gql.field({ output: Gql.String, resolve: () => Effect.succeed("") }) } })
    const exit = yield* Effect.exit(run(schema, [select("b")]))
    expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain("Query has no field b")
  }))

it.effect("an error names the locations of its selection", () =>
  Effect.gen(function*() {
    const schema = Gql.schema({ query: { fails: Gql.field({ output: Gql.String, resolve: () => failed("no"), errors: reason }) } })
    const locations = [{ line: 1, column: 3 }]
    expect(text(yield* run(schema, [{ responseKey: "fails", field: "fails", locations }])))
      .toBe(`{"errors":[{"message":"no","path":["fails"],"locations":[{"line":1,"column":3}]}],"data":{"fails":null}}`)
  }))
