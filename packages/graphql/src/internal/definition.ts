import type { Effect } from "effect"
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

/** What a response may say about a failed field. */
export interface PublicError {
  readonly message: string
}

export interface ScalarDefinition {
  readonly kind: "Scalar"
  readonly name: string
  readonly encode: (value: unknown) => Effect.Effect<string | number | boolean, unknown>
  /** Reads a value that arrived as data, such as a variable. */
  readonly decode: (input: unknown) => Effect.Effect<unknown, unknown>
  /** Reads a value that is written in a document. The result is undefined when it does not fit. */
  readonly decodeLiteral: (literal: ValueNode) => unknown
}

export interface ObjectDefinition<out R> {
  readonly kind: "Object"
  readonly name: string
  /** Runs during compilation, so that types can refer to each other. */
  readonly fields: () => FieldDeclarations<R>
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
}

export type NamedDefinition<R> = ScalarDefinition | ObjectDefinition<R>
export type NullableDefinition<R> = NamedDefinition<R> | ListDefinition<OutputDefinition<R>>
export type OutputDefinition<R> = NullableDefinition<R> | NonNullDefinition<NullableDefinition<R>>
export type NullableInputDefinition = ScalarDefinition | ListDefinition<InputDefinition>
export type InputDefinition = NullableInputDefinition | NonNullDefinition<NullableInputDefinition>

/** An argument with the value that it has when the client leaves it out. */
export interface DefaultDefinition {
  readonly kind: "Default"
  readonly type: InputDefinition
  /** As the application declares it. Compilation checks it. */
  readonly value: unknown
}
export type ArgumentDefinition = InputDefinition | DefaultDefinition

export interface FieldDefinition<in Parent, out R> {
  readonly args: ReadonlyMap<string, ArgumentDefinition>
  readonly output: OutputDefinition<R>
  /** Every failure has become a public error, and `report` has received it. Interrupting the request has not. */
  readonly resolve: (
    parent: Parent,
    args: Readonly<Record<string, unknown>>,
    report: (error: PublicError) => void
  ) => Effect.Effect<unknown, PublicError, R>
}
