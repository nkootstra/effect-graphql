import type { Effect, Schema } from "effect"
import type { ValueNode } from "./language/ast.ts"

/**
 * The key under which a public value holds its definition. Consumers cannot
 * name it, so what a definition contains is not part of the public API.
 */
export const definition: unique symbol = Symbol.for("@nkootstra/effect-graphql/definition")

/** The key under which a compiled schema holds how it runs requests. */
export const settings: unique symbol = Symbol.for("@nkootstra/effect-graphql/settings")

/** Exists only in types: the values that an output type completes. */
export declare const accepts: unique symbol
/** Exists only in types: the services that an output type needs. */
export declare const needs: unique symbol
/** Exists only in types: the values that an input type decodes to. */
export declare const decodesTo: unique symbol
/** Exists only in types: what an output type is, so that interfaces can be compared with the types that implement them. */
export declare const shape: unique symbol
/** Exists only in types: the arguments and the output of a field. */
export declare const signature: unique symbol
/** Exists only in types: the fields of an interface. */
export declare const signatures: unique symbol
/** Exists only in types: the name of an object or an interface, and those of the interfaces that it implements. */
export declare const names: unique symbol

/** What a response may say about a failed field. */
export interface PublicError {
  readonly message: string
}

/**
 * A value that is written in a document. Numbers keep their text, because a
 * JavaScript number could round it.
 */
export type Literal =
  | { readonly kind: "Int" | "Float" | "String"; readonly text: string }
  | { readonly kind: "Boolean"; readonly value: boolean }
  | { readonly kind: "Null" }
  | { readonly kind: "Enum"; readonly name: string }
  /** A variable inside a list or an object, with the value that the client sent. In a default of the variable, enum values have this kind too, with their name. */
  | { readonly kind: "Variable"; readonly value: unknown }
  | { readonly kind: "List"; readonly items: ReadonlyArray<Literal> }
  | { readonly kind: "Object"; readonly fields: ReadonlyArray<{ readonly name: string; readonly value: Literal }> }

/** What the types without parts have in common. */
interface Leaf {
  readonly name: string
  readonly encode: (value: unknown) => Effect.Effect<Schema.Json, unknown>
  /** Reads a value that arrived as data, such as a variable. */
  readonly decode: (input: unknown) => Effect.Effect<unknown, unknown>
  /** Reads a value that is written in a document. */
  readonly decodeLiteral: (literal: Literal) => Effect.Effect<unknown, unknown>
  /**
   * Whether `decodeLiteral` accepts a value. Absent when that takes code of the
   * application, which only `decodeLiteral` runs.
   */
  readonly acceptsLiteral?: (literal: ValueNode) => boolean
  /** Whether a literal with variables in it can fit for some value of these. Absent when only code of the application knows. */
  readonly mayAccept?: (literal: ValueNode) => boolean
}

export interface ScalarDefinition extends Leaf {
  readonly kind: "Scalar"
}

export interface EnumDefinition extends Leaf {
  readonly kind: "Enum"
  /** The names that clients see, each with the value that the application uses for it. */
  readonly values: ReadonlyArray<readonly [name: string, value: unknown]>
}

export type LeafDefinition = ScalarDefinition | EnumDefinition

export interface ObjectDefinition<out R> {
  readonly kind: "Object"
  readonly name: string
  readonly interfaces: ReadonlyArray<InterfaceDefinition<R>>
  /** Runs during compilation, so that types can refer to each other. */
  readonly fields: () => FieldDeclarations<R>
}

export interface InterfaceDefinition<out R> {
  readonly kind: "Interface"
  readonly name: string
  readonly interfaces: ReadonlyArray<InterfaceDefinition<R>>
  /** Runs during compilation, so that types can refer to each other. */
  readonly fields: () => SignatureDeclarations<R>
}

export type SignatureDeclarations<R> = Readonly<Record<string, { readonly [definition]: SignatureDefinition<R> }>>

export interface UnionDefinition<out R> {
  readonly kind: "Union"
  readonly name: string
  /** Runs during compilation, so that types can refer to each other. */
  readonly members: () => ReadonlyArray<{ readonly [definition]: ObjectDefinition<R> }>
}

/** What a resolver returns for an interface or a union: a value with its object type. */
export interface InstanceDefinition {
  readonly kind: "Instance"
  readonly type: ObjectDefinition<unknown>
  readonly value: unknown
}

export type FieldDeclarations<R> = Readonly<Record<string, { readonly [definition]: FieldDefinition<never, R> }>>

export interface ListDefinition<out Item> {
  readonly kind: "List"
  readonly item: Item
}

export interface NonNullDefinition<out Inner> {
  readonly kind: "NonNull"
  readonly inner: Inner
}

export interface QueryDefinition<out R> {
  readonly kind: "Schema"
  readonly query: ObjectDefinition<R>
  /** Object types that no field refers to, because only an interface leads to them. */
  readonly types: ReadonlyArray<ObjectDefinition<R>>
}

export interface InputObjectDefinition {
  readonly kind: "InputObject"
  readonly name: string
  /** Whether a value has exactly one of the fields. */
  readonly isOneOf: boolean
  /** Runs during compilation, so that types can refer to each other. */
  readonly fields: () => Readonly<Record<string, { readonly [definition]: ArgumentDefinition }>>
}

/** The types with fields to select, or with members that have them. */
export type CompositeDefinition<R> = ObjectDefinition<R> | InterfaceDefinition<R> | UnionDefinition<R>
export type NamedDefinition<R> = LeafDefinition | InputObjectDefinition | CompositeDefinition<R>
export type NullableDefinition<R> = LeafDefinition | CompositeDefinition<R> | ListDefinition<OutputDefinition<R>>
export type OutputDefinition<R> = NullableDefinition<R> | NonNullDefinition<NullableDefinition<R>>
export type NullableInputDefinition = LeafDefinition | InputObjectDefinition | ListDefinition<InputDefinition>
export type InputDefinition = NullableInputDefinition | NonNullDefinition<NullableInputDefinition>

/** What fits both output and input. */
export type NullableInputOutputDefinition = LeafDefinition | ListDefinition<InputOutputDefinition>
export type InputOutputDefinition = NullableInputOutputDefinition | NonNullDefinition<NullableInputOutputDefinition>

/** An argument, or a field of an input object, with the value that it has when the client leaves it out. */
export interface DefaultDefinition {
  readonly kind: "Default"
  readonly type: InputDefinition
  /** As the application declares it. Compilation checks it. */
  readonly value: unknown
}
export type ArgumentDefinition = InputDefinition | DefaultDefinition

/** What clients see of a field. */
export interface SignatureDefinition<out R> {
  readonly args: ReadonlyMap<string, ArgumentDefinition>
  readonly output: OutputDefinition<R>
}

export interface FieldDefinition<in Parent, out R> extends SignatureDefinition<R> {
  /** Every failure has become a public error, and `report` has received it. Interrupting the request has not. */
  readonly resolve: (
    parent: Parent,
    args: Readonly<Record<string, unknown>>,
    report: (error: PublicError) => void
  ) => Effect.Effect<unknown, PublicError, R>
}
