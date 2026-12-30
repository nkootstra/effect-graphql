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

export const isPlain = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value) as unknown
  // The prototype of a plain object has none itself, also in another realm.
  return prototype === null || (Object.getPrototypeOf(prototype) as unknown) === null
}

/**
 * A copy with arrays and plain objects of its own, so that a change to one of
 * the two does not reach the other. An object of another kind becomes undefined,
 * which is no JSON: such an object can look like a plain one when it is read
 * again. It does not call itself, because JSON can be deeper than calls can be,
 * and it copies a part once that is in more than one place.
 */
export const copyJson = (json: unknown): unknown => {
  const root = { json }
  const copies = new Map<object, object>([[root, root]])
  // A Map also visits the copies that are added during the loop.
  for (const copy of copies.values()) {
    // The copy says what there is to visit. The original can hide an item, or have a `keys` of its own.
    for (const key of Object.keys(copy)) {
      const part = Reflect.get(copy, key) as unknown
      if (!Predicate.isObjectOrArray(part)) continue
      const known = copies.get(part)
      const own = known ?? (Arr.isArray(part) ? Array.from({ length: part.length }, (_, index): unknown => part[index]) : isPlain(part) ? Object.fromEntries(Object.entries(part)) : undefined)
      if (known === undefined && own !== undefined) copies.set(part, own)
      Reflect.set(copy, key, own)
    }
  }
  return root.json
}

/** How many values a text counts for. Reading a long one takes time too, and a query can write one text for very many objects. */
export const sizeOfText = (text: string): number => 1 + Math.floor(text.length / 1_000)

/** How much the name of a field adds to its value. */
export const sizeOfName = (name: string): number => sizeOfText(name) - 1

/** How many values JSON has, counting a part once that is in more than one place. */
export const sizeOf = (json: unknown): number => {
  let size = 0
  const parts = new Set<object>()
  const visit = (value: unknown) => {
    size += typeof value === "string" ? sizeOfText(value) : 1
    if (Predicate.isObjectOrArray(value) && (Arr.isArray(value) || isPlain(value))) parts.add(value)
  }
  visit(json)
  // A Set also visits the parts that are added during the loop.
  for (const part of parts) {
    // A codec reads each item of a list, also one that listing the keys does not find. A list can be longer than what it has.
    for (const key of Arr.isArray(part) ? Object.getOwnPropertyNames(part) : Object.keys(part)) {
      if (key === "length" && Arr.isArray(part)) continue
      size += sizeOfName(key)
      visit(Reflect.get(part, key) as unknown)
    }
  }
  return size
}

/** The JSON of literals. Every use of a variable with a default has the same literal, which is read once. */
const known = new WeakMap<Literal, unknown>()

/** The JSON that a literal looks like. An enum value looks like none, and neither does an integer that a JavaScript number would round. */
const jsonOf = (literal: Literal): unknown => {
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
        // The check is for what the response has. Reading a value again could give something else.
        Effect.map(copyJson),
        // Whether there is a value is not up to a scalar. The same holds for `decode`.
        Effect.filterOrFail((json): json is E => json !== null && isJson(json), () => "The codec did not return JSON"),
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
