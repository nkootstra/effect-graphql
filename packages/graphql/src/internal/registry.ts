import { Effect, Formatter } from "effect"
import { decodeInput, encodeInput, typeName } from "./coercion.ts"
import {
  type ArgumentDefinition,
  definition,
  type FieldDefinition,
  type EnumDefinition,
  type InputDefinition,
  type LeafDefinition,
  type NamedDefinition,
  type ObjectDefinition,
  type OutputDefinition
} from "./definition.ts"
import { builtInScalars, copyJson } from "./scalars.ts"

export interface Diagnostic {
  /** The declaration that is wrong, such as `User.name` or `User.name(first:)`. */
  readonly path: string
  readonly message: string
}

export interface ArgumentPlan {
  readonly type: InputDefinition
  /**
   * The default as a client would send it. A copy is decoded for each use, so
   * that a resolver that changes its arguments changes no other request.
   */
  readonly defaultInput?: { readonly value: unknown }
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

/** Every named type that the schema reaches, by name. */
export type Registry<R> = ReadonlyMap<string, ObjectPlan<R> | LeafDefinition>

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
  return current?.kind === "Scalar" || current?.kind === "Enum" || current?.kind === "Object" ? current : undefined
}

/**
 * Reads the fields of every object type that `query` reaches, and reports all
 * problems instead of only the first. A type gets its name before its fields are
 * read, so types can refer to each other and to themselves.
 */
export const makeRegistry = Effect.fnUntraced(function*<R>(query: ObjectDefinition<R>) {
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

  /** Encodes the default, so that later changes to it have no effect. */
  const planArgument = (declared: ArgumentDefinition, type: InputDefinition, place: string): Effect.Effect<ArgumentPlan> =>
    declared.kind !== "Default" ? Effect.succeed({ type }) : Effect.suspend(() => encodeInput(type, declared.value)).pipe(
      // A codec may give back the object that it got.
      Effect.map(copyJson),
      // A codec of the application may refuse what it encoded itself.
      Effect.tap((value) => decodeInput(type, value)),
      Effect.map((value) => ({ type, defaultInput: { value } })),
      // Reading the default can run code of the application, such as a getter.
      Effect.catchCause(() => {
        report(place, `has a default that is not a valid ${typeName(type)}`)
        return Effect.succeed({ type })
      })
    )

  const types = new Map<string, ObjectPlan<R> | LeafDefinition>()
  intern(query, query.name)
  // A Map also visits the entries that are added during the loop. A second type
  // with a known name is not visited: a function that creates its type again
  // each time would never end.
  for (const [name, type] of named) {
    if (type !== builtInScalars.get(name)) {
      checkName(name, name)
      if (builtInScalars.has(name)) report(name, "has the name of a built-in scalar")
    }
    if (type.kind !== "Object") {
      if (type.kind === "Enum") checkEnum(type)
      types.set(name, type)
      continue
    }
    const fields = yield* Effect.sync(() =>
      new Map(Object.entries(type.fields()).map(([field, value]) => [field, value?.[definition]] as const))
    ).pipe(
      Effect.catchDefect((defect) => {
        report(name, `its fields cannot be read: ${Formatter.format(defect)}`)
        return Effect.succeed(undefined)
      })
    )
    if (fields === undefined) continue
    if (fields.size === 0) report(name, "has no fields")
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
      if (outputType === undefined) report(path, "does not have an output type")
      else intern(outputType, path)
      const argPlans = new Map<string, ArgumentPlan>()
      for (const [arg, input] of args) {
        const place = `${path}(${arg}:)`
        checkName(place, arg)
        const inputType = input?.kind === "Default" ? input.type : input
        const leaf = namedType(inputType)
        if (leaf === undefined || leaf.kind === "Object") {
          report(place, "is not an input type")
          continue
        }
        intern(leaf, place)
        argPlans.set(arg, yield* planArgument(input, inputType, place))
      }
      plans.set(field, { args: argPlans, output, resolve })
    }
    types.set(name, { kind: "Object", name, fields: plans })
  }
  return { diagnostics, types }
})
