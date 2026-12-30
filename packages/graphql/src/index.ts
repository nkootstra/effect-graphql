/**
 * Declare a GraphQL schema with types and fields that infer from each other,
 * check it with `compile`, and run queries with `execute`.
 *
 * Import it as a namespace, because names such as `String` are also globals:
 *
 * ```ts
 * import * as Gql from "@nkootstra/effect-graphql"
 * ```
 *
 * @packageDocumentation
 */
export { field, mask, property, signature } from "./Field.ts"
export type { Arguments, DecodedArguments, ErrorPolicy, Field, FieldOptions, FieldServices, FieldShape, PublicError, RecordServices, Signature } from "./Field.ts"
export { execute, InvalidRequestError, prepare } from "./Execution.ts"
export type {
  ExecutionResult,
  Location,
  PreparedOperation,
  Request,
  ResponseError,
  ResponseMap,
  ResponseValue,
  Variables
} from "./Execution.ts"
export { compile, InvalidSchemaError, schema } from "./Schema.ts"
export type { CompiledSchema, CompileOptions, SchemaDefinition } from "./Schema.ts"
export { as, Boolean, enum, Float, ID, input, Int, interface, list, nonNull, object, oneOf, scalar, String, union, withDefault } from "./Type.ts"
export type {
  ArgumentType,
  DecodedOneOf,
  DefaultedType,
  EnumType,
  Implemented,
  InputObjectType,
  InputType,
  InputOutputType,
  Instance,
  InterfaceType,
  Literal,
  Named,
  NullableInputOutputType,
  NullableInputType,
  NullableType,
  ObjectType,
  OutputType,
  ScalarOptions,
  ScalarType,
  UnionType
} from "./Type.ts"
