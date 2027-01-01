import { describe, expect, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Logger, Schema } from "effect"
import * as Gql from "../../src/index.ts"
import { definition } from "../../src/internal/definition.ts"

class Failed extends Schema.TaggedError<Failed>()("Failed", { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}
const failed = (reason: string) => Effect.fail(new Failed({ reason }))

/** What the resolver of a field gives to the part of the library that builds the response. */
const resolve = <Parent>(field: Gql.Field<Parent>, parent: Parent) =>
  Effect.suspend(() => {
    const reported: Array<Gql.PublicError> = []
    return field[definition].resolve(parent, {}, {
      add: (error) => {
        reported.push(error)
      },
      field: () => "Query.field"
    }).pipe(
      // The response takes what is reported, so it has to be the same.
      Effect.tapError((error) => Effect.sync(() => expect(reported).toStrictEqual([error])))
    )
  })

describe("the errors of a field", () => {
  const secret = "password=hunter2"
  const throws = (): never => {
    throw new Error(secret)
  }

  it.effect.each<readonly [string, Gql.Field<unknown>]>([
    ["a defect", Gql.field({ output: Gql.String, resolve: () => Effect.die(new Error(secret)) })],
    ["a resolver that throws", Gql.field({ output: Gql.String, resolve: throws })],
    ["a declared error with the mask policy", Gql.field({ output: Gql.String, resolve: () => failed(secret), errors: Gql.mask })],
    ["a policy that throws", Gql.field({ output: Gql.String, resolve: () => failed("no"), errors: throws })],
    ["a policy without a message", Gql.field({ output: Gql.String, resolve: () => failed(secret), errors: () => ({}) as Gql.PublicError })],
    ["a policy with a message that is not a text", Gql.field({ output: Gql.String, resolve: () => failed(secret), errors: () => ({ message: [secret] as unknown as string }) })],
    ["a defect next to a declared error", Gql.field({
      output: Gql.String,
      resolve: () => Effect.failCause(Cause.combine(Cause.fail(new Failed({ reason: secret })), Cause.die("a defect"))),
      errors: ({ reason }) => ({ message: reason })
    })],
    ["an interrupted fiber next to a declared error", Gql.field({
      output: Gql.String,
      resolve: () => Effect.failCause(Cause.combine(Cause.fail(new Failed({ reason: secret })), Cause.interrupt())),
      errors: ({ reason }) => ({ message: reason })
    })],
    ["an interrupted fiber next to a defect", Gql.field({
      output: Gql.String,
      resolve: () => Effect.failCause(Cause.combine(Cause.die(new Error(secret)), Cause.interrupt()))
    })]
  ])("hide %s, and log it", ([, field]) =>
    Effect.gen(function*() {
      const logged: Array<string> = []
      const logger = Logger.make<unknown, void>(({ cause }) => {
        logged.push(Cause.pretty(cause))
      })
      const error = yield* resolve(field, undefined).pipe(Effect.flip, Effect.provide(Logger.layer([logger])))

      expect(error).toEqual({ message: "Internal error" })
      expect(logged).toEqual([expect.stringContaining(secret)])
    }))

  it.effect("show what the policy makes of a declared error, and log nothing", () =>
    Effect.gen(function*() {
      const logged: Array<unknown> = []
      const logger = Logger.make<unknown, void>(({ message }) => {
        logged.push(message)
      })
      const field = Gql.field({ output: Gql.String, resolve: () => failed("taken"), errors: ({ reason }) => ({ message: `Name ${reason}` }) })

      expect(yield* resolve(field, undefined).pipe(Effect.flip, Effect.provide(Logger.layer([logger])))).toEqual({ message: "Name taken" })
      expect(logged).toEqual([])
    }))

  it.effect("show only the message, also when the policy returns the error itself", () =>
    Effect.gen(function*() {
      const field = Gql.field({ output: Gql.String, resolve: () => failed("taken"), errors: (error) => error })
      expect(yield* Effect.flip(resolve(field, undefined))).toStrictEqual({ message: "taken" })
    }))

  it.effect("include a resolver that interrupts itself", () =>
    Effect.gen(function*() {
      const field = Gql.field({ output: Gql.String, resolve: () => Effect.interrupt })
      expect(yield* Effect.flip(resolve(field, undefined))).toEqual({ message: "Internal error" })
    }))

  it.effect("include the interruption of a fiber that the resolver waits for", () =>
    Effect.gen(function*() {
      const field = Gql.field({
        output: Gql.String,
        resolve: () =>
          Effect.gen(function*() {
            const work = yield* Effect.forkChild(Effect.never)
            yield* Fiber.interrupt(work)
            return yield* Fiber.join(work)
          })
      })
      expect(yield* Effect.flip(resolve(field, undefined))).toEqual({ message: "Internal error" })
    }))

  it.effect("do not include the interruption of the request", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const field = Gql.field({
        output: Gql.String,
        resolve: () => Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
      })
      const request = yield* Effect.forkChild(resolve(field, undefined))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(request)

      const exit = yield* Fiber.await(request)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    }))
})

it.effect("a property that throws is a masked error", () =>
  Effect.gen(function*() {
    const user = {
      get name(): string {
        throw new Error("password=hunter2")
      }
    }
    expect(yield* Effect.flip(resolve(Gql.property("name", Gql.String), user))).toEqual({ message: "Internal error" })
  }))

it.effect("a property field reads its own key of the parent", () =>
  Effect.gen(function*() {
    const user = { name: "Ada", nick: "ace" }
    expect(yield* resolve(Gql.property("name", Gql.String), user)).toBe("Ada")
    expect(yield* resolve(Gql.property("nick", Gql.String), user)).toBe("ace")
  }))

describe("a field without arguments", () => {
  it.effect("gives each call of its resolver an empty object of its own", () =>
    Effect.gen(function*() {
      const received: Array<Record<string, unknown>> = []
      const takes = Gql.field({
        output: Gql.Int,
        resolve: (_, args: Record<string, unknown>) => Effect.sync(() => {
          const names = Object.keys(args).length
          args["added"] = true
          received.push(args)
          return names
        })
      })
      const Row = Gql.object("Row", Schema.Struct({}), { takes })
      const rows = Gql.field({ output: Gql.list(Row), resolve: () => Effect.succeed([{}, {}]) })
      const compiled = yield* Gql.compile(Gql.schema({ query: { rows, takes } }))
      const operation = yield* Gql.prepare(compiled, { document: "{ one: takes two: takes rows { takes } }" })
      // The items of a list have the same selection, and so do two runs of a prepared operation.
      for (const _ of ["first", "second"]) {
        expect(yield* Gql.execute(compiled, { operation })).toEqual({ data: { one: 0, two: 0, rows: [{ takes: 0 }, { takes: 0 }] } })
      }
      expect(new Set(received).size).toBe(8)
      expect(received.every((args) => Object.getPrototypeOf(args) === Object.prototype)).toBe(true)
    }))
})
