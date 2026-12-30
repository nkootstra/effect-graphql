import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as Gql from "../../src/index.ts"
import { definition } from "../../src/internal/definition.ts"

const refused = "refused"
const orRefused = <A>(effect: Effect.Effect<A, unknown>) => Effect.orElseSucceed(effect, () => refused)

describe("scalars", () => {
  it.effect.each<readonly [string, Gql.ScalarType<string>, unknown, unknown]>([
    ["a string for String", Gql.String, "7", "7"],
    ["no number for String", Gql.String, 7, refused],
    ["an emoji for String", Gql.String, "\u{1F600}", "\u{1F600}"],
    ["no half of a surrogate pair for String", Gql.String, "\uD800", refused],
    ["a string for ID", Gql.ID, "7", "7"],
    ["no half of a surrogate pair for ID", Gql.ID, "\uD800", refused],
    ["an integer for ID, as a string", Gql.ID, 7, "7"],
    ["no fraction for ID", Gql.ID, 1.5, refused],
    ["no boolean for ID", Gql.ID, true, refused]
  ])("take %s as an argument", ([, type, input, decoded]) =>
    Effect.gen(function*() {
      expect(yield* orRefused(type[definition].decode(input))).toBe(decoded)
    }))

  it.effect.each<readonly [string, Gql.ScalarType<string>, unknown, unknown]>([
    ["String", Gql.String, "a", "a"],
    ["ID", Gql.ID, "7", "7"]
  ])("write a %s to the response, and nothing that is not text", ([, type, value, encoded]) =>
    Effect.gen(function*() {
      expect(yield* orRefused(type[definition].encode(value))).toBe(encoded)
      expect(yield* orRefused(type[definition].encode(7))).toBe(refused)
      expect(yield* orRefused(type[definition].encode("\uD800"))).toBe(refused)
    }))
})
