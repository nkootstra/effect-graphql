import * as Gql from "@nkootstra/effect-graphql"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Layer, Ref, Result, Scope, Stream } from "effect"
import { Messages } from "../src/messages.ts"
import { schema } from "../src/schema.ts"

const document = "subscription ($room: ID!) { messageAdded(room: $room) { text } }"

const subscribeTo = (room: string) =>
  Gql.compile(schema).pipe(
    Effect.flatMap((compiled) => Gql.subscribe(compiled, { document, variables: { room } })),
    Effect.flatMap(Result.match({
      onFailure: ({ errors }) => Effect.die(errors),
      onSuccess: Effect.succeed
    }))
  )

const send = (room: string, text: string) =>
  Effect.gen(function*() {
    const compiled = yield* Gql.compile(schema)
    return yield* Gql.execute(compiled, {
      document: "mutation ($room: ID!, $text: String!) { sendMessage(room: $room, text: $text) { text } }",
      variables: { room, text }
    })
  })

describe("a subscription", () => {
  it.effect("gets each message of its room that is sent after it started, in order", () =>
    Effect.gen(function*() {
      yield* send("1", "Too early")
      // The source exists when `subscribe` returns, so the messages below are not missed.
      const results = yield* subscribeTo("1")
      yield* send("1", "Hello")
      yield* send("2", "Another room")
      yield* send("1", "Bye")

      expect(yield* Stream.runCollect(Stream.take(results, 2))).toEqual([
        { data: { messageAdded: { text: "Hello" } } },
        { data: { messageAdded: { text: "Bye" } } }
      ])
    }).pipe(Effect.scoped, Effect.provide(Messages.layer)))

  it.effect("does not start for a document that is not valid", () =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(schema)
      const started = yield* Gql.subscribe(compiled, { document: "subscription { messageAdded { text } }" })

      expect(Result.isFailure(started)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(Messages.layer)))

  it.effect("releases its source when its scope closes", () =>
    Effect.gen(function*() {
      const open = yield* Ref.make(0)
      const source = Layer.mock(Messages, {
        added: () => Effect.as(Effect.acquireRelease(Ref.update(open, (count) => count + 1), () => Ref.update(open, (count) => count - 1)), Stream.never)
      })
      const scope = yield* Scope.make()

      yield* subscribeTo("1").pipe(Scope.provide(scope), Effect.provide(source))
      expect(yield* Ref.get(open)).toBe(1)
      yield* Scope.close(scope, Exit.void)
      expect(yield* Ref.get(open)).toBe(0)
    }))
})
