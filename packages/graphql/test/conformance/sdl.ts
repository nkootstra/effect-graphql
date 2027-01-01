import { Effect, Schema, Stream } from "effect"
import { isDeepStrictEqual } from "node:util"
import { incremental } from "../../../../test/conformance/generated.ts"
import type { EngineInput, Json } from "../../../../test/conformance/outcome.ts"
import type { Recorder } from "../../../../test/conformance/recorder.ts"
import * as Gql from "../../src/index.ts"

/** A schema that the library cannot declare yet, with the name of the feature that it needs. */
export class OutsideSubset extends Error {}

type TypeReference =
  | { readonly kind: "Named"; readonly name: string }
  | { readonly kind: "List"; readonly inner: TypeReference }
  | { readonly kind: "NonNull"; readonly inner: TypeReference }
interface AppliedText {
  readonly name: string
  readonly args: Readonly<Record<string, Json>>
}
interface Annotated {
  readonly description?: string
  readonly applied: ReadonlyArray<AppliedText>
}
interface ArgumentText extends Annotated {
  readonly type: TypeReference
  readonly defaultValue?: { readonly value: Json }
}
interface FieldText extends Annotated {
  readonly args: ReadonlyMap<string, ArgumentText>
  readonly type: TypeReference
}
interface WithFields {
  readonly interfaces: ReadonlyArray<string>
  readonly fields: ReadonlyMap<string, FieldText>
}

interface DirectiveText extends Annotated {
  readonly args: ReadonlyMap<string, ArgumentText>
  readonly isRepeatable: boolean
  readonly locations: ReadonlyArray<string>
}

/** TypeScript cannot know from text where a directive can be. */
type AnyDirective = Gql.DirectiveType<Gql.SchemaLocation, Record<string, never>>

type TypeText = Annotated & (
  | (WithFields & { readonly kind: "Object" })
  | (WithFields & { readonly kind: "Interface" })
  | { readonly kind: "Union"; readonly members: ReadonlyArray<string> }
  | { readonly kind: "Enum"; readonly values: ReadonlyMap<string, Annotated> }
  | { readonly kind: "Scalar" }
  | { readonly kind: "InputObject"; readonly isOneOf: boolean; readonly fields: ReadonlyMap<string, ArgumentText> }
)

/** Reads the types and directives of a schema definition that the library can declare, and refuses the rest by name. */
const readTypes = (text: string): { readonly types: ReadonlyMap<string, TypeText>; readonly directives: ReadonlyMap<string, DirectiveText>; readonly roots: ReadonlySet<string>; readonly schema: Annotated } => {
  const tokens = text.match(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|\w+|[^\s,]/g) ?? []
  let position = 0
  const take = (expected?: string): string => {
    const token = tokens[position++]
    if (token !== undefined && (expected === undefined || token === expected)) return token
    throw new Error(`Expected ${expected ?? "more"}, found ${token ?? "the end"} in ${text}`)
  }
  const skip = (token: string): boolean => tokens[position] === token && position++ >= 0
  const entries = <A>(close: string, read: () => A): ReadonlyMap<string, A> => {
    const found = new Map<string, A>()
    while (!skip(close)) found.set(take(), read())
    return found
  }
  /** The text before a part of the schema, which is a string in quotes here and never a block string. */
  const readDescription = (): { readonly description?: string } =>
    tokens[position]?.startsWith("\"") === true ? { description: JSON.parse(take()) as string } : {}
  const parts = <A extends Annotated>(close: string, read: () => A): ReadonlyMap<string, A> => {
    const found = new Map<string, A>()
    while (!skip(close)) {
      const description = readDescription()
      found.set(take(), { ...read(), ...description })
    }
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
    const defaultValue = skip("=") ? { defaultValue: { value: readValue() } } : {}
    return { type, ...defaultValue, applied: readApplied() }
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
  const readApplied = (): ReadonlyArray<AppliedText> => {
    const applied: Array<AppliedText> = []
    while (skip("@")) {
      const name = take()
      const args = skip("(") ? entries(")", () => {
        take(":")
        return readValue()
      }) : []
      applied.push({ name, args: Object.fromEntries(args) })
    }
    return applied
  }
  const readArguments = () => skip("(") ? parts(")", readArgument) : new Map<string, ArgumentText>()
  const readNames = (separator: string): ReadonlyArray<string> => {
    skip(separator)
    const names = [take()]
    while (skip(separator)) names.push(take())
    return names
  }
  const readField = (): FieldText => {
    const args = readArguments()
    take(":")
    return { args, type: readType(), applied: readApplied() }
  }

  const types = new Map<string, TypeText>()
  const directives = new Map<string, DirectiveText>()
  let schema: Annotated | undefined
  /** The operations of the schema definition. Each of them starts with the type that has its name. */
  let operations: ReadonlySet<string> | undefined
  while (position < tokens.length) {
    const description = readDescription()
    if (skip("schema")) {
      schema = { applied: readApplied(), ...description }
      take("{")
      const found = new Set<string>()
      while (!skip("}")) {
        const operation = take()
        take(":")
        const type = take()
        if (rootNames.get(operation) !== type) throw new OutsideSubset(`the type ${type} for the operation ${operation}`)
        found.add(operation)
      }
      operations = found
      continue
    }
    if (skip("directive")) {
      take("@")
      const name = take()
      const args = readArguments()
      const applied = readApplied()
      const isRepeatable = skip("repeatable")
      take("on")
      directives.set(name, { ...description, args, applied, isRepeatable, locations: readNames("|") })
      continue
    }
    if (skip("scalar")) {
      types.set(take(), { ...description, kind: "Scalar", applied: readApplied() })
      continue
    }
    if (skip("input")) {
      const name = take()
      const applied = readApplied()
      take("{")
      types.set(name, { ...description, kind: "InputObject", applied, isOneOf: applied.some((other) => other.name === "oneOf"), fields: parts("}", readArgument) })
      continue
    }
    if (skip("enum")) {
      const name = take()
      const applied = readApplied()
      take("{")
      types.set(name, { ...description, kind: "Enum", applied, values: parts("}", () => ({ applied: readApplied() })) })
      continue
    }
    if (skip("union")) {
      const name = take()
      const applied = readApplied()
      take("=")
      types.set(name, { ...description, kind: "Union", applied, members: readNames("|") })
      continue
    }
    const kind = skip("interface") ? "Interface" : "Object"
    if (kind === "Object") take("type")
    const name = take()
    const interfaces = skip("implements") ? readNames("&") : []
    const applied = readApplied()
    // A type can be written without fields, which is a mistake in the schema and not in the case.
    const hasFields = tokens[position] === "{" || (position < tokens.length && !tokens[position]?.startsWith("\"") && !["type", "interface", "union", "enum", "input", "scalar", "directive", "schema"].includes(tokens[position] ?? ""))
    if (hasFields) take("{")
    types.set(name, { ...description, kind, interfaces, applied, fields: hasFields ? parts("}", readField) : new Map() })
  }
  // Without a schema definition, a type with one of these names is the root of such operations.
  const isRoot = (operation: string) => operations?.has(operation) ?? types.has(rootNames.get(operation) ?? "")
  const roots = new Set(["query", "mutation", "subscription"].filter(isRoot).map((operation) => rootNames.get(operation) ?? ""))
  refuseUnreachable(types, directives, roots)
  return { directives, roots, schema: schema ?? { applied: [] }, types }
}

const rootNames: ReadonlyMap<string, string> = new Map([["query", "Query"], ["mutation", "Mutation"], ["subscription", "Subscription"]])

/** The library only has the types that something refers to, and makes the root types itself. Another schema would run without this. */
const refuseUnreachable = (types: ReadonlyMap<string, TypeText>, directives: ReadonlyMap<string, DirectiveText>, roots: ReadonlySet<string>) => {
  for (const name of roots) {
    const root = types.get(name)
    if (root !== undefined && (root.description !== undefined || root.applied.length > 0 || (root.kind === "Object" && root.interfaces.length > 0))) {
      throw new OutsideSubset(`a description, directives or interfaces on ${name}`)
    }
  }
  const reached = new Set([...types].flatMap(([name, { kind }]) => kind === "Object" ? [name] : []))
  const reach = (reference: TypeReference) => {
    let inner = reference
    while (inner.kind !== "Named") inner = inner.inner
    reached.add(inner.name)
  }
  const reachArguments = (args: ReadonlyMap<string, ArgumentText>) => {
    for (const { type } of args.values()) reach(type)
  }
  for (const { args } of directives.values()) reachArguments(args)
  // A Set also visits the names that are added during the loop.
  for (const name of reached) {
    const type = types.get(name)
    if (type?.kind === "InputObject") reachArguments(type.fields)
    if (type?.kind === "Union") for (const member of type.members) reached.add(member)
    if (type?.kind !== "Object" && type?.kind !== "Interface") continue
    for (const other of type.interfaces) reached.add(other)
    for (const field of type.fields.values()) {
      reach(field.type)
      reachArguments(field.args)
    }
  }
  for (const name of types.keys()) if (!reached.has(name)) throw new OutsideSubset(`the type ${name}, which nothing refers to`)
}

/** The directives that the library declares itself, and the text that means each of them. */
const ownDirectives: ReadonlyMap<string, { readonly text: DirectiveText | undefined; readonly declared: AnyDirective }> = new Map(
  Object.entries({ defer: Gql.defer, stream: Gql.stream }).map(([name, declared]) => [name, { text: readTypes(incremental).directives.get(name), declared: declared as unknown as AnyDirective }])
)

export const isRecord = (value: unknown): value is Readonly<Record<string, Json>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const sorted = (value: Json): Json => {
  if (Array.isArray(value)) return (value as ReadonlyArray<Json>).map(sorted)
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.keys(value).toSorted().map((key) => [key, sorted(value[key] ?? null)]))
}

const scalars = { Int: Gql.Int, Float: Gql.Float, String: Gql.String, Boolean: Gql.Boolean, ID: Gql.ID }

/** What the source of a subscription does, and what to call when it is released. */
interface DeclaredSource extends NonNullable<EngineInput["source"]> {
  readonly onRelease: () => void
}

/**
 * Declares a schema with the public API. Its resolvers read `root`, as the
 * cases describe, and tell `onCall` that they ran, and for which object. What it
 * returns gets the value of the field, and gives the value that the library gets.
 *
 * The types come from text, so TypeScript cannot know what they accept.
 */
export const declareSchema = (text: string, root: Json, { onCall, whenCalled }: Pick<Recorder, "onCall" | "whenCalled">, { events, fails, onRelease }: DeclaredSource = { events: [], onRelease: () => {} }): Gql.SchemaDefinition<never> => {
  const { directives, roots, schema, types } = readTypes(text)
  const declared = new Map<string, Gql.ObjectType<never> | Gql.InputOutputType<never>>()

  const declaredDirectives = new Map<string, AnyDirective>()
  /** The library writes these three itself, for what an option says. */
  const annotationsOf = ({ applied, description }: Annotated) => {
    const builtIn = (name: string, arg: string) => {
      const found = applied.find((other) => other.name === name)
      if (found === undefined) return undefined
      // Without a URL there is nothing to say, and the library has to refuse that.
      return (Object.hasOwn(found.args, arg) || name === "specifiedBy" ? found.args[arg] ?? null : "No longer supported") as string
    }
    const deprecated = builtIn("deprecated", "reason")
    const specifiedBy = builtIn("specifiedBy", "url")
    return {
      ...(description === undefined ? {} : { description }),
      ...(deprecated === undefined ? {} : { deprecated }),
      ...(specifiedBy === undefined ? {} : { specifiedBy }),
      appliedDirectives: applied.flatMap(({ args, name }) =>
        ["deprecated", "specifiedBy", "oneOf"].includes(name) ? [] : [Gql.apply(declaredDirectives.get(name) as AnyDirective, Object.fromEntries(Object.entries(args).map(([arg, value]) => {
          const type = directives.get(name)?.args.get(arg)?.type
          return [arg, type === undefined ? value : withBrackets(value, type)]
        })) as Record<string, never>)])
    }
  }

  const typeOf = (reference: TypeReference): Gql.InputOutputType<never> => {
    if (reference.kind === "List") return Gql.list(typeOf(reference.inner)) as unknown as Gql.InputOutputType<never>
    if (reference.kind === "NonNull") return Gql.nonNull(typeOf(reference.inner) as unknown as Gql.NullableInputOutputType<never>)
    if (Object.hasOwn(scalars, reference.name)) return scalars[reference.name as keyof typeof scalars] as unknown as Gql.InputOutputType<never>
    const type = declared.get(reference.name)
    if (type === undefined) throw new Error(`The schema has no type ${reference.name}`)
    return type as unknown as Gql.InputOutputType<never>
  }
  /** A default, or an argument of an applied directive, as TypeScript code gives it: text may leave out the brackets around one item. */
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
    Object.fromEntries([...args].map(([name, argument]) => {
      const input: Gql.InputType<unknown> = typeOf(argument.type)
      return [name, Gql.annotate(argument.defaultValue === undefined ? input : Gql.withDefault(input, withBrackets(argument.defaultValue.value, argument.type)) as unknown as Gql.InputType<unknown>, annotationsOf(argument))] as const
    })) as unknown as Readonly<Record<string, Gql.NullableInputType<unknown>>>
  /** Gives each object in a value of an interface or a union the type that its `__typename` says. */
  const inType = (reference: TypeReference, value: unknown): unknown => {
    if (reference.kind === "NonNull") return inType(reference.inner, value)
    if (reference.kind === "List") return Array.isArray(value) ? (value as ReadonlyArray<unknown>).map((item) => inType(reference.inner, item)) : value
    const kind = types.get(reference.name)?.kind
    if ((kind !== "Interface" && kind !== "Union") || !isRecord(value)) return value
    const type = declared.get(String(value["__typename"]))
    return type === undefined ? value : Gql.as(type as Gql.ObjectType<unknown>, value)
  }
  const optionsOfField = (parentName: string, name: string, { args, type, ...annotated }: FieldText, parentOf: (parent: unknown) => unknown) => ({
        ...annotationsOf(annotated),
        args: argumentsOf(args) as Gql.Arguments,
        output: typeOf(type),
        resolve: (parent: unknown, received: unknown) =>
          Effect.suspend((): Effect.Effect<never, string> => {
            const give = onCall(`${parentName}.${name}`, parent)
            const source = parentOf(parent)
            const value = isRecord(source) ? source[name] ?? null : null
            if (isRecord(value) && typeof value["$error"] === "string") return Effect.fail(value["$error"])
            const after = isRecord(value) ? value["$after"] : undefined
            if (isRecord(value) && typeof after === "string") {
              return Effect.callback<never>((resume) => whenCalled(after, () => resume(Effect.succeed(inType(type, give(value["$value"] ?? null)) as never))))
            }
            return Effect.succeed(inType(type, give(isRecord(value) && value["$arguments"] === true ? JSON.stringify(sorted(received as Json)) : value)) as never)
          }),
        errors: (message: string) => ({ message })
  })
  const fieldsOf = (parentName: string, fields: ReadonlyMap<string, FieldText>, parentOf: (parent: unknown) => unknown) =>
    Object.fromEntries([...fields].map(([name, field]) => [name, Gql.field(optionsOfField(parentName, name, field, parentOf))]))
  /** Every field has the source of the case, whose events are the root values. */
  const subscriptionFields = () => {
    const type = types.get("Subscription")
    return Object.fromEntries([...type?.kind === "Object" ? type.fields : []].map(([name, field]) => [
      name,
      Gql.subscription({
        ...optionsOfField("Subscription", name, field, (event) => event),
        subscribe: () => fails === "creation" ? Effect.fail("There is no source") : Effect.as(
          Effect.addFinalizer(() => Effect.sync(onRelease)),
          Stream.concat(Stream.fromIterable(events), fails === "end" ? Stream.fail("The source failed") : Stream.empty)
        )
      })
    ]))
  }

  /** An interface has to exist before the types that implement it, also when the text has it later. */
  const started = new Set<string>()
  const optionsOf = ({ interfaces, ...annotated }: WithFields & Annotated) => ({
    ...annotationsOf(annotated),
    implements: interfaces.map((name) => {
      const type = types.get(name)
      if (type?.kind === "Interface") declareInterface(name, type)
      return declared.get(name) as unknown as Gql.InterfaceType<string>
    })
  })
  const declareInterface = (name: string, type: WithFields & Annotated) => {
    if (started.has(name)) return
    // In a circle of interfaces, one of them misses the other.
    started.add(name)
    const signatures = () => Object.fromEntries([...type.fields].map(([field, { args, type: output, ...annotated }]) =>
      [field, Gql.signature({ ...annotationsOf(annotated), args: argumentsOf(args) as Gql.Arguments, output: typeOf(output) })]))
    declared.set(name, Gql.interface(name, signatures, optionsOf(type)) as unknown as Gql.ObjectType<never>)
  }
  const declareObject = (name: string, type: WithFields & Annotated) =>
    declared.set(name, Gql.object(name, Schema.Unknown, () => fieldsOf(name, type.fields, (parent) => parent), optionsOf(type)) as unknown as Gql.ObjectType<never>)

  // The options are read when the schema is compiled, so a directive can use every type and directive.
  for (const [name, directive] of directives) {
    const own = ownDirectives.get(name)
    // The library refuses another declaration with the name of one of these.
    if (own !== undefined && isDeepStrictEqual(directive, own.text)) {
      declaredDirectives.set(name, own.declared)
      continue
    }
    const { args, isRepeatable, locations, ...annotated } = directive
    declaredDirectives.set(name, Gql.directive(name, () => ({
      ...annotationsOf(annotated),
      args: argumentsOf(args) as Gql.Arguments,
      locations: locations as ReadonlyArray<Gql.ExecutableLocation>,
      repeatable: isRepeatable
    })) as unknown as AnyDirective)
  }
  for (const [name, type] of types) {
    if (roots.has(name)) continue
    if (type.kind === "Scalar") declared.set(name, Gql.scalar(name, { codec: Schema.Json, ...annotationsOf(type) }) as unknown as Gql.InputOutputType<never>)
    else if (type.kind === "InputObject") {
      const { fields, isOneOf } = type
      declared.set(name, (isOneOf ? Gql.oneOf(name, () => argumentsOf(fields) as Record<string, never>, annotationsOf(type)) : Gql.input(name, () => argumentsOf(fields), annotationsOf(type))) as unknown as Gql.InputOutputType<never>)
    } else if (type.kind === "Enum") declared.set(name, Gql.enum(name, Object.fromEntries([...type.values.keys()].map((value) => [value, value])), {
      ...annotationsOf(type), values: Object.fromEntries([...type.values].map(([value, annotated]) => [value, annotationsOf(annotated)]))
    }) as unknown as Gql.InputOutputType<never>)
    else if (type.kind === "Object") declareObject(name, type)
    else if (type.kind === "Interface") declareInterface(name, type)
    else declared.set(name, Gql.union(name, () => type.members.map((member) => declared.get(member) as Gql.ObjectType<never>), annotationsOf(type)) as unknown as Gql.ObjectType<never>)
  }
  const rootFields = (name: string) => {
    const type = types.get(name)
    return fieldsOf(name, type?.kind === "Object" ? type.fields : new Map(), () => root)
  }
  const objects = [...types].flatMap(([name, type]) => type.kind === "Object" && !roots.has(name) ? [declared.get(name) as Gql.ObjectType<never>] : [])
  return Gql.schema({
    ...annotationsOf(schema),
    query: rootFields("Query"),
    ...(roots.has("Mutation") ? { mutation: rootFields("Mutation") } : {}),
    ...(roots.has("Subscription") ? { subscription: subscriptionFields() } : {}),
    types: objects,
    directives: [...declaredDirectives.values()]
  })
}
