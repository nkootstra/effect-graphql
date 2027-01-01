import { Effect, Option, Schema } from "effect"
import { definition } from "./internal/definition.ts"
import { quote } from "./internal/fragments.ts"
import type { AnnotationsPlan } from "./internal/registry.ts"
import type { CompiledSchema } from "./Schema.ts"

/**
 * What a coordinate names. `type` is the name of the type that the coordinate
 * starts with, and not the type of a field or an argument.
 */
export type SchemaElement =
  & {
    readonly description?: string
    /** Why it is deprecated, when it is. */
    readonly deprecated?: string
  }
  & (
    | { readonly kind: "Type"; readonly type: string }
    | { readonly kind: "Field"; readonly type: string; readonly field: string }
    /** A field of an input object. */
    | { readonly kind: "InputField"; readonly type: string; readonly field: string }
    | { readonly kind: "EnumValue"; readonly type: string; readonly value: string }
    | { readonly kind: "FieldArgument"; readonly type: string; readonly field: string; readonly argument: string }
    | { readonly kind: "Directive"; readonly directive: string }
    | { readonly kind: "DirectiveArgument"; readonly directive: string; readonly argument: string }
  )

/** The coordinate cannot name anything in this schema. */
export class InvalidCoordinateError extends Schema.TaggedError<InvalidCoordinateError>()("InvalidCoordinateError", {
  /**
   * `parse` when the text is not a coordinate, and `resolve` when something
   * before the last name is missing or cannot have such a part.
   */
  phase: Schema.Literals(["parse", "resolve"]),
  message: Schema.String
}) {}

/** The whole grammar. It has no spaces, comments or other ignored characters. */
const grammar = /^(?:(?<type>[_A-Za-z]\w*)(?:\.(?<member>[_A-Za-z]\w*)(?:\((?<argument>[_A-Za-z]\w*):\))?)?|@(?<directive>[_A-Za-z]\w*)(?:\((?<directiveArgument>[_A-Za-z]\w*):\))?)$/

/**
 * Finds what a schema coordinate names, such as `User`, `User.name`,
 * `Query.user(id:)`, `Role.ADMIN`, `@owner` or `@owner(team:)`. It is for tools
 * that refer to a part of a schema.
 *
 * There is none when the schema lacks only the last name. It is an error when
 * what comes before that is missing, or cannot have such a part. Introspection
 * is no part of a schema here, such as `__Type` and `User.__typename`.
 */
export const resolveCoordinate = Effect.fnUntraced(function*(
  schema: CompiledSchema<unknown>,
  coordinate: string
): Effect.fn.Return<Option.Option<SchemaElement>, InvalidCoordinateError> {
  const unresolved = (message: string) => new InvalidCoordinateError({ phase: "resolve", message })
  const { directives, types } = schema[definition]
  const names = grammar.exec(coordinate)?.groups
  if (names === undefined) return yield* new InvalidCoordinateError({ phase: "parse", message: `${quote(coordinate)} is not a schema coordinate` })
  const { argument, directive, directiveArgument, member, type = "" } = names
  if (directive !== undefined) {
    const declared = directives.get(directive)
    if (directiveArgument === undefined) return element({ kind: "Directive", directive }, declared)
    if (declared === undefined) return yield* unresolved(`The schema has no directive ${quote(`@${directive}`)}`)
    return element({ kind: "DirectiveArgument", directive, argument: directiveArgument }, declared.args.get(directiveArgument))
  }
  // The types of introspection are beside those of the application.
  const declared = type.startsWith("__") ? undefined : types.get(type)
  if (member === undefined) return element({ kind: "Type", type }, declared)
  if (declared === undefined) return yield* unresolved(`The schema has no type ${quote(type)}`)
  if (declared.kind === "Object" || declared.kind === "Interface") {
    const field = declared.fields.get(member)
    if (argument === undefined) return element({ kind: "Field", type, field: member }, field)
    if (field === undefined) return yield* unresolved(`The type ${quote(type)} has no field ${quote(member)}`)
    return element({ kind: "FieldArgument", type, field: member, argument }, field.args.get(argument))
  }
  if (argument !== undefined) return yield* unresolved(`The type ${quote(type)} has no fields with arguments`)
  if (declared.kind === "InputObject") return element({ kind: "InputField", type, field: member }, declared.fields.get(member))
  if (declared.kind !== "Enum") return yield* unresolved(`The type ${quote(type)} has no fields or values`)
  const isValue = declared.definition.values.some(([value]) => value === member)
  return element({ kind: "EnumValue", type, value: member }, isValue ? { annotations: declared.valueAnnotations.get(member) } : undefined)
})

/** The element, when the schema has it. */
const element = (names: SchemaElement, declared: { readonly annotations?: AnnotationsPlan | undefined } | undefined): Option.Option<SchemaElement> => {
  if (declared === undefined) return Option.none()
  const { deprecated, description } = declared.annotations ?? {}
  return Option.some({
    ...names,
    ...(description === undefined ? {} : { description }),
    ...(deprecated === undefined ? {} : { deprecated })
  })
}
