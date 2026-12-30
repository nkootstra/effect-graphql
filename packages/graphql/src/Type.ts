import { Schema, SchemaTransformation, String as Text } from "effect"
import type { Field, RecordServices } from "./Field.ts"
import {
  type accepts,
  type ArgumentDefinition,
  type decodesTo,
  type DefaultDefinition,
  definition,
  type FieldDeclarations,
  type InputDefinition,
  type needs,
  type NullableDefinition,
  type NullableInputDefinition,
  type ObjectDefinition,
  type OutputDefinition,
  type ScalarDefinition
} from "./internal/definition.ts"

/** A type that completes values of `A`. `R` is the union of the services that the fields below it need. */
export interface OutputType<in A, out R = never> {
  readonly [accepts]?: (value: A) => void
  readonly [needs]?: () => R
  readonly [definition]: OutputDefinition<R>
}

/** An output type that also completes `null`. Pass it to `nonNull` to forbid that. */
export interface NullableType<in A, out R = never> extends OutputType<A | null, R> {
  readonly [definition]: NullableDefinition<R>
}

/** What a field declares for an argument that decodes to `A`: an input type, with or without a default. */
export interface ArgumentType<out A> {
  /** Not a function, so that a type that is only known as an input type is not an output type. */
  readonly [accepts]?: unknown
  readonly [decodesTo]?: A
  readonly [definition]: ArgumentDefinition
}

/** The type of an argument that decodes to `A`. The argument is optional when `A` includes `null`. */
export interface InputType<out A> extends ArgumentType<A> {
  readonly [definition]: InputDefinition
}

/** An argument that has a value when a client leaves it out. */
export interface DefaultedType<out A> extends ArgumentType<A> {
  readonly [definition]: DefaultDefinition
}

/** A type for output and for arguments, because it has no object type in it. */
export interface InputOutputType<in out A> extends OutputType<A>, InputType<A> {
  readonly [accepts]?: (value: A) => void
  readonly [definition]: InputDefinition
}

/** Such a type that also accepts `null`. Pass it to `nonNull` to forbid that. */
export interface NullableInputOutputType<in out A> extends NullableType<A>, InputOutputType<A | null> {
  readonly [accepts]?: (value: A | null) => void
  readonly [definition]: NullableInputDefinition
}

/** A single value, without a list around it. */
export interface ScalarType<in out A> extends NullableInputOutputType<A> {
  readonly [definition]: ScalarDefinition
}

/** An object type that selects from domain values of `A`. */
export interface ObjectType<in A, out R = never> extends NullableType<A, R> {
  readonly [definition]: ObjectDefinition<R>
}

const scalar = <A>(name: string, codec: Schema.Codec<A, string | number | boolean>): ScalarType<A> => ({
  [definition]: {
    kind: "Scalar",
    name,
    encode: Schema.encodeUnknownEffect(codec),
    decode: Schema.decodeUnknownEffect(codec)
  }
})

/** GraphQL text is valid Unicode, so half of a surrogate pair is refused. */
const UnicodeString = Schema.String.check(Schema.makeFilter(Text.isWellFormed))

/** The built-in `String` type. */
const StringScalar = scalar("String", UnicodeString)

/** The built-in `ID` type. An argument may be a string or an integer, and decodes to a string. */
const IDScalar = scalar(
  "ID",
  Schema.Union([UnicodeString, Schema.Int]).pipe(
    Schema.decodeTo(UnicodeString, SchemaTransformation.transform({ decode: (id) => `${id}`, encode: (id) => id }))
  )
)

/** The built-in `Int` type: a whole number of 32 bits, including the sign. */
const IntScalar = scalar("Int", Schema.Int.check(Schema.isBetween({ minimum: -(2 ** 31), maximum: 2 ** 31 - 1 })))

/** The built-in `Float` type. It has no `NaN` and no infinity. An argument may be written as an integer. */
const FloatScalar = scalar("Float", Schema.Finite)

/** The built-in `Boolean` type. */
const BooleanScalar = scalar("Boolean", Schema.Boolean)

export { BooleanScalar as Boolean, FloatScalar as Float, IDScalar as ID, IntScalar as Int, StringScalar as String }

// Code without types can leave out a type. These functions accept that, so that
// `compile` can report it with its place.

/** Forbids `null`. A resolver then has to return a value, and an argument has to be given unless it has a default. */
export function nonNull<A>(type: NullableInputOutputType<A>): InputOutputType<NonNullable<A>>
export function nonNull<A, R>(type: NullableType<A, R>): OutputType<NonNullable<A>, R>
export function nonNull<A, R>(type: NullableType<A, R>): OutputType<NonNullable<A>, R> {
  return { [definition]: { kind: "NonNull", inner: type?.[definition] } }
}

/**
 * A list of `item`. Whether the list and its items may be `null` is decided
 * separately, with `nonNull`. As an argument, a value that is not a list
 * becomes a list of one item.
 */
export function list<A>(item: InputOutputType<A>): NullableInputOutputType<ReadonlyArray<A>>
export function list<A, R>(item: OutputType<A, R>): NullableType<ReadonlyArray<A>, R>
export function list<A, R>(item: OutputType<A, R>): NullableType<ReadonlyArray<A>, R> {
  return { [definition]: { kind: "List", item: item?.[definition] } }
}

/**
 * Gives an argument a value for when a client leaves it out, so a resolver
 * always receives it. An explicit `null` is not left out: it stays `null` when
 * `type` allows that, and is an error otherwise.
 *
 * Write `value` as the resolver receives it. Compilation copies and checks it.
 */
export const withDefault = <A>(type: InputType<A>, value: NoInfer<A>): DefaultedType<A> => ({
  [definition]: { kind: "Default", type: type?.[definition], value }
})

type Fields<A> = Readonly<Record<string, Field<A, unknown>>>

/** `F` needs every service that any of the fields needs, which TypeScript cannot conclude for a generic `F`. */
export const declareFields = <F extends Fields<never>>(fields: F) => fields as FieldDeclarations<RecordServices<F>>

/**
 * An object type over the values that `domain` describes. Clients see only the
 * fields listed here, also when the domain has more. `domain` gives resolvers
 * the type of their parent; it does not decode or encode values.
 *
 * Pass a function that returns the fields to refer to a type that is declared
 * later, or to the type itself. TypeScript cannot infer such a type from
 * itself, so annotate its constant with `ObjectType<Domain, Services>`.
 */
export const object: <A, F extends Fields<A>>(
  name: string,
  domain: Schema.Schema<A>,
  fields: F | (() => F)
) => ObjectType<A, RecordServices<F>> = (name, _domain, fields) => ({
  [definition]: { kind: "Object", name, fields: () => declareFields(typeof fields === "function" ? fields() : fields) }
})
