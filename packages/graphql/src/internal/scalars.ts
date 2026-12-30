import { Schema, SchemaTransformation, String as Text } from "effect"
import type { decodesTo, ScalarDefinition } from "./definition.ts"
import type { ValueNode } from "./language/ast.ts"

/** Remembers the type of the values that the codec decodes to. */
export interface TypedScalar<out A> extends ScalarDefinition {
  readonly [decodesTo]?: A
}

const scalar = <A>(
  name: string,
  codec: Schema.Codec<A, string | number | boolean>,
  decodeLiteral: ScalarDefinition["decodeLiteral"]
): TypedScalar<A> => ({
  kind: "Scalar",
  name,
  encode: Schema.encodeUnknownEffect(codec),
  decode: Schema.decodeUnknownEffect(codec),
  decodeLiteral
})

/** GraphQL text is valid Unicode, so half of a surrogate pair is refused. */
const UnicodeString = Schema.String.check(Schema.makeFilter(Text.isWellFormed))
const Int32 = Schema.Int.check(Schema.isBetween({ minimum: -(2 ** 31), maximum: 2 ** 31 - 1 }))

const isInt32 = Schema.is(Int32)
const isFinite = Schema.is(Schema.Finite)

const StringScalar = scalar("String", UnicodeString, (literal) => literal.kind === "String" ? literal.text : undefined)

const IDScalar = scalar(
  "ID",
  Schema.Union([UnicodeString, Schema.Int]).pipe(
    Schema.decodeTo(UnicodeString, SchemaTransformation.transform({ decode: (id) => `${id}`, encode: (id) => id }))
  ),
  // Keeps the text of an integer, which a JavaScript number could round.
  (literal) => literal.kind === "String" || literal.kind === "Int" ? literal.text : undefined
)

const numberOf = (literal: ValueNode, accepts: (value: number) => boolean): number | undefined => {
  if (literal.kind !== "Int" && literal.kind !== "Float") return undefined
  const value = Number(literal.text)
  // Reading rounds to the nearest double, which most decimals need, 0.1 among them. A number that
  // is too large or too close to zero for any double would lose its value, and is refused.
  const isLost = value === 0 && /^[-0.]*[1-9]/.test(literal.text)
  return accepts(value) && !isLost ? value : undefined
}

const IntScalar = scalar("Int", Int32, (literal) => literal.kind === "Int" ? numberOf(literal, isInt32) : undefined)
const FloatScalar = scalar("Float", Schema.Finite, (literal) => numberOf(literal, isFinite))
const BooleanScalar = scalar("Boolean", Schema.Boolean, (literal) => literal.kind === "Boolean" ? literal.value : undefined)

/** The scalars that every schema has, also when none of its fields uses them. */
export const builtInScalars: ReadonlyMap<string, ScalarDefinition> = new Map(
  [IntScalar, FloatScalar, StringScalar, BooleanScalar, IDScalar].map((type) => [type.name, type])
)

export { BooleanScalar as Boolean, FloatScalar as Float, IDScalar as ID, IntScalar as Int, StringScalar as String }
