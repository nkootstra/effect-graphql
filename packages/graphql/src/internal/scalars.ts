import { Array as Arr, Cause, Effect, Predicate, Schema, SchemaTransformation, String as Text } from "effect"
import type { decodesTo, Literal, ScalarDefinition } from "./definition.ts"
import type { ValueNode } from "./language/ast.ts"
import { writtenIn } from "./literal.ts"

/** Remembers the type of the values that the codec decodes to. */
export interface TypedScalar<out A> extends ScalarDefinition {
  readonly [decodesTo]?: A
}

/**
 * The members of a type that reads a literal as the value that a client could
 * also send in a variable. `inputOf` gives undefined for a literal that does not
 * fit, and `decode` accepts everything else that it gives.
 */
export const readsLiterals = (inputOf: (literal: Literal | ValueNode) => unknown, decode: ScalarDefinition["decode"]) => ({
  decode,
  decodeLiteral: (literal: Literal) => decode(inputOf(literal)),
  acceptsLiteral: (literal: ValueNode) => inputOf(literal) !== undefined
})

const builtIn = <A>(
  name: string,
  codec: Schema.Codec<A, string | number | boolean>,
  inputOf: (literal: Literal | ValueNode) => unknown
): TypedScalar<A> => ({
  kind: "Scalar",
  name,
  encode: Schema.encodeUnknownEffect(codec),
  ...readsLiterals(inputOf, Schema.decodeUnknownEffect(codec))
})

/** GraphQL text is valid Unicode, so half of a surrogate pair is refused. */
const UnicodeString = Schema.String.check(Schema.makeFilter(Text.isWellFormed))
const Int32 = Schema.Int.check(Schema.isBetween({ minimum: -(2 ** 31), maximum: 2 ** 31 - 1 }))

const isInt32 = Schema.is(Int32)
const isFinite = Schema.is(Schema.Finite)
const isJson = Schema.is(Schema.Json)

const StringScalar = builtIn("String", UnicodeString, (literal) => literal.kind === "String" ? literal.text : undefined)

const IDScalar = builtIn(
  "ID",
  Schema.Union([UnicodeString, Schema.Int]).pipe(
    Schema.decodeTo(UnicodeString, SchemaTransformation.transform({ decode: (id) => `${id}`, encode: (id) => id }))
  ),
  // Keeps the text of an integer, which a JavaScript number could round.
  (literal) => literal.kind === "String" || literal.kind === "Int" ? literal.text : undefined
)

const numberOf = (literal: Literal | ValueNode, accepts: (value: number) => boolean): number | undefined => {
  if (literal.kind !== "Int" && literal.kind !== "Float") return undefined
  const value = Number(literal.text)
  // Reading rounds to the nearest double, which most decimals need, 0.1 among them. A number that
  // is too large or too close to zero for any double would lose its value, and is refused.
  const isLost = value === 0 && /^[-0.]*[1-9]/.test(literal.text)
  return accepts(value) && !isLost ? value : undefined
}

const IntScalar = builtIn("Int", Int32, (literal) => literal.kind === "Int" ? numberOf(literal, isInt32) : undefined)
const FloatScalar = builtIn("Float", Schema.Finite, (literal) => numberOf(literal, isFinite))
const BooleanScalar = builtIn("Boolean", Schema.Boolean, (literal) => literal.kind === "Boolean" ? literal.value : undefined)

/** The scalars that every schema has, also when none of its fields uses them. */
export const builtInScalars: ReadonlyMap<string, ScalarDefinition> = new Map(
  [IntScalar, FloatScalar, StringScalar, BooleanScalar, IDScalar].map((type) => [type.name, type])
)

export { BooleanScalar as Boolean, FloatScalar as Float, IDScalar as ID, IntScalar as Int, StringScalar as String }

/**
 * A copy that has plain objects and arrays only, so that a change to one of the
 * two does not reach the other. It does not call itself, because JSON can be
 * deeper than calls can be.
 */
export const copyJson = <A>(json: A): A => {
  const root = { json }
  const copies: Array<object> = [root]
  // The loop also visits the copies that are added during it.
  for (const copy of copies) {
    for (const [key, part] of Object.entries<unknown>({ ...copy })) {
      if (!Predicate.isObjectOrArray(part)) continue
      const own = Arr.isArray(part) ? Array.from({ length: part.length }, (_, index): unknown => part[index]) : Object.fromEntries(Object.entries(part))
      Reflect.set(copy, key, own)
      copies.push(own)
    }
  }
  return root.json
}

/** The JSON of literals with parts. Every use of a variable with a default has the same literal, which is read once. */
const known = new WeakMap<Literal, unknown>()

/** The JSON that a literal looks like. An enum value looks like none, and neither does an integer that a JavaScript number would round. */
const jsonOf = (literal: Literal): unknown => {
  if (literal.kind !== "List" && literal.kind !== "Object") return readJson(literal)
  if (!known.has(literal)) known.set(literal, readJson(literal))
  return known.get(literal)
}
const readJson = (literal: Literal): unknown => {
  switch (literal.kind) {
    case "Null":
      return null
    case "Boolean":
      return literal.value
    case "String":
      return literal.text
    case "Int":
      return numberOf(literal, Number.isSafeInteger)
    case "Float":
      return numberOf(literal, isFinite)
    case "Enum":
      return undefined
    case "Variable":
      // The codec checks it. Doing that here as well would read a large variable again for each use.
      return literal.value
    case "List": {
      const items: Array<unknown> = []
      for (const item of literal.items) {
        const json = jsonOf(item)
        if (json === undefined) return undefined
        items.push(json)
      }
      return items
    }
    case "Object": {
      const fields: Array<readonly [string, unknown]> = []
      for (const { name, value } of literal.fields) {
        const json = jsonOf(value)
        if (json === undefined) return undefined
        fields.push([name, json])
      }
      return Object.fromEntries(fields)
    }
  }
}

/**
 * A scalar that the application defines. Its code can fail in any way, and none
 * may end the request: each means that the value does not fit. An interruption
 * in the cause starts in that code, because Effect does not run handlers of an
 * interrupted fiber.
 */
export const customScalar = <A, E extends Schema.Json>(
  name: string,
  codec: Schema.Codec<A, E>,
  inputOf: (literal: Literal) => unknown = jsonOf
): TypedScalar<A> => {
  // The client only learns that the value is wrong, so the log is the place to find a mistake in the codec.
  const refuse = (cause: Cause.Cause<unknown>) =>
    Effect.andThen(
      cause.reasons.every(Cause.isFailReason) ? Effect.void : Effect.logError(`The scalar ${name} failed to read a value`, cause),
      Effect.fail(cause)
    )
  const encode = Schema.encodeUnknownEffect(codec)
  const decode = (input: unknown) =>
    Effect.filterOrFail(Schema.decodeUnknownEffect(codec)(input), (value) => value !== null && value !== undefined, () => "The codec returned no value")
  return {
    kind: "Scalar",
    name,
    encode: (value) =>
      Effect.suspend(() => encode(value)).pipe(
        // Whether there is a value is not up to a scalar. The same holds for `decode`.
        Effect.filterOrFail((json): json is E => json !== null && isJson(json), () => "The codec did not return JSON"),
        // An object can have a hidden `toJSON`, which would replace what was checked.
        Effect.map(copyJson),
        Effect.sandbox
      ),
    decode: (input) => Effect.catchCause(Effect.suspend(() => decode(input)), refuse),
    ...(inputOf === jsonOf ? { mayAccept: (literal: ValueNode) => jsonOf(writtenIn(literal)) !== undefined } : {}),
    decodeLiteral: (literal) =>
      Effect.suspend((): Effect.Effect<unknown, unknown> => {
        const input = inputOf(literal)
        return input === undefined ? Effect.fail("The literal does not fit") : decode(input)
      }).pipe(Effect.catchCause(refuse))
  }
}
