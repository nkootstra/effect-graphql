import { expect, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import { Users } from "../src/users.ts"

it.effect("the users that get another name reach everyone who asked for them before that", () =>
  Effect.gen(function*() {
    const users = yield* Users
    yield* users.rename("1", "Too early")
    const [one, other] = [yield* users.renamed, yield* users.renamed]
    yield* users.rename("2", "G")
    yield* users.rename("3", "Nobody")
    yield* users.rename("1", "A")

    const names = (stream: typeof one) => Effect.map(Stream.runCollect(Stream.take(stream, 2)), (renamed) => renamed.map(({ id, name }) => [id, name]))
    expect(yield* names(one)).toEqual([["2", "G"], ["1", "A"]])
    expect(yield* names(other)).toEqual([["2", "G"], ["1", "A"]])
  }).pipe(Effect.scoped, Effect.provide(Users.layer)))
