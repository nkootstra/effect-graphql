import { Effect, Schema } from "effect"
import type { Json } from "../../../../test/conformance/outcome.ts"
import * as Gql from "../../src/index.ts"

/** A schema that the library cannot declare yet, with the name of the feature that it needs. */
export class OutsideSubset extends Error {}

const outside: ReadonlyMap<string, string> = new Map([["directive", "directive definitions"]])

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
interface WithFields {
  readonly interfaces: ReadonlyArray<string>
  readonly fields: ReadonlyMap<string, FieldText>
}

type TypeText =
  | (WithFields & { readonly kind: "Object" })
  | (WithFields & { readonly kind: "Interface" })
  | { readonly kind: "Union"; readonly members: ReadonlyArray<string> }
  | { readonly kind: "Enum"; readonly values: ReadonlyArray<string> }
  | { readonly kind: "Scalar" }
  | { readonly kind: "InputObject"; readonly isOneOf: boolean; readonly fields: ReadonlyMap<string, ArgumentText> }

/** Reads the types of a schema definition that the library can declare, and refuses the rest by name. */
const readTypes = (text: string): ReadonlyMap<string, TypeText> => {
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
    return skip("=") ? { type, defaultValue: { value: readValue() } } : { type }
  }
  const readValue = (): Json => {
    if (skip("{")) {
      return Object.fromEntries(entries("}", () => {
        take(":")
        return readValue()
      }))
    }
    if (skip("[")) {
      const items: Array<Json> = []
      while (!skip("]")) items.push(readValue())
      return items
    }
    const token = take()
    // The value of an enum is its name here.
    return /^[A-Z_]/i.test(token) && !["true", "false", "null"].includes(token) ? token : JSON.parse(token) as Json
  }
  const readNames = (separator: string): ReadonlyArray<string> => {
    skip(separator)
    const names = [take()]
    while (skip(separator)) names.push(take())
    return names
  }
  const readField = (): FieldText => {
    const args = skip("(") ? entries(")", readArgument) : new Map<string, ArgumentText>()
    take(":")
    return { args, type: readType() }
  }

  const types = new Map<string, TypeText>()
  while (position < tokens.length) {
    if (skip("scalar")) {
      types.set(take(), { kind: "Scalar" })
      if (tokens[position] === "@") take()
      continue
    }
    if (skip("input")) {
      const name = take()
      const isOneOf = tokens[position] === "@" && tokens[position + 1] === "oneOf"
      if (isOneOf) position += 2
      take("{")
      types.set(name, { kind: "InputObject", isOneOf, fields: entries("}", readArgument) })
      continue
    }
    if (skip("enum")) {
      const name = take()
      take("{")
      types.set(name, { kind: "Enum", values: [...entries("}", () => undefined).keys()] })
      continue
    }
    if (skip("union")) {
      const name = take()
      take("=")
      types.set(name, { kind: "Union", members: readNames("|") })
      continue
    }
    const kind = skip("interface") ? "Interface" : "Object"
    if (kind === "Object") take("type")
    const name = take()
    if (name === "Mutation" || name === "Subscription") throw new OutsideSubset(`${name.toLowerCase()}s`)
    const interfaces = skip("implements") ? readNames("&") : []
    // A type can be written without fields, which is a mistake in the schema and not in the case.
    const hasFields = tokens[position] === "{" || (position < tokens.length && !["type", "interface", "union", "enum", "input", "scalar", "@"].includes(tokens[position] ?? ""))
    if (hasFields) take("{")
    types.set(name, { kind, interfaces, fields: hasFields ? entries("}", readField) : new Map() })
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
  const declared = new Map<string, Gql.ObjectType<never> | Gql.InputOutputType<never>>()

  const typeOf = (reference: TypeReference): Gql.InputOutputType<never> => {
    if (reference.kind === "List") return Gql.list(typeOf(reference.inner)) as unknown as Gql.InputOutputType<never>
    if (reference.kind === "NonNull") return Gql.nonNull(typeOf(reference.inner) as unknown as Gql.NullableInputOutputType<never>)
    if (Object.hasOwn(scalars, reference.name)) return scalars[reference.name as keyof typeof scalars] as unknown as Gql.InputOutputType<never>
    const type = declared.get(reference.name)
    if (type === undefined) throw new Error(`The schema has no type ${reference.name}`)
    return type as unknown as Gql.InputOutputType<never>
  }
  /** A default as a resolver receives it: text may leave out the brackets around one item. */
  const withBrackets = (value: Json, reference: TypeReference): Json => {
    if (value === null) return null
    if (reference.kind === "NonNull") return withBrackets(value, reference.inner)
    if (reference.kind === "List") return (Array.isArray(value) ? value as ReadonlyArray<Json> : [value]).map((item) => withBrackets(item, reference.inner))
    const type = types.get(reference.name)
    if (type?.kind !== "InputObject" || !isRecord(value)) return value
    return Object.fromEntries(Object.entries(value).map(([name, part]) => {
      const field = type.fields.get(name)
      return [name, field === undefined ? part : withBrackets(part, field.type)]
    }))
  }
  const argumentsOf = (args: ReadonlyMap<string, ArgumentText>) =>
    Object.fromEntries([...args].map(([name, { defaultValue, type }]) => {
      const input: Gql.InputType<unknown> = typeOf(type)
      return [name, defaultValue === undefined ? input : Gql.withDefault(input, withBrackets(defaultValue.value, type))] as const
    })) as Readonly<Record<string, Gql.NullableInputType<unknown>>>
  /** Gives each object in a value of an interface or a union the type that its `__typename` says. */
  const inType = (reference: TypeReference, value: unknown): unknown => {
    if (reference.kind === "NonNull") return inType(reference.inner, value)
    if (reference.kind === "List") return Array.isArray(value) ? (value as ReadonlyArray<unknown>).map((item) => inType(reference.inner, item)) : value
    const kind = types.get(reference.name)?.kind
    if ((kind !== "Interface" && kind !== "Union") || !isRecord(value)) return value
    const type = declared.get(String(value["__typename"]))
    return type === undefined ? value : Gql.as(type as Gql.ObjectType<unknown>, value)
  }
  const fieldsOf = (parentName: string, fields: ReadonlyMap<string, FieldText>, parentOf: (parent: unknown) => unknown) =>
    Object.fromEntries([...fields].map(([name, { args, type }]) => [
      name,
      Gql.field({
        args: argumentsOf(args) as Gql.Arguments,
        output: typeOf(type),
        resolve: (parent: unknown, received) =>
          Effect.suspend((): Effect.Effect<never, string> => {
            const give = onCall(`${parentName}.${name}`, parent)
            const source = parentOf(parent)
            const value = isRecord(source) ? source[name] ?? null : null
            if (isRecord(value) && typeof value["$error"] === "string") return Effect.fail(value["$error"])
            return Effect.succeed(inType(type, give(isRecord(value) && value["$arguments"] === true ? JSON.stringify(sorted(received as Json)) : value)) as never)
          }),
        errors: (message) => ({ message })
      })
    ]))

  /** An interface has to exist before the types that implement it, also when the text has it later. */
  const started = new Set<string>()
  const interfacesOf = ({ interfaces }: WithFields) => ({
    implements: interfaces.map((name) => {
      const type = types.get(name)
      if (type?.kind === "Interface") declareInterface(name, type)
      return declared.get(name) as unknown as Gql.InterfaceType<string>
    })
  })
  const declareInterface = (name: string, type: WithFields) => {
    if (started.has(name)) return
    // In a circle of interfaces, one of them misses the other.
    started.add(name)
    const signatures = () => Object.fromEntries([...type.fields].map(([field, { args, type: output }]) =>
      [field, Gql.signature({ args: argumentsOf(args) as Gql.Arguments, output: typeOf(output) })]))
    declared.set(name, Gql.interface(name, signatures, interfacesOf(type)) as unknown as Gql.ObjectType<never>)
  }
  const declareObject = (name: string, type: WithFields) =>
    declared.set(name, Gql.object(name, Schema.Unknown, () => fieldsOf(name, type.fields, (parent) => parent), interfacesOf(type)) as unknown as Gql.ObjectType<never>)

  for (const [name, type] of types) {
    if (name === "Query") continue
    if (type.kind === "Scalar") declared.set(name, Gql.scalar(name, { codec: Schema.Json }) as unknown as Gql.InputOutputType<never>)
    else if (type.kind === "InputObject") {
      const { fields, isOneOf } = type
      declared.set(name, (isOneOf ? Gql.oneOf(name, () => argumentsOf(fields) as Record<string, never>) : Gql.input(name, () => argumentsOf(fields))) as unknown as Gql.InputOutputType<never>)
    } else if (type.kind === "Enum") declared.set(name, Gql.enum(name, Object.fromEntries(type.values.map((value) => [value, value]))) as unknown as Gql.InputOutputType<never>)
    else if (type.kind === "Object") declareObject(name, type)
    else if (type.kind === "Interface") declareInterface(name, type)
    else declared.set(name, Gql.union(name, () => type.members.map((member) => declared.get(member) as Gql.ObjectType<never>)) as unknown as Gql.ObjectType<never>)
  }
  const query = types.get("Query")
  const objects = [...types].flatMap(([name, type]) => type.kind === "Object" && name !== "Query" ? [declared.get(name) as Gql.ObjectType<never>] : [])
  return Gql.schema({ query: fieldsOf("Query", query?.kind === "Object" ? query.fields : new Map(), () => root), types: objects })
}
