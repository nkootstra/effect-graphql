import { Array as Arr } from "effect"
import type { ArgumentDefinition, DirectiveDefinition, InputDefinition, NullableInputDefinition } from "./definition.ts"
import { type AnnotationsPlan, type ArgumentPlan, type DirectivePlan, namedType, type Registry } from "./registry.ts"
import * as scalars from "./scalars.ts"

export const locations: ReadonlySet<string> = new Set([
  "QUERY", "MUTATION", "SUBSCRIPTION", "FIELD", "FRAGMENT_DEFINITION", "FRAGMENT_SPREAD", "INLINE_FRAGMENT", "VARIABLE_DEFINITION",
  "SCHEMA", "SCALAR", "OBJECT", "FIELD_DEFINITION", "ARGUMENT_DEFINITION", "INTERFACE", "UNION", "ENUM", "ENUM_VALUE", "INPUT_OBJECT", "INPUT_FIELD_DEFINITION", "DIRECTIVE_DEFINITION"
])

const required = (type: InputDefinition): InputDefinition => type.kind === "NonNull" ? type : { kind: "NonNull", inner: type }
const builtIn = (name: string, places: ReadonlyArray<string>, description: string, args: ReadonlyArray<readonly [string, ArgumentPlan]> = []): DirectivePlan => ({
  name,
  args: new Map(args),
  locations: places,
  isRepeatable: false,
  annotations: { description, applied: [] }
})
const condition = (description: string) => [["if", { type: required(scalars.Boolean), annotations: { description, applied: [] } }]] as const
const selections = ["FIELD", "FRAGMENT_SPREAD", "INLINE_FRAGMENT"]

/** The directives that every schema has. Options such as `deprecated` declare the last three. */
export const builtInDirectives: ReadonlyMap<string, DirectivePlan> = new Map([
  builtIn("skip", selections, "Leaves out a field or a fragment when the argument is true.", condition("Whether to leave it out.")),
  builtIn("include", selections, "Reads a field or a fragment only when the argument is true.", condition("Whether to read it.")),
  builtIn("deprecated", ["FIELD_DEFINITION", "ARGUMENT_DEFINITION", "INPUT_FIELD_DEFINITION", "ENUM_VALUE", "DIRECTIVE_DEFINITION"], "Marks a part of the schema that should no longer be used.", [
    ["reason", { type: required(scalars.String), defaultInput: { value: "No longer supported", size: 1, text: `"No longer supported"` }, annotations: { description: "Why, and what to use instead, as Markdown.", applied: [] } }]
  ]),
  builtIn("specifiedBy", ["SCALAR"], "Says where to read what the values of a scalar are.", [["url", { type: required(scalars.String), annotations: { description: "The URL of that text.", applied: [] } }]]),
  builtIn("oneOf", ["INPUT_OBJECT"], "Marks an input object of which exactly one field is given.")
].map((plan) => [plan.name, plan]))

const withDefault = (type: NullableInputDefinition, value: unknown, description: string): ArgumentDefinition =>
  ({ kind: "Place", type: { kind: "NonNull", inner: type }, default: { value }, annotations: { description, applied: [] } })
const incremental = (name: string, places: ReadonlyArray<string>, description: string, args: ReadonlyArray<readonly [string, ArgumentDefinition]>): DirectiveDefinition => ({
  kind: "Directive",
  name,
  read: () => ({
    args: new Map([
      ["if", withDefault(scalars.Boolean, true, "When it is false, this directive does nothing.")],
      ["label", { kind: "Place", type: scalars.String, annotations: { description: "A name for the part that comes later. It is unique in the document, and not a variable.", applied: [] } }],
      ...args
    ]),
    locations: places,
    isRepeatable: false,
    annotations: { description, applied: [] }
  })
})

export const defer = incremental("defer", ["FRAGMENT_SPREAD", "INLINE_FRAGMENT"], "Allows the fields of this fragment to come later than the rest of the response.", [])
export const stream = incremental("stream", ["FIELD"], "Allows the items of this list to come later than the rest of the response.", [
  ["initialCount", withDefault(scalars.Int, 0, "How many items come with the rest at least.")]
])

/** The directives of the proposal for incremental delivery. A schema has one when the application lists it, and no other directive may have its name. */
export const incrementalDirectives: ReadonlyMap<string, DirectiveDefinition> = new Map([defer, stream].map((directive) => [directive.name, directive]))

const appliedOf = ({ applied = [] }: Partial<AnnotationsPlan> = {}) => applied.map(({ name }) => `@${name}`)
const inArguments = (args: ReadonlyMap<string, ArgumentPlan>) =>
  [...args.values()].flatMap(({ annotations, type }) => [...appliedOf(annotations), ...Arr.fromNullishOr(namedType(type)).map(({ name }) => name)])

/** The directives that need themselves: by a directive on them or on their arguments, or by one in the types of their arguments. */
export const findDirectiveCycles = <R>(directives: ReadonlyMap<string, DirectivePlan>, types: Registry<R>): ReadonlyArray<string> => {
  /** What a type or a directive, which has an `@` in its name here, refers to. */
  const usesOf = (name: string): ReadonlyArray<string> => {
    if (name.startsWith("@")) {
      const directive = directives.get(name.slice(1))
      return directive === undefined ? [] : [...appliedOf(directive.annotations), ...inArguments(directive.args)]
    }
    const type = types.get(name)
    if (type === undefined) return []
    return [
      ...appliedOf(type.annotations),
      ...type.kind === "InputObject" ? inArguments(type.fields) : [],
      ...type.kind === "Enum" ? type.definition.values.flatMap(([value]) => appliedOf(type.valueAnnotations.get(value))) : []
    ]
  }
  return [...directives.keys()].filter((name) => {
    const reached = new Set(usesOf(`@${name}`))
    // A Set also visits the entries that are added during the loop.
    for (const next of reached) for (const use of usesOf(next)) reached.add(use)
    return reached.has(`@${name}`)
  })
}
