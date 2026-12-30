import type { Schema, Types } from "effect"
import type { Arguments, DecodedArguments, Field, RecordServices } from "./Field.ts"
import {
  type accepts,
  type ArgumentDefinition,
  type decodesTo,
  type DefaultDefinition,
  definition,
  type EnumDefinition,
  type FieldDeclarations,
  type InputDefinition,
  type InputObjectDefinition,
  type InputOutputDefinition,
  type Literal,
  type needs,
  type NullableDefinition,
  type NullableInputDefinition,
  type NullableInputOutputDefinition,
  type ObjectDefinition,
  type OutputDefinition,
  type ScalarDefinition
} from "./internal/definition.ts"
import { enumDefinition } from "./internal/enums.ts"
import * as scalars from "./internal/scalars.ts"

export type { Literal }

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

/** An input type that also accepts `null`. Pass it to `nonNull` to forbid that. */
export interface NullableInputType<out A> extends InputType<A | null> {
  readonly [definition]: NullableInputDefinition
}

/** An object that a client sends. Resolvers receive it as `A`. */
export interface InputObjectType<out A> extends NullableInputType<A> {
  readonly [definition]: InputObjectDefinition
}

/** A type for output and for arguments, because it has no object type and no input object in it. */
export interface InputOutputType<in out A> extends OutputType<A>, InputType<A> {
  readonly [accepts]?: (value: A) => void
  readonly [definition]: InputOutputDefinition
}

/** Such a type that also accepts `null`. Pass it to `nonNull` to forbid that. */
export interface NullableInputOutputType<in out A> extends NullableType<A>, NullableInputType<A>, InputOutputType<A | null> {
  readonly [accepts]?: (value: A | null) => void
  readonly [definition]: NullableInputOutputDefinition
}

/** A single value, without a list around it. */
export interface ScalarType<in out A> extends NullableInputOutputType<A> {
  readonly [definition]: ScalarDefinition
}

/** One of a fixed set of values. Clients see their names, and resolvers see values of `A`. */
export interface EnumType<in out A> extends NullableInputOutputType<A> {
  readonly [definition]: EnumDefinition
}

/** An object type that selects from domain values of `A`. */
export interface ObjectType<in A, out R = never> extends NullableType<A, R> {
  readonly [definition]: ObjectDefinition<R>
}

const scalarType = <A>(built: scalars.TypedScalar<A>): ScalarType<A> => ({ [definition]: built })

/** The built-in `String` type. */
const StringScalar = scalarType(scalars.String)

/** The built-in `ID` type. An argument may be a string or an integer, and decodes to a string. */
const IDScalar = scalarType(scalars.ID)

/** The built-in `Int` type: a whole number of 32 bits, including the sign. */
const IntScalar = scalarType(scalars.Int)

/** The built-in `Float` type. It has no `NaN` and no infinity. An argument may be written as an integer. */
const FloatScalar = scalarType(scalars.Float)

/** The built-in `Boolean` type. */
const BooleanScalar = scalarType(scalars.Boolean)

export { BooleanScalar as Boolean, FloatScalar as Float, IDScalar as ID, IntScalar as Int, StringScalar as String }

/** How a custom scalar converts its values. */
export interface ScalarOptions<A, E extends Schema.Json> {
  /**
   * Decodes what a client sends as JSON, and encodes what a resolver returns.
   * It may not need services, because a schema is checked before there is a
   * request that could provide them.
   */
  readonly codec: Schema.Codec<A, E>
  /**
   * What the codec decodes for a value that is written in a document, or
   * undefined when it does not fit. Without this function, that is the JSON
   * that the value looks like, and an enum value or an integer that a
   * JavaScript number may not have exactly does not fit.
   *
   * A variable inside a list or an object is a `Variable` with what the client
   * sent, or the literal of its default when the client sent nothing.
   */
  readonly literal?: (literal: Literal) => NoInfer<E> | undefined
}

/**
 * A scalar of your own. Resolvers and arguments have values of `A`, and clients
 * see what `codec` encodes. A value that the codec refuses is an error of the
 * request when a client sent it, and a masked error of the field when a
 * resolver returned it. A literal with a variable inside is only complete when
 * the operation runs, and is an error of the field when the codec refuses it.
 */
export const scalar = <A, E extends Schema.Json>(name: string, options: ScalarOptions<A, E>): ScalarType<A> =>
  scalarType(scalars.customScalar(name, options.codec, options.literal))

/** The values of a record. For a union of records it has those of every member, and `V[keyof V]` only has what they share. */
type ValueOf<V> = V extends unknown ? V[keyof V] : never

/**
 * An enum. Its keys are the names that clients see, and its values are what
 * resolvers return and receive. Two names cannot have the same value.
 *
 * Write the record in the call. The README says why, under "Write records in
 * the call".
 */
const enumType = <const V extends Readonly<Record<string, string | number | boolean>>>(name: string, values: V): EnumType<ValueOf<V>> => ({
  [definition]: enumDefinition(name, values)
})

export { enumType as enum }

// Code without types can leave out a type. These functions accept that, so that
// `compile` can report it with its place.

/** Forbids `null`. A resolver then has to return a value, and an argument has to be given unless it has a default. */
export function nonNull<A>(type: NullableInputOutputType<A>): InputOutputType<NonNullable<A>>
export function nonNull<A>(type: NullableInputType<A>): InputType<NonNullable<A>>
export function nonNull<A, R>(type: NullableType<A, R>): OutputType<NonNullable<A>, R>
export function nonNull(type: { readonly [definition]: NullableInputDefinition | NullableDefinition<unknown> }): { readonly [definition]: InputOutputDefinition } {
  // The signatures above say whether the result is for output, for input or for both.
  return { [definition]: { kind: "NonNull", inner: type?.[definition] as NullableInputOutputDefinition } }
}

/**
 * A list of `item`. Whether the list and its items may be `null` is decided
 * separately, with `nonNull`. As an argument, a value that is not a list
 * becomes a list of one item.
 */
export function list<A>(item: InputOutputType<A>): NullableInputOutputType<ReadonlyArray<A>>
export function list<A>(item: InputType<A>): NullableInputType<ReadonlyArray<A>>
export function list<A, R>(item: OutputType<A, R>): NullableType<ReadonlyArray<A>, R>
export function list(item: { readonly [definition]: InputDefinition | OutputDefinition<unknown> }): { readonly [definition]: NullableInputOutputDefinition } {
  return { [definition]: { kind: "List", item: item?.[definition] as InputOutputDefinition } }
}

/**
 * Gives an argument, or a field of an input object, a value for when a client
 * leaves it out, so a resolver always receives it. An explicit `null` is not
 * left out: it stays `null` when `type` allows that, and is an error otherwise.
 *
 * Write `value` as the resolver receives it. Compilation copies and checks it,
 * and refuses one that is written with more than 100,000 parts or 10,000
 * levels. The value of a scalar is one part, whatever it contains. A resolver should not change
 * what it receives, because equal parts of one default can be the same object.
 */
export const withDefault = <A>(type: InputType<A>, value: NoInfer<A>): DefaultedType<A> => ({
  [definition]: { kind: "Default", type: type?.[definition], value }
})

/**
 * An input object, for arguments and for fields of other input objects. A
 * resolver receives it like it receives arguments: a field that a client leaves
 * out has no key, unless it has a default.
 *
 * Pass a function that returns the fields to refer to a type that is declared
 * later, or to the type itself. TypeScript cannot infer such a type from
 * itself, so annotate its constant with `InputObjectType<Value>`.
 *
 * Write the fields in the call. The README says why, under "Write records in
 * the call".
 */
export const input = <F extends Arguments>(name: string, fields: F | (() => F)): InputObjectType<DecodedArguments<F>> => ({
  [definition]: { kind: "InputObject", name, isOneOf: false, fields: () => typeof fields === "function" ? fields() : fields }
})

/** The value of a field that is given. TypeScript lets a record have an optional field, which the type then may not have. */
type Given<T> = NonNullable<T> extends ArgumentType<infer A> ? NonNullable<A> : never

/** What a resolver receives for a OneOf input object: an object with one of the fields, which is never `null`. */
export type DecodedOneOf<F extends Arguments> = F extends unknown ? {
  // Without a known name, any of the fields can be the one that is absent.
  [K in keyof F & string]-?: {} extends Record<K, unknown> ? { readonly [P in K]?: Given<F[K]> } : Types.Simplify<
    & { readonly [P in K]: Given<F[K]> }
    & { readonly [P in Exclude<keyof F & string, K>]?: never }
  >
}[keyof F & string] : never

/**
 * An input object of which a client gives exactly one field. No field can be
 * `nonNull` or have a default, and the one that is given cannot be `null`.
 *
 * Write the fields in the call. The README says why, under "Write records in
 * the call".
 */
export const oneOf = <F extends Readonly<Record<string, NullableInputType<unknown>>>>(
  name: string,
  fields: F | (() => F)
): InputObjectType<DecodedOneOf<F>> => ({
  [definition]: { kind: "InputObject", name, isOneOf: true, fields: () => typeof fields === "function" ? fields() : fields }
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
