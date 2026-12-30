import { Effect, Schema } from "effect"
import type { Json } from "../../../../test/conformance/outcome.ts"
import * as Gql from "../../src/index.ts"

/** A schema that the library cannot declare yet, with the name of the feature that it needs. */
export class OutsideSubset extends Error {}

const outside: ReadonlyMap<string, string> = new Map([
  ["input", "input objects"],
  ["enum", "enums"],
  ["interface", "interfaces"],
  ["union", "unions"],
  ["scalar", "custom scalars"],
  ["directive", "directive definitions"]
])

type TypeReference =
  | { readonly kind: "Named"; readonly name: string }
  | { readonly kind: "List"; readonly inner: TypeReference }
  | { readonly kind: "NonNull"; readonly inner: TypeReference }
interface ArgumentText {
  readonly type: TypeReference
  readonly defaultValue?: { readonly value: Json }
}
interface FieldText {
  readonly args: ReadonlyMap<string, ArgumentText>
  readonly type: TypeReference
}

/** Reads the object types of a schema definition. It knows nothing else, and refuses the rest by name. */
const readTypes = (text: string): ReadonlyMap<string, ReadonlyMap<string, FieldText>> => {
  const tokens = text.match(/"[^"]*"|-?\d+(?:\.\d+)?|\w+|[^\s,]/g) ?? []
  let position = 0
  const take = (expected?: string): string => {
    const token = tokens[position++]
    if (token === "@") throw new OutsideSubset("directives in a schema")
    if (token !== undefined && (expected === undefined || token === expected)) return token
    const feature = outside.get(token ?? "")
    if (feature !== undefined) throw new OutsideSubset(feature)
    throw new Error(`Expected ${expected ?? "more"}, found ${token ?? "the end"} in ${text}`)
  }
  const skip = (token: string): boolean => tokens[position] === token && position++ >= 0
  const entries = <A>(close: string, read: () => A): ReadonlyMap<string, A> => {
    const found = new Map<string, A>()
    while (!skip(close)) found.set(take(), read())
    return found
  }
  const readType = (): TypeReference => {
    let type: TypeReference
    if (skip("[")) {
      type = { kind: "List", inner: readType() }
      take("]")
    } else type = { kind: "Named", name: take() }
    return skip("!") ? { kind: "NonNull", inner: type } : type
  }
  const readArgument = (): ArgumentText => {
    take(":")
    const type = readType()
    if (!skip("=")) return { type }
    if (tokens[position] !== "[") return { type, defaultValue: { value: JSON.parse(take()) as Json } }
    const items: Array<Json> = []
    for (take("["); !skip("]");) items.push(JSON.parse(take()) as Json)
    return { type, defaultValue: { value: items } }
  }
  const readField = (): FieldText => {
    const args = skip("(") ? entries(")", readArgument) : new Map<string, ArgumentText>()
    take(":")
    return { args, type: readType() }
  }

  const types = new Map<string, ReadonlyMap<string, FieldText>>()
  while (position < tokens.length) {
    take("type")
    const name = take()
    if (name === "Mutation" || name === "Subscription") throw new OutsideSubset(`${name.toLowerCase()}s`)
    take("{")
    types.set(name, entries("}", readField))
  }
  return types
}

export const isRecord = (value: unknown): value is Readonly<Record<string, Json>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const sorted = (value: Json): Json => {
  if (Array.isArray(value)) return (value as ReadonlyArray<Json>).map(sorted)
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.keys(value).toSorted().map((key) => [key, sorted(value[key] ?? null)]))
}

const scalars = { Int: Gql.Int, Float: Gql.Float, String: Gql.String, Boolean: Gql.Boolean, ID: Gql.ID }

/**
 * Declares a schema with the public API. Its resolvers read `root`, as the
 * cases describe, and tell `onCall` that they ran, and for which object. What it
 * returns gets the value of the field, and gives the value that the library gets.
 *
 * The types come from text, so TypeScript cannot know what they accept.
 */
export const declareSchema = (text: string, root: Json, onCall: (field: string, parent: unknown) => (value: Json) => unknown): Gql.SchemaDefinition<never> => {
  const types = readTypes(text)
  const objects = new Map<string, Gql.ObjectType<never>>()

  const typeOf = (reference: TypeReference): Gql.InputOutputType<never> => {
    if (reference.kind === "List") return Gql.list(typeOf(reference.inner)) as unknown as Gql.InputOutputType<never>
    if (reference.kind === "NonNull") return Gql.nonNull(typeOf(reference.inner) as unknown as Gql.NullableInputOutputType<never>)
    if (Object.hasOwn(scalars, reference.name)) return scalars[reference.name as keyof typeof scalars] as unknown as Gql.InputOutputType<never>
    const type = objects.get(reference.name)
    if (type === undefined) throw new Error(`The schema has no type ${reference.name}`)
    return type as unknown as Gql.InputOutputType<never>
  }
  const fieldsOf = (parentName: string, fields: ReadonlyMap<string, FieldText>, parentOf: (parent: unknown) => unknown) =>
    Object.fromEntries([...fields].map(([name, { args, type }]) => [
      name,
      Gql.field({
        args: Object.fromEntries([...args].map(([arg, { defaultValue, type: argType }]) => {
          const input: Gql.InputType<unknown> = typeOf(argType)
          return [arg, defaultValue === undefined ? input : Gql.withDefault(input, defaultValue.value)] as const
        })) as Gql.Arguments,
        output: typeOf(type),
        resolve: (parent: unknown, received) =>
          Effect.suspend((): Effect.Effect<never, string> => {
            const give = onCall(`${parentName}.${name}`, parent)
            const source = parentOf(parent)
            const value = isRecord(source) ? source[name] ?? null : null
            if (isRecord(value) && typeof value["$error"] === "string") return Effect.fail(value["$error"])
            return Effect.succeed(give(isRecord(value) && value["$arguments"] === true ? JSON.stringify(sorted(received as Json)) : value) as never)
          }),
        errors: (message) => ({ message })
      })
    ]))

  for (const [name, fields] of types) {
    if (name === "Query") continue
    objects.set(name, Gql.object(name, Schema.Unknown, () => fieldsOf(name, fields, (parent) => parent)) as Gql.ObjectType<never>)
  }
  return Gql.schema({ query: fieldsOf("Query", types.get("Query") ?? new Map(), () => root) })
}
