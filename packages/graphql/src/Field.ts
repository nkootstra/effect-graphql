import { Effect, type Types } from "effect"
import { definition, type FieldDefinition, type PublicError, type Report, type signature as shapeOf, type SignatureDefinition } from "./internal/definition.ts"
import { toPublicError } from "./internal/failure.ts"
import { declaredIn } from "./internal/record.ts"
import { annotationsOf, type DeprecableAnnotations } from "./Directive.ts"
import type { ArgumentType, DefaultedType, OutputType } from "./Type.ts"

export type { PublicError }

/** The type of a field and its arguments, to compare the fields of an interface with those that implement them. */
export interface FieldShape<out Output, out Args> {
  readonly output: Output
  readonly args: Args
}

/** A field of an object type. It reads from `Parent` and needs the services `R`. */
export interface Field<in Parent, out R = never, out Shape = unknown> {
  readonly [shapeOf]?: Shape
  readonly [definition]: FieldDefinition<Parent, R>
}

/** A field of an interface, which has a type and no resolver. */
export interface Signature<out R = never, out Shape = unknown> {
  readonly [shapeOf]?: Shape
  readonly [definition]: SignatureDefinition<R>
}

/** The services that a field needs. */
export type FieldServices<F> = F extends Signature<infer R> ? R : never

/** The services that a record of fields needs. It visits each member of a union, because `keyof` has only their common keys. */
export type RecordServices<Fields> = Fields extends unknown ? FieldServices<Fields[keyof Fields]> : never

/** The declared arguments of a field. */
export type Arguments = Readonly<Record<string, ArgumentType<unknown>>>

/** An argument that a record may not declare is `undefined` for the resolver when it does not. */
type Decoded<T> = T extends ArgumentType<infer A> ? A : T

/** Not distributive: a type that is only sometimes nullable makes the argument optional. A default never does. */
type Optional<T> = [T] extends [DefaultedType<unknown>] ? false
  : [T] extends [ArgumentType<infer A>] ? null extends A ? true : false
  : never

/** The keys with a known name. A key such as `string` does not say what a record has. */
type LiteralKey<K extends string> = K extends unknown ? {} extends Record<K, unknown> ? never : K : never

/** An argument with a known name always has a value when it is required or has a default. */
type RequiredKey<K extends string, T> = Optional<T> extends true ? never : LiteralKey<K>

/**
 * What a resolver receives for its declared arguments. An optional argument
 * that a client leaves out has no key, and an explicit `null` stays `null`.
 * An absent argument is `undefined` even when each object has a member with its
 * name, such as `constructor`; use `Object.hasOwn` to tell whether it was given.
 * A symbol is not a name, so it does not declare an argument.
 */
export type DecodedArguments<Args extends Arguments> = Types.Simplify<
  & { readonly [K in keyof Args as RequiredKey<K & string, Args[K]>]: Decoded<Args[K]> }
  & { readonly [K in keyof Args as Exclude<K & string, RequiredKey<K & string, Args[K]>>]?: Decoded<Args[K]> }
>

/** An `errors` policy that tells clients nothing. The application finds the cause in its log. */
export const mask = "mask"

/** The names of the arguments that always have a value. */
export type RequiredKeys<Args> = { [K in keyof Args & string]: RequiredKey<K, Args[K]> }[keyof Args & string]

/** The names of the arguments that have a default. */
export type DefaultedKeys<Args> = { [K in keyof Args]: [Args[K]] extends [DefaultedType<unknown>] ? K : never }[keyof Args]

export type ValueOfArgument<T> = Decoded<T>

/** What clients learn about a declared error: what a function makes of it, or nothing with `mask`. */
export type ErrorPolicy<E> = typeof mask | ((error: E) => PublicError)

export const readArguments = (args: Arguments = {}): SignatureDefinition<never>["args"] =>
  new Map(declaredIn(args))

/**
 * A field of an interface. It has the arguments and the output that every
 * implementing type has too, and each of those has its own resolver.
 */
export function signature<R, Output>(
  options: DeprecableAnnotations<"FIELD_DEFINITION"> & { readonly args?: undefined; readonly output: OutputType<never, R, Output> }
): Signature<R, FieldShape<Output, {}>>
export function signature<R, Output, Args extends Arguments>(
  options: DeprecableAnnotations<"FIELD_DEFINITION"> & { readonly args?: Args | undefined; readonly output: OutputType<never, R, Output> }
): Signature<R, FieldShape<Output, Args>>
export function signature<R, Output>(
  { args, output, ...annotations }: DeprecableAnnotations<"FIELD_DEFINITION"> & { readonly args?: Arguments | undefined; readonly output: OutputType<never, R, Output> }
): Signature<R> {
  return { [definition]: { args: readArguments(args), output: output?.[definition], ...annotationsOf(annotations) } }
}

/** `args` can only be left out when the resolver expects no arguments. */
export type FieldOptions<Parent, Args extends Arguments, A, OutputServices, E, R, Output = unknown> =
  & DeprecableAnnotations<"FIELD_DEFINITION">
  & {
    readonly args?: Args | undefined
    readonly output: OutputType<A, OutputServices, Output>
    readonly resolve: (parent: Parent, args: DecodedArguments<Args>) => Effect.Effect<A, E, R>
  }
  & ({} extends Args ? unknown : { readonly args: Args })

// For an option that is undefined, TypeScript would infer that there can be any arguments, so that has overloads of its own.
export function field<A, OutputServices, R = never, Parent = unknown, Output = unknown>(
  options: FieldOptions<Parent, {}, A, OutputServices, never, R, Output> & { readonly args: undefined; readonly errors?: typeof mask | undefined }
): Field<Parent, R | OutputServices, FieldShape<Output, {}>>
export function field<A, OutputServices, E, R = never, Parent = unknown, Output = unknown>(
  options: FieldOptions<Parent, {}, A, OutputServices, E, R, Output> & { readonly args: undefined; readonly errors: ErrorPolicy<NoInfer<E>> }
): Field<Parent, R | OutputServices, FieldShape<Output, {}>>
/**
 * A field that an Effect resolves. A resolver that can fail needs an `errors`
 * policy. Any other failure is masked, such as a defect, or an interruption
 * that starts in the resolver. Interrupting the request itself is not an error
 * of the field.
 */
export function field<A, OutputServices, E, R = never, Parent = unknown, Args extends Arguments = {}, Output = unknown>(
  options: FieldOptions<Parent, Args, A, OutputServices, E, R, Output> & { readonly errors: ErrorPolicy<NoInfer<E>> }
): Field<Parent, R | OutputServices, FieldShape<Output, Args>>
export function field<A, OutputServices, R = never, Parent = unknown, Args extends Arguments = {}, Output = unknown>(
  options: FieldOptions<Parent, Args, A, OutputServices, never, R, Output> & { readonly errors: typeof mask | undefined }
): Field<Parent, R | OutputServices, FieldShape<Output, Args>>
export function field<A, OutputServices, R = never, Parent = unknown, Args extends Arguments = {}, Output = unknown>(
  options: FieldOptions<Parent, Args, A, OutputServices, never, R, Output>
): Field<Parent, R | OutputServices, FieldShape<Output, Args>>
export function field<A, OutputServices, E, R, Parent, Args extends Arguments = {}>(
  options: FieldOptions<Parent, Args, A, OutputServices, E, R> & { readonly errors?: ErrorPolicy<E> | undefined }
): Field<Parent, R | OutputServices> {
  const { args, errors, output, resolve } = options
  const expose = errors === mask ? undefined : errors
  return {
    [definition]: {
      args: readArguments(args),
      output: output?.[definition],
      ...annotationsOf(options),
      // The executor decodes each argument with the type declared here, which TypeScript cannot follow.
      resolve: (parent, decoded, report) =>
        Effect.suspend(() => resolve(parent, decoded as DecodedArguments<Args>)).pipe(Effect.catchCause(toPublicError(expose, report)))
    }
  }
}

/** A field that reads the property `key` of its parent. */
export const property = <const K extends string, A, R, Output = unknown>(
  key: K & LiteralKey<K>,
  output: OutputType<A, R, Output>,
  annotations?: DeprecableAnnotations<"FIELD_DEFINITION">
): Field<{ readonly [P in K]: A }, R, FieldShape<Output, {}>> => ({
  [definition]: {
    args: new Map<string, never>(),
    output: output?.[definition],
    ...annotationsOf(annotations),
    resolve: Object.assign(
      (parent: { readonly [P in K]: A }, _: unknown, report: Report) =>
        Effect.sync(() => parent[key]).pipe(Effect.catchCause(toPublicError(undefined, report))),
      { propertyKey: key }
    )
  }
})
