import type { Schema, Types } from "effect"
import { type Annotations, annotationsOf, type DeprecableAnnotations } from "./Directive.ts"
import type { Arguments, DecodedArguments, Field, FieldShape, RecordServices, Signature } from "./Field.ts"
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
  type InstanceDefinition,
  type InterfaceDefinition,
  type Literal,
  type names,
  type needs,
  type NullableDefinition,
  type NullableInputDefinition,
  type NullableInputOutputDefinition,
  type NullablePlaceDefinition,
  type ObjectDefinition,
  type PlaceDefinition,
  type OutputDefinition,
  type ScalarDefinition,
  type shape,
  type SignatureDeclarations,
  type signature,
  type signatures,
  type UnionDefinition
} from "./internal/definition.ts"
import { enumDefinition } from "./internal/enums.ts"
import * as scalars from "./internal/scalars.ts"

export type { Literal }

/**
 * A type that completes values of `A`. `R` is the union of the services that
 * the fields below it need. `Shape` tells which types can stand in for others
 * where an interface is implemented.
 */
export interface OutputType<in A, out R = never, out Shape = unknown> {
  readonly [shape]?: Shape
  readonly [accepts]?: (value: A) => void
  readonly [needs]?: () => R
  readonly [definition]: OutputDefinition<R>
}

/** An output type that also completes `null`. Pass it to `nonNull` to forbid that. */
export interface NullableType<in A, out R = never, out Shape = unknown> extends OutputType<A | null, R, Shape | null> {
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

/** An argument that may be `null`, with or without annotations. */
export interface NullableArgumentType<out A> extends ArgumentType<A | null> {
  readonly [definition]: NullablePlaceDefinition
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
export interface InputOutputType<in out A> extends OutputType<A, never, A>, InputType<A> {
  readonly [accepts]?: (value: A) => void
  readonly [definition]: InputOutputDefinition
}

/** Such a type that also accepts `null`. Pass it to `nonNull` to forbid that. */
export interface NullableInputOutputType<in out A> extends NullableType<A, never, A>, NullableInputType<A>, InputOutputType<A | null> {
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

/** Something with these names is also something with fewer of them. */
export type Named<Names extends string> = { readonly [Name in Names]: true }

/**
 * An object type that selects from domain values of `A`. `Names` has its name
 * and those of the interfaces that it implements. A type that you annotate
 * needs them to be used with `as`, or where an interface or a union is
 * expected: `ObjectType<User, Services, "User" | "Node">`.
 */
export interface ObjectType<in A, out R = never, in Names extends string = never> extends NullableType<A, R, Named<Names>> {
  readonly [names]?: (names: Names) => void
  readonly [definition]: ObjectDefinition<R>
}

/** A value with its object type, which `as` makes. An interface or a union accepts it when it has the name of that type. */
export interface Instance<in Names extends string> {
  readonly [names]?: (names: Names) => void
  readonly [definition]: InstanceDefinition
}

/**
 * An interface. `Names` has its name and those of the interfaces that it
 * implements, and `Signatures` has its fields. Without `Signatures`, only
 * `compile` checks the fields of the types that implement it.
 */
export interface InterfaceType<in out Names extends string, out R = never, out Signatures = {}> extends NullableType<Instance<Names>, R, Named<Names>> {
  readonly [names]?: (names: Names) => void
  readonly [signatures]?: Signatures
  readonly [definition]: InterfaceDefinition<R>
}

/** A union of object types. It completes instances of its members. */
export interface UnionType<in A, out R = never, out Shape = unknown> extends NullableType<A, R, Shape> {
  readonly [definition]: UnionDefinition<R>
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
export interface ScalarOptions<A, E extends Schema.Json> extends Annotations<"SCALAR"> {
  /** The URL of a text that says what the values are, for clients and tools. */
  readonly specifiedBy?: string | undefined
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
  readonly literal?: ((literal: Literal) => NoInfer<E> | undefined) | undefined
}

/**
 * A scalar of your own. Resolvers and arguments have values of `A`, and clients
 * see what `codec` encodes. A value that the codec refuses is an error of the
 * request when a client sent it, and a masked error of the field when a
 * resolver returned it. A literal with a variable inside is only complete when
 * the operation runs, and is an error of the field when the codec refuses it.
 */
export const scalar = <A, E extends Schema.Json>(name: string, options: ScalarOptions<A, E>): ScalarType<A> =>
  scalarType({
    ...scalars.customScalar(name, options.codec, options.literal),
    ...(options.specifiedBy === undefined ? {} : { specifiedBy: options.specifiedBy }),
    ...annotationsOf(options)
  })

export interface EnumOptions<Name extends string> extends Annotations<"ENUM"> {
  /** What clients can read about each value. */
  readonly values?: { readonly [K in Name]?: DeprecableAnnotations<"ENUM_VALUE"> | undefined } | undefined
}

/** The values of a record. For a union of records it has those of every member, and `V[keyof V]` only has what they share. */
type ValueOf<V> = V extends unknown ? V[keyof V] : never

/**
 * An enum. Its keys are the names that clients see, and its values are what
 * resolvers return and receive. Two names cannot have the same value.
 *
 * Write the record in the call. [The documentation](https://github.com/nkootstra/effect-graphql/blob/main/docs/schema.md#write-records-in-the-call)
 * says why.
 */
const enumType = <const V extends Readonly<Record<string, string | number | boolean>>>(
  name: string,
  values: V,
  options: EnumOptions<keyof V & string> = {}
): EnumType<ValueOf<V>> => ({
  [definition]: {
    ...enumDefinition(name, values),
    valueAnnotations: new Map(Object.entries<DeprecableAnnotations<"ENUM_VALUE"> | undefined>(options.values ?? {}).flatMap(([key, value]) => {
      const { annotations } = annotationsOf(value)
      return annotations === undefined ? [] : [[key, annotations] as const]
    })),
    ...annotationsOf(options)
  }
})

export { enumType as enum }

// Code without types can leave out a type. These functions accept that, so that
// `compile` can report it with its place.

/** Forbids `null`. A resolver then has to return a value, and an argument has to be given unless it has a default. */
export function nonNull<A>(type: NullableInputOutputType<A>): InputOutputType<NonNullable<A>>
export function nonNull<A>(type: NullableInputType<A>): InputType<NonNullable<A>>
export function nonNull<A, R, S = unknown>(type: NullableType<A, R, S>): OutputType<NonNullable<A>, R, NonNullable<S>>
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
export function list<A, R, S = unknown>(item: OutputType<A, R, S>): NullableType<ReadonlyArray<A>, R, ReadonlyArray<S>>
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
  [definition]: { kind: "Place", type: type?.[definition], default: { value } }
})

/**
 * Describes or deprecates an argument, or a field of an input object. Give it a
 * default first: `annotate(withDefault(type, value), { ... })`. One that a
 * client has to give cannot be deprecated.
 */
export function annotate<A>(type: DefaultedType<A>, annotations: DeprecableAnnotations<"ARGUMENT_DEFINITION"> | DeprecableAnnotations<"INPUT_FIELD_DEFINITION">): DefaultedType<A>
export function annotate<A>(type: NullableInputType<A>, annotations: DeprecableAnnotations<"ARGUMENT_DEFINITION"> | DeprecableAnnotations<"INPUT_FIELD_DEFINITION">): NullableArgumentType<A>
export function annotate<A>(type: InputType<A>, annotations: DeprecableAnnotations<"ARGUMENT_DEFINITION"> | DeprecableAnnotations<"INPUT_FIELD_DEFINITION">): ArgumentType<A>
export function annotate(
  type: { readonly [definition]: ArgumentDefinition },
  annotations: DeprecableAnnotations<"ARGUMENT_DEFINITION"> | DeprecableAnnotations<"INPUT_FIELD_DEFINITION">
): { readonly [definition]: DefaultDefinition & PlaceDefinition<NullableInputDefinition> } {
  const declared = type?.[definition]
  // The signatures above say whether there is a default.
  return { [definition]: { ...(declared?.kind === "Place" ? declared : { kind: "Place", type: declared }), ...annotationsOf(annotations) } as DefaultDefinition & PlaceDefinition<NullableInputDefinition> }
}

/**
 * An input object, for arguments and for fields of other input objects. A
 * resolver receives it like it receives arguments: a field that a client leaves
 * out has no key, unless it has a default.
 *
 * Pass a function that returns the fields to refer to a type that is declared
 * later, or to the type itself. TypeScript cannot infer such a type from
 * itself, so annotate its constant with `InputObjectType<Value>`.
 *
 * Write the fields in the call. [The documentation](https://github.com/nkootstra/effect-graphql/blob/main/docs/schema.md#write-records-in-the-call)
 * says why.
 */
export const input = <F extends Arguments>(name: string, fields: F | (() => F), options?: Annotations<"INPUT_OBJECT">): InputObjectType<DecodedArguments<F>> => ({
  [definition]: { kind: "InputObject", name, isOneOf: false, fields: () => typeof fields === "function" ? fields() : fields, ...annotationsOf(options) }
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
 * Write the fields in the call. [The documentation](https://github.com/nkootstra/effect-graphql/blob/main/docs/schema.md#write-records-in-the-call)
 * says why.
 */
export const oneOf = <F extends Readonly<Record<string, NullableArgumentType<unknown>>>>(
  name: string,
  fields: F | (() => F),
  options?: Annotations<"INPUT_OBJECT">
): InputObjectType<DecodedOneOf<F>> => ({
  [definition]: { kind: "InputObject", name, isOneOf: true, fields: () => typeof fields === "function" ? fields() : fields, ...annotationsOf(options) }
})

type Fields<A> = Readonly<Record<string, Field<A, unknown>>>

/** `F` needs every service that any of the fields needs, which TypeScript cannot conclude for a generic `F`. */
export const declareFields = <F extends Fields<never>>(fields: F) => fields as FieldDeclarations<RecordServices<F>>

type Interfaces = ReadonlyArray<OutputType<never, unknown> & { readonly [definition]: InterfaceDefinition<unknown> }>
type IsUnion<T, All = T> = true extends (T extends unknown ? [All] extends [T] ? false : true : never) ? true : false
/** Leaves out a name that TypeScript does not know, or only a part of, because other names would fit it. */
type Known<Name extends string> = Name extends unknown ? {} extends Readonly<Record<Name, true>> ? never : Name : never
/** The name of one type. When it can be one of several, there is none that the type surely has. */
type OwnName<Name extends string> = IsUnion<Name> extends true ? never : Known<Name>
/** Beside the names of its interfaces, an object has this for a name that TypeScript does not know. No type can have it as its name. */
type Unnamed = ""
type ObjectNames<Name extends string, Others extends string> = Others | ([OwnName<Name>] extends [never] ? [Others] extends [never] ? never : Unnamed : Name)
type NamesOf<T> = T extends { readonly [names]?: (names: infer Names extends string) => void } ? Known<Names> : never
/** An interface without a known name takes no value, because none has every name. */
type InterfaceName<Name extends string> = [OwnName<Name>] extends [never] ? string : Name
/** What all functions of a union take. */
type TakenByAll<Functions> = [Functions] extends [(names: infer Names extends string) => void] ? Names : never
/** The names that a type surely has, when it can be one of several. */
type SureNamesOf<T> = [T] extends [never] ? never : TakenByAll<T extends unknown ? (names: NamesOf<T>) => void : never>
/** The names that a type gets from its interfaces. A list whose length TypeScript does not know can lack any of them, and so does one that is only sometimes there. */
type InterfaceNames<I extends Interfaces | undefined> = TakenByAll<I extends Interfaces ? (names: number extends I["length"] ? never : { [K in keyof I]: SureNamesOf<I[K]> }[number]) => void : (names: never) => void>
/** The services that a type needs. */
export type TypeServices<T> = T extends OutputType<never, infer R> ? R : never

type IsSame<A, B> = [A] extends [B] ? [B] extends [A] ? true : false : false
type Decodes<T> = T extends ArgumentType<infer A> ? A : never
type IsRequired<T> = T extends DefaultedType<unknown> ? false : null extends Decodes<T> ? false : true

/** The arguments that are missing, that have another type, or that are required and not in the interface. */
type WrongArguments<Args, Expected> =
  | { [K in keyof Expected]: K extends keyof Args ? IsSame<Decodes<Args[K]>, Decodes<Expected[K]>> extends true ? never : K : K }[keyof Expected]
  | { [K in Exclude<keyof Args, keyof Expected>]: IsRequired<Args[K]> extends true ? K : never }[Exclude<keyof Args, keyof Expected>]

/** A field that is annotated without its shape is left to `compile`. */
type Implements<F, Expected> = F extends { readonly [signature]?: infer Shape } ? unknown extends Shape ? true : ShapeImplements<F, Expected> : false
type ShapeImplements<F, Expected> = F extends { readonly [signature]?: FieldShape<infer Output, infer Args> }
  ? Expected extends { readonly [signature]?: FieldShape<infer ExpectedOutput, infer ExpectedArgs> }
    ? [Output] extends [ExpectedOutput] ? [WrongArguments<Args, ExpectedArgs>] extends [never] ? true : false : false
    : true
  : false

/** The names of the fields that an interface has, and that the type lacks or gives another type. */
type WrongFields<F, Signatures> = {
  [K in keyof Signatures & string]: string extends K ? never : K extends keyof F ? Implements<F[K], Signatures[K]> extends true ? never : K : K
}[keyof Signatures & string]

/** Refuses the interfaces that the fields do not implement. The error of TypeScript names the fields. */
export type Implemented<F, I> = {
  readonly [K in keyof I]: I[K] extends { readonly [signatures]?: infer Signatures }
    ? [WrongFields<F, Signatures>] extends [never] ? unknown : Readonly<Record<WrongFields<F, Signatures>, "This field does not implement the interface">>
    : unknown
}

const definitionsOf = <R>(interfaces: ReadonlyArray<{ readonly [definition]: InterfaceDefinition<unknown> }> = []) =>
  interfaces.map((type) => type?.[definition]) as ReadonlyArray<InterfaceDefinition<R>>

/**
 * An object type over the values that `domain` describes. Clients see only the
 * fields listed here, also when the domain has more. `domain` gives resolvers
 * the type of their parent; it does not decode or encode values.
 *
 * Pass a function that returns the fields to refer to a type that is declared
 * later, or to the type itself. TypeScript cannot infer such a type from
 * itself, so annotate its constant with `ObjectType<Domain, Services, Names>`.
 *
 * TypeScript needs to know the name to tell which interfaces and unions take a
 * value of this type, so write the name in the call.
 *
 * `implements` has every interface of the type, also those that its other
 * interfaces implement. The fields have to fit the fields of each.
 */
export const object = <A, F extends Fields<A>, const Name extends string = string, const I extends Interfaces | undefined = []>(
  name: Name,
  _domain: Schema.Schema<A>,
  fields: F | (() => F),
  options?: Annotations<"OBJECT"> & { readonly implements?: I & Implemented<F, I> }
): ObjectType<A, RecordServices<F> | TypeServices<NonNullable<I>[number]>, ObjectNames<Name, InterfaceNames<I>>> => ({
  [definition]: {
    kind: "Object",
    name,
    interfaces: definitionsOf(options?.implements),
    ...annotationsOf(options),
    fields: () => declareFields(typeof fields === "function" ? fields() : fields)
  }
})

/**
 * An interface: the fields that several object types share. A field of this
 * type returns `as(Type, value)`, where `Type` is an object type that
 * implements it.
 *
 * Pass a function that returns the fields to refer to a type that is declared
 * later. Annotate the constant with `InterfaceType<Name>` when TypeScript
 * cannot infer it.
 */
const interfaceType = <F extends Readonly<Record<string, Signature<unknown>>>, const Name extends string, const I extends Interfaces | undefined = []>(
  name: Name,
  fields: F | (() => F),
  options?: Annotations<"INTERFACE"> & { readonly implements?: I & Implemented<F, I> }
): InterfaceType<InterfaceName<Name> | InterfaceNames<I>, RecordServices<F> | TypeServices<NonNullable<I>[number]>, F> => ({
  [definition]: {
    kind: "Interface",
    name,
    interfaces: definitionsOf(options?.implements),
    ...annotationsOf(options),
    fields: () => (typeof fields === "function" ? fields() : fields) as SignatureDeclarations<RecordServices<F> | TypeServices<NonNullable<I>[number]>>
  }
})

type Members = ReadonlyArray<ObjectType<never, unknown>>
/** Nothing for a type whose own name TypeScript does not know, because other instances would fit it, such as those with the same interfaces. */
type MemberNames<T> = Unnamed extends NamesOf<T> ? never : NamesOf<T>
type InstanceOf<T> = T extends unknown ? [MemberNames<T>] extends [never] ? never : Instance<MemberNames<T>> : never
/** What a union surely takes. A member that can be one of several types gives nothing, and neither does a list that can be one of several or of any length. */
export type MemberInstances<M extends Members> = IsUnion<M> extends true ? never
  : number extends M["length"] ? never
  : { [K in keyof M]: IsUnion<M[K]> extends true ? never : InstanceOf<M[K]> }[number]
/** What a member of a union gives to compare the union with the type of a field in an interface. */
export type MemberShape<T> = T extends unknown ? [MemberNames<T>] extends [never] ? never : Named<MemberNames<T>> : never

/**
 * A union: one of several object types that need not have anything in common. A
 * field of this type returns `as(Type, value)`, where `Type` is a member.
 *
 * Pass a function that returns the members to refer to a type that is declared
 * later.
 */
export const union = <const Name extends string, const M extends Members>(
  name: Name,
  members: M | (() => M),
  options?: Annotations<"UNION">
): UnionType<MemberInstances<M>, TypeServices<M[number]>, Named<Name> | MemberShape<M[number]>> => ({
  [definition]: {
    kind: "Union",
    name,
    ...annotationsOf(options),
    members: () => (typeof members === "function" ? members() : members) as ReadonlyArray<{ readonly [definition]: ObjectDefinition<TypeServices<M[number]>> }>
  }
})

/** Says which object type a value has, where a field has the type of an interface or a union. */
const instance = <A, Names extends string>(type: ObjectType<A, unknown, Names>, value: NoInfer<A>): Instance<Names> => ({
  [definition]: { kind: "Instance", type: type?.[definition], value }
})

export { instance as as, interfaceType as interface }
