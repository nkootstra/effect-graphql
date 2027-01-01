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
export { InvalidCoordinateError, resolveCoordinate } from "./Coordinate.ts"
export type { SchemaElement } from "./Coordinate.ts"
export { apply, directive } from "./Directive.ts"
export type {
  Annotations,
  AppliedDirective,
  DeprecableAnnotations,
  DirectiveArguments,
  DirectiveOptions,
  DirectiveType,
  ExecutableLocation,
  SchemaLocation
} from "./Directive.ts"
export { field, mask, property, signature } from "./Field.ts"
export type { Arguments, DecodedArguments, ErrorPolicy, Field, FieldShape, PublicError, RecordServices, Signature } from "./Field.ts"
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
export { defer, executeIncrementally, stream } from "./Incremental.ts"
export type { CompletedPart, IncrementalOptions, InitialResult, PartData, PartItems, PendingPart, UpdateResult } from "./Incremental.ts"
export { loader } from "./Loader.ts"
export type { LoaderOptions } from "./Loader.ts"
export { compile, InvalidSchemaError, schema, toSDL } from "./Schema.ts"
export type { CompiledSchema, CompileOptions, RecordSharedServices, SchemaDefinition } from "./Schema.ts"
export { subscribe, subscription, SubscriptionError } from "./Subscription.ts"
export type { SubscribeOptions, SubscriptionField } from "./Subscription.ts"
export { annotate, as, Boolean, enum, Float, ID, input, Int, interface, list, nonNull, object, oneOf, scalar, String, union, withDefault } from "./Type.ts"
export type {
  ArgumentType,
  DecodedOneOf,
  DefaultedType,
  EnumOptions,
  EnumType,
  InputObjectType,
  InputType,
  InputOutputType,
  Instance,
  InterfaceType,
  Literal,
  MemberInstances,
  MemberShape,
  Named,
  NullableArgumentType,
  NullableInputOutputType,
  NullableInputType,
  NullableType,
  ObjectType,
  OutputType,
  ScalarOptions,
  ScalarType,
  TypeServices,
  UnionType
} from "./Type.ts"
