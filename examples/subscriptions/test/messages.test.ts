/** Tests of the service alone. */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option, Stream } from "effect"
import { Messages } from "../src/messages.ts"

describe("a subscriber that does not read", () => {
  it.effect("keeps the last 100 messages and loses older ones", () =>
    Effect.gen(function*() {
      const messages = yield* Messages
      const added = yield* messages.added("1")
      for (let number = 1; number <= 101; number++) yield* messages.send({ room: "1", text: `${number}` })

      const received = yield* Stream.runCollect(Stream.take(added, 100))
      expect([received[0]?.text, received.at(-1)?.text]).toEqual(["2", "101"])
    }).pipe(Effect.scoped, Effect.provide(Messages.layer)))
})

describe("a subscriber that leaves", () => {
  it.effect("gets nothing that is sent later", () =>
    Effect.gen(function*() {
      const messages = yield* Messages
      const added = yield* Effect.scoped(messages.added("1"))
      yield* messages.send({ room: "1", text: "Too late" })

      expect(yield* Stream.runHead(added)).toEqual(Option.none())
    }).pipe(Effect.provide(Messages.layer)))
})
