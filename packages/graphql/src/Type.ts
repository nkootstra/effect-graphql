import { Schema, SchemaTransformation, String as Text } from "effect"
import type { Field, RecordServices } from "./Field.ts"
import {
  type accepts,
  type decodesTo,
  definition,
  type FieldDeclarations,
  type InputDefinition,
  type needs,
  type NonNullDefinition,
  type NullableDefinition,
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

/** The type of an argument that decodes to `A`. The argument is optional when `A` includes `null`. */
export interface InputType<out A> {
  /** Not a function, so that a type that is only known as an input type is not an output type. */
  readonly [accepts]?: unknown
  readonly [decodesTo]?: A
  readonly [definition]: InputDefinition
}

/** A leaf, for output and for arguments. */
export interface ScalarType<in out A> extends NullableType<A>, InputType<A | null> {
  readonly [accepts]?: (value: A | null) => void
  readonly [definition]: ScalarDefinition
}

/** A scalar that is never `null`, for output and for arguments. */
export interface NonNullScalarType<in out A> extends OutputType<A>, InputType<A> {
  readonly [accepts]?: (value: A) => void
  readonly [definition]: NonNullDefinition<ScalarDefinition>
}

/** An object type that selects from domain values of `A`. */
export interface ObjectType<in A, out R = never> extends NullableType<A, R> {
  readonly [definition]: ObjectDefinition<R>
}

const scalar = <A>(name: string, codec: Schema.Codec<A, string | number>): ScalarType<A> => ({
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

export { IDScalar as ID, StringScalar as String }

/** Forbids `null`. A resolver then has to return a value, and an argument has to be given. */
export function nonNull<A>(type: ScalarType<A>): NonNullScalarType<NonNullable<A>>
export function nonNull<A, R>(type: NullableType<A, R>): OutputType<NonNullable<A>, R>
export function nonNull<A, R>(type: NullableType<A, R>): OutputType<NonNullable<A>, R> {
  return { [definition]: { kind: "NonNull", inner: type[definition] } }
}

/** A list of `item`. Whether the list and its items may be `null` is decided separately, with `nonNull`. */
export const list = <A, R>(item: OutputType<A, R>): NullableType<ReadonlyArray<A>, R> => ({
  [definition]: { kind: "List", item: item[definition] }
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
