import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as Gql from "../../src/index.ts"
import { definition } from "../../src/internal/definition.ts"

type AnyScalar = Gql.ScalarType<string> | Gql.ScalarType<number> | Gql.ScalarType<boolean>

const refused = "refused"
const orRefused = <A>(effect: Effect.Effect<A, unknown>) => Effect.orElseSucceed(effect, () => refused)

describe("scalars", () => {
  it.effect.each<readonly [string, AnyScalar, unknown, unknown]>([
    ["a string for String", Gql.String, "7", "7"],
    ["no number for String", Gql.String, 7, refused],
    ["an emoji for String", Gql.String, "\u{1F600}", "\u{1F600}"],
    ["no half of a surrogate pair for String", Gql.String, "\uD800", refused],
    ["a string for ID", Gql.ID, "7", "7"],
    ["no half of a surrogate pair for ID", Gql.ID, "\uD800", refused],
    ["an integer for ID, as a string", Gql.ID, 7, "7"],
    ["no fraction for ID", Gql.ID, 1.5, refused],
    ["no boolean for ID", Gql.ID, true, refused],
    ["the highest number for Int", Gql.Int, 2_147_483_647, 2_147_483_647],
    ["no higher number for Int", Gql.Int, 2_147_483_648, refused],
    ["the lowest number for Int", Gql.Int, -2_147_483_648, -2_147_483_648],
    ["no lower number for Int", Gql.Int, -2_147_483_649, refused],
    ["no fraction for Int", Gql.Int, 1.5, refused],
    ["no text with digits for Int", Gql.Int, "7", refused],
    ["a fraction for Float", Gql.Float, 1.5, 1.5],
    ["an integer for Float", Gql.Float, 7, 7],
    ["no infinity for Float", Gql.Float, Number.POSITIVE_INFINITY, refused],
    ["no NaN for Float", Gql.Float, Number.NaN, refused],
    ["no text with digits for Float", Gql.Float, "1.5", refused],
    ["false for Boolean", Gql.Boolean, false, false],
    ["no number for Boolean", Gql.Boolean, 0, refused],
    ["no text for Boolean", Gql.Boolean, "true", refused]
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

  it.effect.each<readonly [string, AnyScalar, unknown, unknown]>([
    ["an Int", Gql.Int, -7, -7],
    ["no Int of more than 32 bits", Gql.Int, 2_147_483_648, refused],
    ["no fraction for Int", Gql.Int, 1.5, refused],
    ["a Float", Gql.Float, 1.5, 1.5],
    ["no Float that JSON cannot write", Gql.Float, Number.NaN, refused],
    ["a Boolean", Gql.Boolean, false, false],
    ["no text for Boolean", Gql.Boolean, "false", refused]
  ])("write %s to the response", ([, type, value, encoded]) =>
    Effect.gen(function*() {
      expect(yield* orRefused(type[definition].encode(value))).toBe(encoded)
    }))
})
