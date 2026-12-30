import type { Schema } from "effect"
import type { Field, RecordServices } from "./Field.ts"
import {
  type accepts,
  type ArgumentDefinition,
  type decodesTo,
  type DefaultDefinition,
  definition,
  type EnumDefinition,
  type FieldDeclarations,
  type InputDefinition,
  type Literal,
  type needs,
  type NullableDefinition,
  type NullableInputDefinition,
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
   * JavaScript number would round does not fit.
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
 * Write the record in the call. TypeScript lets a record from elsewhere have
 * more entries than its type says, and clients could use those too.
 */
const enumType = <const V extends Readonly<Record<string, string | number | boolean>>>(name: string, values: V): EnumType<ValueOf<V>> => ({
  [definition]: enumDefinition(name, values)
})

export { enumType as enum }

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
