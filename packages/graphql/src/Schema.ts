import { Effect, Schema } from "effect"
import type { Field, RecordServices } from "./Field.ts"
import { definition, type QueryDefinition } from "./internal/definition.ts"
import { makeRegistry, type Registry } from "./internal/registry.ts"
import { declareFields } from "./Type.ts"

/** A schema that is declared, but not checked yet. `R` is the union of the services that its fields need. */
export interface SchemaDefinition<out R> {
  readonly [definition]: QueryDefinition<R>
}

/** A valid schema, ready to use for any number of requests. It holds no request and no services. */
export interface CompiledSchema<out R> {
  readonly [definition]: Registry<R>
}

/**
 * Declares a schema by the fields of its query type. A root field has no parent value.
 *
 * `R` comes from the type of the record. TypeScript lets a record have more
 * fields than its type says, for example after it was assigned to a variable
 * with a narrower type. The services of such a field are not in `R`.
 */
export const schema = <F extends Readonly<Record<string, Field<unknown, unknown>>>>(
  options: { readonly query: F }
): SchemaDefinition<RecordServices<F>> => ({
  [definition]: {
    kind: "Schema",
    query: { kind: "Object", name: "Query", fields: () => declareFields(options.query) }
  }
})

/** The schema cannot be used. `diagnostics` has every problem, except those inside a second type with a name that is taken. */
export class InvalidSchemaError extends Schema.TaggedError<InvalidSchemaError>()("InvalidSchemaError", {
  diagnostics: Schema.Array(Schema.Struct({
    /** The declaration that is wrong, such as `User.name` or `Query.user(id:)`. */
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
  declaration: SchemaDefinition<R>
): Effect.fn.Return<CompiledSchema<R>, InvalidSchemaError> {
  const { diagnostics, types } = yield* makeRegistry(declaration[definition].query)
  if (diagnostics.length > 0) return yield* new InvalidSchemaError({ diagnostics })
  return { [definition]: types }
})
