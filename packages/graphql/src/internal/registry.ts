import { Effect, Formatter } from "effect"
import { encodeInput, limitProblems, typeName } from "./coercion.ts"
import { findDefaultCycles, findUnbuildable } from "./input-cycles.ts"
import {
  type ArgumentDefinition,
  definition,
  type FieldDefinition,
  type EnumDefinition,
  type InputDefinition,
  type InputObjectDefinition,
  type LeafDefinition,
  type NamedDefinition,
  type ObjectDefinition,
  type OutputDefinition
} from "./definition.ts"
import { declaredIn } from "./record.ts"
import { builtInScalars, sizeOf } from "./scalars.ts"

export interface Diagnostic {
  /** The declaration that is wrong, such as `User.name` or `User.name(first:)`. */
  readonly path: string
  readonly message: string
}

/** An argument, or a field of an input object. */
export interface ArgumentPlan {
  readonly type: InputDefinition
  /**
   * The default as a client would send it. A copy is decoded for each value
   * that leaves it out, so that a resolver that changes its arguments changes no
   * other value. Only equal parts inside one default are the same object.
   */
  readonly defaultInput?: DefaultInput
}

export interface DefaultInput {
  readonly value: unknown
  /** How many values a copy of it has. */
  readonly size: number
}

export interface FieldPlan<out R> extends Omit<FieldDefinition<never, R>, "args"> {
  readonly args: ReadonlyMap<string, ArgumentPlan>
}

/** An object type with its fields read once, so that later changes to the declaration have no effect. */
export interface ObjectPlan<out R> {
  readonly kind: "Object"
  readonly name: string
  readonly fields: ReadonlyMap<string, FieldPlan<R>>
}

/** An input object with its fields read once. */
export interface InputObjectPlan {
  readonly kind: "InputObject"
  readonly name: string
  readonly isOneOf: boolean
  readonly fields: ReadonlyMap<string, ArgumentPlan>
  /** What other types refer to. */
  readonly definition: InputObjectDefinition
}

/** Every named type that the schema reaches, by name. */
export type Registry<R> = ReadonlyMap<string, ObjectPlan<R> | InputObjectPlan | LeafDefinition>

const namedKinds: ReadonlySet<unknown> = new Set<NamedDefinition<never>["kind"]>(["Scalar", "Enum", "InputObject", "Object"])

/** The type inside the lists and the `nonNull`s, or undefined for what is not a type. Code without types can declare that. */
export const namedType = <R>(type: OutputDefinition<R> | InputDefinition | undefined): NamedDefinition<R> | undefined => {
  let current = type
  let isNonNull = false
  while (current?.kind === "NonNull" || current?.kind === "List") {
    // The grammar has no type with two exclamation marks.
    if (isNonNull && current.kind === "NonNull") return undefined
    isNonNull = current.kind === "NonNull"
    current = current.kind === "List" ? current.item : current.inner
  }
  return current !== undefined && namedKinds.has(current.kind) ? current as NamedDefinition<R> : undefined
}

/**
 * Reads the fields of every object type that `query` reaches, and reports all
 * problems instead of only the first. A type gets its name before its fields are
 * read, so types can refer to each other and to themselves.
 */
export const makeRegistry = Effect.fnUntraced(function*<R>(query: ObjectDefinition<R>, largestDefault: number) {
  const diagnostics: Array<Diagnostic> = []
  const report = (path: string, message: string) => {
    diagnostics.push({ path, message })
  }
  const checkName = (path: string, name: string) => {
    if (!/^[_A-Za-z][_0-9A-Za-z]*$/.test(name)) report(path, `${JSON.stringify(name)} is not a valid name`)
    else if (name.startsWith("__")) report(path, `${JSON.stringify(name)} is reserved, because it starts with "__"`)
  }

  const checkEnum = ({ name, values }: EnumDefinition) => {
    if (values.length === 0) report(name, "has no values")
    const names = new Map<unknown, string>()
    for (const [key, value] of values) {
      const path = `${name}.${key}`
      checkName(path, key)
      if (key === "true" || key === "false" || key === "null") report(path, `${JSON.stringify(key)} cannot be the name of an enum value`)
      // Code without types can declare this. An object would only equal itself, and not a copy of it.
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") report(path, "has a value that is not a string, a number or a boolean")
      const other = names.get(value)
      if (other === undefined) names.set(value, key)
      else report(path, `has the same value as ${JSON.stringify(other)}`)
    }
  }

  const named = new Map<string, NamedDefinition<R>>()
  /** Names the type that `path` refers to. */
  const intern = (type: NamedDefinition<R>, path: string) => {
    const known = named.get(type.name)
    if (known === undefined) named.set(type.name, type)
    else if (known !== type) report(path, `refers to a second type with the name ${JSON.stringify(type.name)}`)
  }

  const defaults: Array<{ readonly plan: { -readonly [K in keyof ArgumentPlan]: ArgumentPlan[K] }; readonly value: unknown; readonly place: string }> = []
  /** Reads the declaration of an argument, or of a field of an input object. */
  const planArgument = (declared: ArgumentDefinition, place: string): ArgumentPlan | undefined => {
    const type = declared?.kind === "Default" ? declared.type : declared
    const inner = namedType(type)
    if (inner === undefined || inner.kind === "Object") {
      report(place, "is not an input type")
      return undefined
    }
    intern(inner, place)
    const plan = { type }
    // A default may be of a type whose fields are not read yet.
    if (declared.kind === "Default") defaults.push({ plan, value: declared.value, place })
    return plan
  }
  /** Runs a function of the declaration that gives its fields. The result is undefined when that fails. */
  const readFields = <A>(name: string, fields: () => Readonly<Record<string, { readonly [definition]: A }>>) =>
    Effect.sync(() => new Map(declaredIn(fields()))).pipe(
      Effect.catchDefect((defect) => {
        report(name, `its fields cannot be read: ${Formatter.format(defect)}`)
        return Effect.succeed(undefined)
      }),
      Effect.tap((found) => {
        if (found?.size === 0) report(name, "has no fields")
        return Effect.void
      })
    )

  const types = new Map<string, ObjectPlan<R> | InputObjectPlan | LeafDefinition>()
  intern(query, query.name)
  // A Map also visits the entries that are added during the loop. A second type
  // with a known name is not visited: a function that creates its type again
  // each time would never end.
  for (const [name, type] of named) {
    if (type !== builtInScalars.get(name)) {
      checkName(name, name)
      if (builtInScalars.has(name)) report(name, "has the name of a built-in scalar")
    }
    if (type.kind === "InputObject") {
      const fields = new Map<string, ArgumentPlan>()
      for (const [field, declared] of (yield* readFields(name, type.fields)) ?? []) {
        const path = `${name}.${field}`
        checkName(path, field)
        const plan = planArgument(declared, path)
        if (plan === undefined) continue
        fields.set(field, plan)
        if (!type.isOneOf) continue
        if (plan.type.kind === "NonNull") report(path, "cannot be nonNull, because only one field of a OneOf input object is given")
        if (declared.kind === "Default") report(path, "cannot have a default, because only one field of a OneOf input object is given")
      }
      types.set(name, { kind: "InputObject", name, isOneOf: type.isOneOf, fields, definition: type })
      continue
    }
    if (type.kind !== "Object") {
      if (type.kind === "Enum") checkEnum(type)
      types.set(name, type)
      continue
    }
    const fields = yield* readFields(name, type.fields)
    if (fields === undefined) continue
    const plans = new Map<string, FieldPlan<R>>()
    for (const [field, declaration] of fields) {
      const path = `${name}.${field}`
      checkName(path, field)
      // A record can have more entries than its type says.
      if (declaration?.resolve === undefined) {
        report(path, "is not a field")
        continue
      }
      const { args, output, resolve } = declaration
      const outputType = namedType(output)
      if (outputType === undefined || outputType.kind === "InputObject") report(path, "does not have an output type")
      else intern(outputType, path)
      const argPlans = new Map<string, ArgumentPlan>()
      for (const [arg, input] of args) {
        const place = `${path}(${arg}:)`
        checkName(place, arg)
        const plan = planArgument(input, place)
        if (plan !== undefined) argPlans.set(arg, plan)
      }
      plans.set(field, { args: argPlans, output, resolve })
    }
    types.set(name, { kind: "Object", name, fields: plans })
  }

  const inputs = [...types.values()].filter((type) => type.kind === "InputObject")
  for (const name of findUnbuildable(inputs)) report(name, "has no finite value, because the fields that it needs contain each other without end")
  // Encodes each default, so that later changes to it have no effect.
  // A default can be an object that leaves out a field with a default, which may be encoded later than this one.
  for (const { plan } of defaults) plan.defaultInput = { value: null, size: 1 }
  for (const { place, plan, value } of defaults) {
    yield* Effect.suspend(() => encodeInput(types, plan.type, value)).pipe(
      Effect.match({
        onFailure: ({ message }) =>
          report(place, `has a default that ${Object.values(limitProblems).includes(message) ? message : `is not a valid ${typeName(plan.type)}`}`),
        onSuccess: (input) => {
          const size = sizeOf(input)
          if (size > largestDefault) report(place, `has a default with ${size} values, which is more than limits.inputs allows for a whole request`)
          plan.defaultInput = { value: input, size }
        }
      }),
      // Reading the default can run code of the application, such as a getter.
      Effect.catchDefect(() => Effect.sync(() => report(place, `has a default that is not a valid ${typeName(plan.type)}`)))
    )
  }
  for (const place of findDefaultCycles(inputs)) report(place, "has a default that contains itself, through the defaults of the fields that it leaves out")
  return { diagnostics, types }
})
