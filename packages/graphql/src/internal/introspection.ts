import { Array as Arr, Effect } from "effect"
import {
  type ArgumentDefinition,
  definition,
  type EnumDefinition,
  type FieldDeclarations,
  type FieldDefinition,
  type InputDefinition,
  type ListDefinition,
  type NonNullDefinition,
  type NullableDefinition,
  type ObjectDefinition,
  type OutputDefinition
} from "./definition.ts"
import { locations } from "./directives.ts"
import { enumDefinition } from "./enums.ts"
import type { ArgumentPlan, DirectivePlan, NamedPlan, Registry, SchemaPlan, SignaturePlan } from "./registry.ts"
import { Boolean as BooleanScalar, String as StringScalar } from "./scalars.ts"

/** A type with the schema that says what is in it. */
interface TypeView {
  readonly type: OutputDefinition<unknown> | InputDefinition | NamedPlan<unknown>
  readonly types: Registry<unknown>
}

/** A part of the schema that has a name, with the types that it can refer to. */
interface View<A> {
  readonly name: string
  readonly plan: A
  readonly types: Registry<unknown>
}
type Annotated = Pick<SchemaPlan<unknown>, "annotations">
type Filter = { readonly includeDeprecated: boolean }

const nonNull = <A extends NullableDefinition<never>>(inner: A): NonNullDefinition<A> => ({ kind: "NonNull", inner })
const listOf = <A extends OutputDefinition<never>>(item: A): NonNullDefinition<ListDefinition<NonNullDefinition<A>>> =>
  ({ kind: "NonNull", inner: { kind: "List", item: { kind: "NonNull", inner: item } } }) as NonNullDefinition<ListDefinition<NonNullDefinition<A>>>

const described = (description: string) => ({ annotations: { description, applied: [] } })

/** A field of an introspection type. It reads only the compiled schema, so it cannot fail. */
const field = <Parent, Args = never>(
  description: string,
  output: OutputDefinition<never>,
  read: (parent: Parent, args: Args) => unknown,
  args: ReadonlyArray<readonly [string, ArgumentDefinition]> = []
): { readonly [definition]: FieldDefinition<Parent, never> } => ({
  [definition]: {
    ...described(description),
    args: new Map(args),
    output,
    // Compilation gives the arguments the types that are declared here.
    resolve: (parent, given) => Effect.sync(() => read(parent, given as Args))
  }
})
const objectOf = (name: string, description: string, fields: () => FieldDeclarations<never>): ObjectDefinition<never> =>
  ({ kind: "Object", name, interfaces: [], fields, ...described(description) })

const includeDeprecated = [["includeDeprecated", {
  kind: "Place", type: { kind: "NonNull", inner: BooleanScalar }, default: { value: false }, ...described("Whether to also return those that are deprecated.")
}]] as const

/** The parts with these names, in the order of the declaration. */
const viewsOf = <A extends Annotated>(parts: ReadonlyMap<string, A>, types: Registry<unknown>, { includeDeprecated: all }: Filter): ReadonlyArray<View<A>> =>
  Arr.fromIterable(parts).flatMap(([name, plan]) => all || plan.annotations?.deprecated === undefined ? [{ name, plan, types }] : [])

const nameField = field("The name.", nonNull(StringScalar), ({ name }: View<unknown>) => name)
const descriptionField = field("The description, as Markdown.", StringScalar, ({ plan }: View<Annotated>) => plan.annotations?.description ?? null)
const deprecationFields = {
  isDeprecated: field("Whether it should no longer be used.", nonNull(BooleanScalar), ({ plan }: View<Annotated>) => plan.annotations?.deprecated !== undefined),
  deprecationReason: field("Why it is deprecated.", StringScalar, ({ plan }: View<Annotated>) => plan.annotations?.deprecated ?? null)
}

const enumOf = (name: string, description: string, values: ReadonlyArray<string>): EnumDefinition => ({
  ...enumDefinition(name, Object.fromEntries(values.map((value) => [value, value]))),
  ...described(description),
  valueAnnotations: new Map<string, never>()
})
const kinds = { Scalar: "SCALAR", Object: "OBJECT", Interface: "INTERFACE", Union: "UNION", Enum: "ENUM", InputObject: "INPUT_OBJECT", List: "LIST", NonNull: "NON_NULL" }
const TypeKind = enumOf("__TypeKind", "The kinds of types.", Object.values(kinds))
const DirectiveLocation = enumOf("__DirectiveLocation", "The places where a directive can be.", [...locations])

/** What the schema has for a named type. A list and a non-null type have nothing but the type inside. */
const planOf = ({ type, types }: TypeView) => type.kind === "List" || type.kind === "NonNull" ? undefined : types.get(type.name)
const namedView = (name: string, types: Registry<unknown>): ReadonlyArray<TypeView> => Arr.fromNullishOr(types.get(name)).map((type) => ({ type, types }))
const typesOf = (names: Iterable<string>, types: Registry<unknown>) => Arr.fromIterable(names).flatMap((name) => namedView(name, types))

const Type: ObjectDefinition<never> = objectOf("__Type", "A type: a named one, or a list or a non-null type around another type.", () => ({
  kind: field("What kind of type it is.", nonNull(TypeKind), ({ type }: TypeView) => kinds[type.kind]),
  name: field("The name, which a list and a non-null type do not have.", StringScalar, (view: TypeView) => planOf(view)?.name ?? null),
  description: field("The description, as Markdown.", StringScalar, (view: TypeView) => planOf(view)?.annotations?.description ?? null),
  specifiedByURL: field("Where to read what the values of a scalar are.", StringScalar, (view: TypeView) => {
    const plan = planOf(view)
    return plan?.kind === "Scalar" ? plan.definition.specifiedBy ?? null : null
  }),
  fields: field("The fields of an object type or an interface.", listOf(Field).inner, (view: TypeView, filter: Filter) => {
    const plan = planOf(view)
    return plan?.kind === "Object" || plan?.kind === "Interface" ? viewsOf<SignaturePlan<unknown>>(plan.fields, view.types, filter) : null
  }, includeDeprecated),
  interfaces: field("The interfaces that an object type or an interface implements.", listOf(Type).inner, (view: TypeView) => {
    const plan = planOf(view)
    return plan?.kind === "Object" || plan?.kind === "Interface" ? typesOf(plan.interfaces, view.types) : null
  }),
  possibleTypes: field("The object types that a value of an interface or a union can have.", listOf(Type).inner, (view: TypeView) => {
    const plan = planOf(view)
    return plan?.kind === "Interface" || plan?.kind === "Union" ? typesOf(plan.possible, view.types) : null
  }),
  enumValues: field("The values of an enum.", listOf(EnumValue).inner, (view: TypeView, filter: Filter) => {
    const plan = planOf(view)
    if (plan?.kind !== "Enum") return null
    return viewsOf(new Map<string, Annotated>(plan.definition.values.map(([name]) => {
      const annotations = plan.valueAnnotations.get(name)
      return [name, annotations === undefined ? {} : { annotations }]
    })), view.types, filter)
  }, includeDeprecated),
  inputFields: field("The fields of an input object.", listOf(InputValue).inner, (view: TypeView, filter: Filter) => {
    const plan = planOf(view)
    return plan?.kind === "InputObject" ? viewsOf(plan.fields, view.types, filter) : null
  }, includeDeprecated),
  ofType: field("The type inside a list or a non-null type.", Type, ({ type, types }: TypeView): TypeView | null =>
    type.kind === "List" ? { type: type.item, types } : type.kind === "NonNull" ? { type: type.inner, types } : null),
  isOneOf: field("Whether exactly one field of an input object is given.", BooleanScalar, (view: TypeView) => {
    const plan = planOf(view)
    return plan?.kind === "InputObject" ? plan.isOneOf : null
  })
}))

const InputValue = objectOf("__InputValue", "An argument, or a field of an input object.", () => ({
  name: nameField,
  description: descriptionField,
  type: field("Its type.", nonNull(Type), ({ plan, types }: View<ArgumentPlan>): TypeView => ({ type: plan.type, types })),
  defaultValue: field("The value that it has when it is left out, written in the GraphQL language.", StringScalar, ({ plan }: View<ArgumentPlan>) => plan.defaultInput?.text ?? null),
  ...deprecationFields
}))

const args = field("The arguments that it accepts.", listOf(InputValue), ({ plan, types }: View<Pick<SignaturePlan<unknown>, "args">>, filter: Filter) => viewsOf(plan.args, types, filter), includeDeprecated)

const Field = objectOf("__Field", "A field of an object type or an interface.", () => ({
  name: nameField,
  description: descriptionField,
  args,
  type: field("The type of its value.", nonNull(Type), ({ plan, types }: View<SignaturePlan<unknown>>): TypeView => ({ type: plan.output, types })),
  ...deprecationFields
}))

const EnumValue = objectOf("__EnumValue", "A value of an enum.", () => ({ name: nameField, description: descriptionField, ...deprecationFields }))

const Directive = objectOf("__Directive", "A directive that the schema has.", () => ({
  name: nameField,
  description: descriptionField,
  isRepeatable: field("Whether one place can have it more than once.", nonNull(BooleanScalar), ({ plan }: View<DirectivePlan>) => plan.isRepeatable),
  locations: field("The places where it can be.", listOf(DirectiveLocation), ({ plan }: View<DirectivePlan>) => plan.locations),
  args,
  ...deprecationFields
}))

const SchemaType = objectOf("__Schema", "Everything that clients can ask for: the types and the directives.", () => ({
  description: field("The description, as Markdown.", StringScalar, ({ annotations }: SchemaPlan<unknown>) => annotations?.description ?? null),
  types: field("All named types.", listOf(Type), ({ types }: SchemaPlan<unknown>) => typesOf(types.keys(), types)),
  queryType: field("The type that a query starts with.", nonNull(Type), ({ types }: SchemaPlan<unknown>) => namedView("Query", types)[0]),
  mutationType: field("The type that a mutation starts with.", Type, ({ operations, types }: SchemaPlan<unknown>) => operations.has("mutation") ? namedView("Mutation", types)[0] ?? null : null),
  subscriptionType: field("The type that a subscription starts with.", Type, ({ operations, types }: SchemaPlan<unknown>) => operations.has("subscription") ? namedView("Subscription", types)[0] ?? null : null),
  directives: field("All directives.", listOf(Directive), ({ directives, types }: SchemaPlan<unknown>, filter: Filter) => viewsOf(directives, types, filter), includeDeprecated)
}))

/** The types that every schema has for the fields below. */
export const introspectionTypes: ReadonlySet<unknown> = new Set([SchemaType, Type, Field, InputValue, EnumValue, Directive, TypeKind, DirectiveLocation])

/** The fields that a query can start with next to those of the application. `schema` gives the result of the compilation, which has these fields. */
export const introspectionFields = (schema: () => SchemaPlan<unknown>): FieldDeclarations<never> => ({
  __schema: field("The schema of this service.", nonNull(SchemaType), schema),
  __type: field("The type with this name.", Type, (_, { name }: { readonly name: string }) => namedView(name, schema().types)[0] ?? null, [
    ["name", { kind: "Place", type: { kind: "NonNull", inner: StringScalar }, ...described("The name of the type.") }]
  ])
})
