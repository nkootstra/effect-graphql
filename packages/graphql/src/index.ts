/**
 * Declare a GraphQL schema with types and fields that infer from each other,
 * and check it with `compile`. This package cannot run queries yet.
 *
 * Import it as a namespace, because names such as `String` are also globals:
 *
 * ```ts
 * import * as Gql from "@nkootstra/effect-graphql"
 * ```
 *
 * @packageDocumentation
 */
export { field, mask, property } from "./Field.ts"
export type { Arguments, DecodedArguments, ErrorPolicy, Field, FieldOptions, FieldServices, PublicError, RecordServices } from "./Field.ts"
export { compile, InvalidSchemaError, schema } from "./Schema.ts"
export type { CompiledSchema, SchemaDefinition } from "./Schema.ts"
export { Boolean, Float, ID, Int, list, nonNull, object, String, withDefault } from "./Type.ts"
export type {
  ArgumentType,
  DefaultedType,
  InputType,
  InputOutputType,
  NullableInputOutputType,
  NullableType,
  ObjectType,
  OutputType,
  ScalarType
} from "./Type.ts"
