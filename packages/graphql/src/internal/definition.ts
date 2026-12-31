import type { Effect, Schema, Scope, Stream } from "effect"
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
/** Exists only in types: where a directive can be. */
export declare const locations: unique symbol
/** Exists only in types: the services that queries and mutations can need. */
export declare const executes: unique symbol
/** The key is required, because a type that lacks an optional one would fit any `Q`. */
export interface Executes<out Q> {
  readonly [executes]: (() => Q) | undefined
}
/** Only the declared type of what is made says which services `Q` has. The key does not exist when the program runs. */
export const marked = <D>(made: D): D & Executes<never> => made as D & Executes<never>
/** Exists only in types: the declared arguments of a directive. */
export declare const directiveArguments: unique symbol

/** What a response may say about a failed field. */
export interface PublicError {
  readonly message: string
  /** Lets the program of a client tell errors apart, such as `NOT_ALLOWED`. The response has it as `extensions.code`. */
  readonly code?: string | undefined
  /** Only `code` can be in the `extensions` of an error, and it belongs next to `message`. */
  readonly extensions?: never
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

/** A use of a directive on a part of the schema, with its arguments as the application gives them. */
export interface AppliedDefinition {
  readonly directive: DirectiveDefinition
  readonly args: Readonly<Record<string, unknown>>
}

/** What the declaration of a part of the schema says about it. */
export interface Annotations {
  readonly description?: string
  /** Why it is deprecated. */
  readonly deprecated?: string
  readonly applied: ReadonlyArray<AppliedDefinition>
}

interface Annotated {
  /** Absent when there are none. */
  readonly annotations?: Annotations
}

export interface DirectiveDefinition {
  readonly kind: "Directive"
  readonly name: string
  /** Runs during compilation, so that a directive can refer to types and directives that refer to it. */
  readonly read: () => {
    readonly args: ReadonlyMap<string, ArgumentDefinition>
    readonly locations: ReadonlyArray<string>
    readonly isRepeatable: boolean
    readonly annotations: Annotations
  }
}

/** What the types without parts have in common. */
interface Leaf extends Annotated {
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
  /**
   * Gives the literal that the scalar reads as the value that it encoded to
   * `json`, which the GraphQL language writes as `text`. Absent when that is
   * always `text`.
   */
  readonly writeLiteral?: (json: unknown, text: string) => Effect.Effect<string, unknown>
  /** Where to read what its values are. */
  readonly specifiedBy?: string
}

export interface EnumDefinition extends Leaf {
  readonly kind: "Enum"
  /** The names that clients see, each with the value that the application uses for it. */
  readonly values: ReadonlyArray<readonly [name: string, value: unknown]>
  readonly valueAnnotations: ReadonlyMap<string, Annotations>
}

export type LeafDefinition = ScalarDefinition | EnumDefinition

export interface ObjectDefinition<out R> extends Annotated {
  readonly kind: "Object"
  readonly name: string
  readonly interfaces: ReadonlyArray<InterfaceDefinition<R>>
  /** Runs during compilation, so that types can refer to each other. */
  readonly fields: () => FieldDeclarations<R>
}

export interface InterfaceDefinition<out R> extends Annotated {
  readonly kind: "Interface"
  readonly name: string
  readonly interfaces: ReadonlyArray<InterfaceDefinition<R>>
  /** Runs during compilation, so that types can refer to each other. */
  readonly fields: () => SignatureDeclarations<R>
}

export type SignatureDeclarations<R> = Readonly<Record<string, { readonly [definition]: SignatureDefinition<R> }>>

export interface UnionDefinition<out R> extends Annotated {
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

export interface RootsDefinition<out R> extends Annotated {
  readonly kind: "Schema"
  readonly query: ObjectDefinition<R>
  /** Absent when clients cannot write. */
  readonly mutation?: ObjectDefinition<R>
  /** Absent when clients cannot subscribe. */
  readonly subscription?: ObjectDefinition<R>
  /** Object types that no field refers to, because only an interface leads to them. */
  readonly types: ReadonlyArray<ObjectDefinition<R>>
  /** The directives that clients can use, and others that the schema has without using them. */
  readonly directives: ReadonlyArray<DirectiveDefinition>
}

export interface InputObjectDefinition extends Annotated {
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

/** An argument, or a field of an input object, that has more than a type. */
export interface PlaceDefinition<out Type extends InputDefinition = InputDefinition> extends Annotated {
  readonly kind: "Place"
  readonly type: Type
  /** The value that it has when the client leaves it out, as the application declares it. Compilation checks it. */
  readonly default?: { readonly value: unknown }
}
export interface DefaultDefinition extends PlaceDefinition {
  readonly default: { readonly value: unknown }
}
export type NullablePlaceDefinition = NullableInputDefinition | PlaceDefinition<NullableInputDefinition>
export type ArgumentDefinition = InputDefinition | PlaceDefinition

/** What clients see of a field. */
export interface SignatureDefinition<out R> extends Annotated {
  readonly args: ReadonlyMap<string, ArgumentDefinition>
  readonly output: OutputDefinition<R>
}

export interface Report {
  /** Takes the error into the response. It runs in one step with the policy, so no interruption can come between them. */
  readonly add: (error: PublicError) => void
  /** The name of the field in the schema, for the log, such as `Query.user`. */
  readonly field: () => string
}

/** Every failure has become a public error, and `report` has received it. Interrupting the request has not. */
export interface Resolve<in Parent, out R> {
  (parent: Parent, args: Readonly<Record<string, unknown>>, report: Report): Effect.Effect<unknown, PublicError, R>
  /** The property that this only reads. A function around this one may do more, and does not have the key. */
  readonly propertyKey?: string
}

export interface FieldDefinition<in Parent, out R> extends SignatureDefinition<R> {
  readonly resolve: Resolve<Parent, R>
  /**
   * Creates the source of a subscription, whose events are the parents of `resolve`. Only the root fields of a
   * subscription have it. A failure of the stream has become a public error too.
   */
  readonly subscribe?: (
    args: Readonly<Record<string, unknown>>,
    report: Report
  ) => Effect.Effect<Stream.Stream<unknown, PublicError, R>, PublicError, R | Scope.Scope>
}

export interface SubscriptionDefinition<out R> extends FieldDefinition<never, R> {
  readonly subscribe: NonNullable<FieldDefinition<never, R>["subscribe"]>
}
