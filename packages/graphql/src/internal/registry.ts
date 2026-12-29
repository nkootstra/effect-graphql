import { Effect, Formatter } from "effect"
import {
  definition,
  type FieldDefinition,
  type NamedDefinition,
  type ObjectDefinition,
  type OutputDefinition,
  type ScalarDefinition
} from "./definition.ts"

export interface Diagnostic {
  /** The declaration that is wrong, such as `User.name` or `User.name(first:)`. */
  readonly path: string
  readonly message: string
}

/** An object type with its fields read once, so that later changes to the declaration have no effect. */
export interface ObjectPlan<out R> {
  readonly kind: "Object"
  readonly name: string
  readonly fields: ReadonlyMap<string, FieldDefinition<never, R>>
}

/** Every named type that the schema reaches, by name. */
export type Registry<R> = ReadonlyMap<string, ObjectPlan<R> | ScalarDefinition>

const builtInScalars = new Set(["Int", "Float", "String", "Boolean", "ID"])

const namedType = <R>(type: OutputDefinition<R>): NamedDefinition<R> => {
  let current = type
  while (current.kind === "NonNull" || current.kind === "List") current = current.kind === "List" ? current.item : current.inner
  return current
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

  const named = new Map<string, NamedDefinition<R>>()
  /** Names the type that `path` refers to. */
  const intern = (type: NamedDefinition<R>, path: string) => {
    const known = named.get(type.name)
    if (known === undefined) named.set(type.name, type)
    else if (known !== type) report(path, `refers to a second type with the name ${JSON.stringify(type.name)}`)
  }

  const types = new Map<string, ObjectPlan<R> | ScalarDefinition>()
  intern(query, query.name)
  // A Map also visits the entries that are added during the loop. A second type
  // with a known name is not visited: a function that creates its type again
  // each time would never end.
  for (const [name, type] of named) {
    if (type.kind === "Scalar") {
      types.set(name, type)
      continue
    }
    checkName(name, name)
    if (builtInScalars.has(name)) report(name, "has the name of a built-in scalar")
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
    for (const [field, declaration] of fields) {
      const path = `${name}.${field}`
      checkName(path, field)
      // A record can have more entries than its type says.
      if (declaration?.output === undefined) {
        report(path, "is not a field")
        continue
      }
      const { args, output } = declaration
      intern(namedType(output), path)
      for (const [arg, input] of args) {
        const place = `${path}(${arg}:)`
        checkName(place, arg)
        const scalar = input?.kind === "NonNull" ? input.inner : input
        if (scalar?.kind === "Scalar") intern(scalar, place)
        else report(place, "is not an input type")
      }
    }
    types.set(name, { kind: "Object", name, fields })
  }
  return { diagnostics, types }
})
