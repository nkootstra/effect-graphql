import { Effect, Schema } from "effect"
import type { Field, RecordServices } from "./Field.ts"
import { definition, type QueryDefinition, settings } from "./internal/definition.ts"
import { checkOptions, type CompileOptions, type Settings } from "./internal/settings.ts"
import { makeRegistry, type Registry } from "./internal/registry.ts"
import { declareFields, type ObjectType, type ServicesOf } from "./Type.ts"

export type { CompileOptions }

/** A schema that is declared, but not checked yet. `R` is the union of the services that its fields need. */
export interface SchemaDefinition<out R> {
  readonly [definition]: QueryDefinition<R>
}

/** A valid schema, ready to use for any number of requests. It holds no request and no services. */
export interface CompiledSchema<out R> {
  readonly [definition]: Registry<R>
  readonly [settings]: Settings
}

/**
 * Declares a schema by the fields of its query type. A root field has no parent value.
 *
 * `R` comes from the type of the record, so write it in the call. The README
 * says why, under "Write records in the call".
 *
 * `types` is for object types that no field refers to, because only an
 * interface leads to them.
 */
export const schema = <F extends Readonly<Record<string, Field<unknown, unknown>>>, T extends ReadonlyArray<ObjectType<never, unknown>> = []>(
  options: { readonly query: F; readonly types?: T }
): SchemaDefinition<RecordServices<F> | ServicesOf<T[number]>> => ({
  [definition]: {
    kind: "Schema",
    query: { kind: "Object", name: "Query", interfaces: [], fields: () => declareFields(options.query) },
    types: ((options.types ?? []) as ReadonlyArray<ObjectType<never, ServicesOf<T[number]>>>).map((type) => type?.[definition])
  }
})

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
export const compile = Effect.fn("GraphQL.compile")(function*<R>(
  declaration: SchemaDefinition<R>,
  options: CompileOptions = {}
): Effect.fn.Return<CompiledSchema<R>, InvalidSchemaError> {
  const checked = checkOptions(options)
  // An option that is wrong is reported itself, and not each default that does not fit it.
  const largestDefault = checked.diagnostics.length > 0 ? Number.POSITIVE_INFINITY : checked.settings.limits.inputs
  const registry = yield* makeRegistry(declaration[definition], largestDefault)
  const diagnostics = [...registry.diagnostics, ...checked.diagnostics]
  if (diagnostics.length > 0) return yield* new InvalidSchemaError({ diagnostics })
  return { [definition]: registry.types, [settings]: checked.settings }
})
