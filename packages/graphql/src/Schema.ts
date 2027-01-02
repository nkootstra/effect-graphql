import { Effect, Schema } from "effect"
import type { Field, RecordServices } from "./Field.ts"
import { type Annotations, annotationsOf, type DirectiveType } from "./Directive.ts"
import { definition, type Executes, type FieldDeclarations, marked, type ObjectDefinition, type RootsDefinition, settings } from "./internal/definition.ts"
import { checkOptions, type CompileOptions, type Settings } from "./internal/settings.ts"
import { makeRegistry, type SchemaPlan } from "./internal/registry.ts"
import { printSchema } from "./internal/sdl.ts"
import type { SubscriptionField } from "./Subscription.ts"
import { declareFields, type ObjectType, type TypeServices } from "./Type.ts"

export type { CompileOptions }

/**
 * A schema that is declared, but not checked yet. `R` is the union of the services that its fields need. `Q` has those
 * that a query or a mutation can need, so it lacks what only the source and the resolver of a subscription use. A type
 * with only `R` says that a query can need all of them.
 */
export interface SchemaDefinition<out R, out Q = R> {
  readonly [definition]: RootsDefinition<R> & Executes<Q>
}

/** A valid schema, ready to use for any number of requests. It holds no request and no services. `R` and `Q` are those of `SchemaDefinition`. */
export interface CompiledSchema<out R, out Q = R> {
  readonly [definition]: SchemaPlan<R> & Executes<Q>
  readonly [settings]: Settings
}

/** The services of a field of a subscription that a query can need too. */
type SharedServices<F> = F extends SubscriptionField<unknown, infer Q> ? Q : never
/** The services of a record of fields of a subscription that a query can need too. It visits each member of a union, as `RecordServices` does. */
export type RecordSharedServices<Fields> = Fields extends unknown ? SharedServices<Fields[keyof Fields]> : never

/**
 * Declares a schema by the fields of its query type, of its mutation type when
 * clients can write, and of its subscription type when they can subscribe. A
 * root field has no parent value.
 *
 * The fields of a query run at the same time. Those of a mutation run one after
 * the other: each is complete, with everything below it, before the next one
 * starts.
 *
 * `R` comes from the types of the records, so write them in the call.
 * [The documentation](https://github.com/nkootstra/effect-graphql/blob/main/docs/schema.md#write-records-in-the-call)
 * says why.
 *
 * `types` is for object types that no field refers to, because only an
 * interface leads to them. `directives` is for those that clients can use. A
 * directive that the schema applies itself is found without it.
 */
export const schema = <
  // With `undefined` in these, an option that is undefined needs no services. Without it, TypeScript infers unknown ones.
  F extends Readonly<Record<string, Field<unknown, unknown>>>,
  T extends ReadonlyArray<ObjectType<never, unknown>> | undefined = [],
  M extends Readonly<Record<string, Field<unknown, unknown>>> | undefined = {},
  S extends Readonly<Record<string, SubscriptionField<unknown>>> | undefined = {}
>(
  options: Annotations<"SCHEMA"> & {
    readonly query: F
    readonly mutation?: M
    readonly subscription?: S
    readonly types?: T
    readonly directives?: ReadonlyArray<DirectiveType<never>> | undefined
  }
): SchemaDefinition<
  RecordServices<F> | RecordServices<M> | RecordServices<S> | TypeServices<NonNullable<T>[number]>,
  RecordServices<F> | RecordServices<M> | RecordSharedServices<S> | TypeServices<NonNullable<T>[number]>
> => ({
  [definition]: marked({
    kind: "Schema",
    query: rootType("Query", declareFields(options.query)),
    // Each field needs only services that the record has, which TypeScript cannot conclude for a generic `M` or `S`.
    ...(options.mutation === undefined ? {} : { mutation: rootType("Mutation", options.mutation as FieldDeclarations<RecordServices<M>>) }),
    ...(options.subscription === undefined ? {} : { subscription: rootType("Subscription", options.subscription as FieldDeclarations<RecordServices<S>>) }),
    types: ((options.types ?? []) as ReadonlyArray<ObjectType<never, TypeServices<NonNullable<T>[number]>>>).map((type) => type?.[definition]),
    directives: (options.directives ?? []).map((directive) => directive?.[definition]),
    ...annotationsOf(options)
  })
})

const rootType = <R>(name: string, fields: FieldDeclarations<R>): ObjectDefinition<R> => ({ kind: "Object", name, interfaces: [], fields: () => fields })

/** The schema cannot be used. `diagnostics` has every problem, except those inside a second type with a name that is taken. */
export class InvalidSchemaError extends Schema.TaggedError<InvalidSchemaError>()("InvalidSchemaError", {
  diagnostics: Schema.Array(Schema.Struct({
    /** The declaration or option that is wrong, such as `User.name`, `Query.user(id:)` or `options.concurrency`. */
    path: Schema.String,
    message: Schema.String
  }))
}) {
  override get message(): string {
    return this.diagnostics.map(({ path, message }) => `${path}: ${message}`).join("\n")
  }
}

/**
 * Checks a schema and prepares it for requests. Compile once, when the
 * application starts. Later changes to the declaration have no effect.
 */
export const compile = Effect.fn("GraphQL.compile")(function*<R, Q = R>(
  declaration: SchemaDefinition<R, Q>,
  options: CompileOptions = {}
): Effect.fn.Return<CompiledSchema<R, Q>, InvalidSchemaError> {
  const checked = checkOptions(options)
  // An option that is wrong is reported itself, and not each default that does not fit it.
  const largestDefault = checked.diagnostics.length > 0 ? Number.POSITIVE_INFINITY : checked.settings.limits.inputs
  const registry = yield* makeRegistry(declaration[definition], largestDefault)
  const diagnostics = [...registry.diagnostics, ...checked.diagnostics]
  if (diagnostics.length > 0) return yield* new InvalidSchemaError({ diagnostics })
  return { [definition]: marked(registry.plan), [settings]: checked.settings }
})

/**
 * Writes a schema in the GraphQL language, for tools that read a file instead of
 * a running service. It has what introspection has about your own types and
 * directives, and also the directives that you apply. The same declaration always gives the same text.
 */
export const toSDL = (compiled: CompiledSchema<unknown>): string => printSchema(compiled[definition])
