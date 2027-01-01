import { Effect, Formatter, String as Text } from "effect"
import { encodeInput, fieldsOf, limitProblems, typeName } from "./coercion.ts"
import { findDefaultCycles, findUnbuildable } from "./input-cycles.ts"
import { builtInDirectives, findDirectiveCycles, incrementalDirectives, locations } from "./directives.ts"
import { checkInterfaces } from "./interfaces.ts"
import {
  type Annotations,
  type ArgumentDefinition,
  definition,
  type DirectiveDefinition,
  type FieldDefinition,
  type InterfaceDefinition,
  type EnumDefinition,
  type InputDefinition,
  type InputObjectDefinition,
  type NamedDefinition,
  type ObjectDefinition,
  type OutputDefinition,
  type RootsDefinition,
  type ScalarDefinition,
  type SignatureDefinition,
  type UnionDefinition
} from "./definition.ts"
import { introspectionFields, introspectionTypes } from "./introspection.ts"
import type { OperationType } from "./language/ast.ts"
import { isName, printInput } from "./print.ts"
import { absentIn, declaredIn } from "./record.ts"
import { builtInScalars, sizeOf, String as StringScalar } from "./scalars.ts"

export interface Diagnostic {
  /** The declaration that is wrong, such as `User.name` or `User.name(first:)`. */
  readonly path: string
  readonly message: string
}

/** A use of a directive. */
export interface AppliedPlan {
  readonly name: string
  /** The given arguments, written in the GraphQL language. */
  readonly args: ReadonlyMap<string, string>
}

/** What the schema says about one of its parts. */
export interface AnnotationsPlan extends Omit<Annotations, "applied"> {
  readonly applied: ReadonlyArray<AppliedPlan>
}

interface Annotated {
  /** Absent when there are none. */
  readonly annotations?: AnnotationsPlan
}

/** A directive with its options read once. */
export interface DirectivePlan extends Annotated {
  readonly name: string
  readonly args: ReadonlyMap<string, ArgumentPlan>
  readonly locations: ReadonlyArray<string>
  readonly isRepeatable: boolean
}

/** An argument, or a field of an input object. */
export interface ArgumentPlan extends Annotated {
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
  /** The same value in the GraphQL language. */
  readonly text: string
}

/** What clients see of a field. */
export interface SignaturePlan<out R> extends Annotated {
  readonly args: ReadonlyMap<string, ArgumentPlan>
  readonly output: OutputDefinition<R>
}

export interface FieldPlan<out R> extends SignaturePlan<R>, Pick<FieldDefinition<never, R>, "resolve" | "subscribe"> {}

/** What the types have in common that a selection can be on. */
interface Selectable extends Annotated {
  readonly name: string
  /** The names of the object types that a value can have. An object type has only its own. */
  readonly possible: ReadonlySet<string>
}

/** An object type with its fields read once, so that later changes to the declaration have no effect. */
export interface ObjectPlan<out R> extends Selectable {
  readonly kind: "Object"
  readonly fields: ReadonlyMap<string, FieldPlan<R>>
  /** The fields that only the type of a query has, and that no client finds among its fields. */
  readonly metaFields: ReadonlyMap<string, FieldPlan<R>>
  readonly interfaces: ReadonlyArray<string>
  /** What the values refer to that a resolver returns for an interface or a union. */
  readonly definition: ObjectDefinition<R>
}

export interface InterfacePlan<out R> extends Selectable {
  readonly kind: "Interface"
  readonly fields: ReadonlyMap<string, SignaturePlan<R>>
  readonly interfaces: ReadonlyArray<string>
}

export interface UnionPlan extends Selectable {
  readonly kind: "Union"
  /** None: a selection has to say first which member it is for. */
  readonly fields: ReadonlyMap<string, never>
}

export type CompositePlan<R> = ObjectPlan<R> | InterfacePlan<R> | UnionPlan

/** An input object with its fields read once. */
export interface InputObjectPlan extends Annotated {
  readonly kind: "InputObject"
  readonly name: string
  readonly isOneOf: boolean
  readonly fields: ReadonlyMap<string, ArgumentPlan>
  /** What other types refer to. */
  readonly definition: InputObjectDefinition
}

const deprecable: ReadonlySet<string> = new Set(builtInDirectives.get("deprecated")?.locations)

/** Every named type that the schema reaches, by name. */
export type Registry<R> = ReadonlyMap<string, NamedPlan<R>>
export type NamedPlan<R> = CompositePlan<R> | InputObjectPlan | LeafPlan

export interface ScalarPlan extends Annotated {
  readonly kind: "Scalar"
  readonly name: string
  readonly definition: ScalarDefinition
}

export interface EnumPlan extends Annotated {
  readonly kind: "Enum"
  readonly name: string
  readonly definition: EnumDefinition
  readonly valueAnnotations: ReadonlyMap<string, AnnotationsPlan>
}

type LeafPlan = ScalarPlan | EnumPlan

/** Fixed, because a schema declares only the fields of these types. */
export const rootNames = { query: "Query", mutation: "Mutation", subscription: "Subscription" } as const satisfies Record<OperationType, string>

/** A schema that is checked and read once. */
export interface SchemaPlan<R> extends Annotated {
  /** The operations that clients can send. `rootNames` has the type that each of them starts with. */
  readonly operations: ReadonlySet<OperationType>
  readonly types: Registry<R>
  readonly directives: ReadonlyMap<string, DirectivePlan>
}

/** Whether it has fields to select, or members that have them. */
export const isComposite = <A extends { readonly kind: string }>(type: A | undefined): type is Extract<A, { readonly kind: "Object" | "Interface" | "Union" }> =>
  type !== undefined && (type.kind === "Object" || type.kind === "Interface" || type.kind === "Union")

const typename: SignaturePlan<never> = { args: new Map<string, never>(), output: { kind: "NonNull", inner: StringScalar } }

/** The field with a resolver that a document can select on the type. */
export const resolvedField = <R>(type: ObjectPlan<R>, name: string): FieldPlan<R> | undefined => type.fields.get(name) ?? type.metaFields.get(name)

/** The field that a document can select on the type, also the one that every such type has. */
export const fieldOf = <R>(type: CompositePlan<R>, name: string): SignaturePlan<R> | undefined =>
  (type.kind === "Object" ? resolvedField(type, name) : type.fields.get(name)) ?? (name === "__typename" ? typename : undefined)

const namedKinds: ReadonlySet<unknown> = new Set<NamedDefinition<never>["kind"]>(["Scalar", "Enum", "InputObject", "Object", "Interface", "Union"])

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

const typeLocations: Readonly<Record<NamedDefinition<never>["kind"], string>> = {
  Scalar: "SCALAR", Enum: "ENUM", InputObject: "INPUT_OBJECT", Object: "OBJECT", Interface: "INTERFACE", Union: "UNION"
}

/**
 * Reads the fields of every type that the schema reaches, and reports all
 * problems instead of only the first. A type gets its name before its fields are
 * read, so types can refer to each other and to themselves.
 */
export const makeRegistry = Effect.fnUntraced(function*<R>({ annotations, directives: listed, mutation, query, subscription, types: others }: RootsDefinition<R>, largestDefault: number) {
  const diagnostics: Array<Diagnostic> = []
  const report = (path: string, message: string) => {
    diagnostics.push({ path, message })
  }
  const checkName = (path: string, name: string) => {
    if (!isName(name)) report(path, `${JSON.stringify(name)} is not a valid name`)
    else if (name.startsWith("__")) report(path, `${JSON.stringify(name)} is reserved, because it starts with "__"`)
  }

  /** Code without types can give anything, and a response or a document can only have valid Unicode. */
  const checkText = (path: string, what: string, text: unknown) => {
    if (text === undefined) return
    if (typeof text !== "string") report(path, `has ${what} that is not a string`)
    else if (!Text.isWellFormed(text)) report(path, `has ${what} that is not valid Unicode`)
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

  /** What is left to read. A Set also visits the entries that are added during the loop. */
  const pending = new Set<NamedDefinition<R> | DirectiveDefinition>()
  const named = new Map<string, NamedDefinition<R>>()
  /** Names the type that `path` refers to. */
  const intern = (type: NamedDefinition<R>, path: string) => {
    const known = named.get(type.name)
    if (known === undefined) {
      named.set(type.name, type)
      // A second type with the same name is not read: a function that creates its type again each time would never end.
      pending.add(type)
    } else if (introspectionTypes.has(known)) {
      if (known !== type && !diagnostics.some((found) => found.path === type.name)) checkName(type.name, type.name)
    } else if (known !== type && !introspectionTypes.has(type)) report(path, `refers to a second type with the name ${JSON.stringify(type.name)}`)
  }

  const directives = new Map<string, DirectiveDefinition>()
  /** The arguments of directives, which may be of types whose fields are not read yet. */
  const applications: Array<{ readonly directive: DirectiveDefinition; readonly given: Readonly<Record<string, unknown>>; readonly args: Map<string, string>; readonly path: string }> = []
  const uses: Array<{ readonly directive: DirectiveDefinition; readonly location: string; readonly path: string; readonly isRepeated: boolean }> = []
  const useDirective = (directive: DirectiveDefinition, path: string) => {
    const known = directives.get(directive.name)
    if (known === undefined) {
      directives.set(directive.name, directive)
      pending.add(directive)
    } else if (known !== directive) report(path, `refers to a second directive with the name ${JSON.stringify(`@${directive.name}`)}`)
  }
  /** Reads what the declaration says about a part of the schema at `location`. */
  const planAnnotations = (declared: Annotations | undefined, location: string, path: string): Annotated => {
    if (declared === undefined) return {}
    const { applied, ...texts } = declared
    // An object of options can have more than its type says.
    const seen = new Set<unknown>()
    checkText(path, "a description", texts.description)
    checkText(path, "a deprecation reason", texts.deprecated)
    if (texts.deprecated !== undefined && !deprecable.has(location)) report(path, `cannot be deprecated, because "@deprecated" is not for ${location}`)
    return {
      annotations: {
        ...texts,
        applied: applied.flatMap((use): ReadonlyArray<AppliedPlan> => {
          if (use?.directive?.kind !== "Directive") {
            report(path, "applies something that is not a directive")
            return []
          }
          const { args: given, directive } = use
          useDirective(directive, path)
          uses.push({ directive, location, path, isRepeated: seen.has(directive) })
          seen.add(directive)
          const args = new Map<string, string>()
          applications.push({ directive, given, args, path })
          return [{ name: directive.name, args }]
        })
      }
    }
  }

  const defaults: Array<{ readonly plan: { -readonly [K in keyof ArgumentPlan]: ArgumentPlan[K] }; readonly value: unknown; readonly place: string }> = []
  /** Reads the declaration of an argument, or of a field of an input object. */
  const planArgument = (declared: ArgumentDefinition, place: string, location: "ARGUMENT_DEFINITION" | "INPUT_FIELD_DEFINITION"): ArgumentPlan | undefined => {
    const [type, more] = declared?.kind === "Place" ? [declared.type, declared] : [declared]
    const inner = namedType(type)
    if (inner === undefined || isComposite(inner)) {
      report(place, "is not an input type")
      return undefined
    }
    intern(inner, place)
    const plan = { type, ...planAnnotations(more?.annotations, location, place) }
    // A default may be of a type whose fields are not read yet.
    if (more?.default !== undefined) defaults.push({ plan, value: more.default.value, place })
    else if (type.kind === "NonNull" && more?.annotations?.deprecated !== undefined) report(place, "cannot be deprecated, because a client has to give it")
    return plan
  }
  /** Runs a function of the declaration that gives its fields or its members. The result has nothing when that fails. */
  const readParts = <A>(name: string, kind: "fields" | "members", parts: () => ReadonlyArray<A>) =>
    Effect.sync(parts).pipe(
      Effect.tap((found) => {
        if (found.length === 0) report(name, `has no ${kind}`)
        return Effect.void
      }),
      Effect.catchDefect((defect) => {
        report(name, `its ${kind} cannot be read: ${Formatter.format(defect)}`)
        return Effect.succeed<ReadonlyArray<A>>([])
      })
    )
  const readFields = <A>(name: string, fields: () => Readonly<Record<string, { readonly [definition]: A }>>) =>
    readParts(name, "fields", () => declaredIn(fields()))

  const planArguments = (args: SignatureDefinition<R>["args"], path: string) => {
    const plans = new Map<string, ArgumentPlan>()
    for (const [arg, input] of args) {
      const place = `${path}(${arg}:)`
      checkName(place, arg)
      const plan = planArgument(input, place, "ARGUMENT_DEFINITION")
      if (plan !== undefined) plans.set(arg, plan)
    }
    return plans
  }
  /** Reads what clients see of a field. */
  const planSignature = ({ annotations: declared, args, output }: SignatureDefinition<R>, path: string): SignaturePlan<R> => {
    const outputType = namedType(output)
    if (outputType === undefined || outputType.kind === "InputObject") report(path, "does not have an output type")
    else intern(outputType, path)
    return { args: planArguments(args, path), output, ...planAnnotations(declared, "FIELD_DEFINITION", path) }
  }

  /** The object types of each interface and union, which the loop below finds. */
  const possible = new Map<string, Set<string>>()
  const possibleOf = (name: string) => {
    const known = possible.get(name) ?? new Set<string>()
    possible.set(name, known)
    return known
  }
  const readInterfaces = (type: ObjectDefinition<R> | InterfaceDefinition<R>) =>
    type.interfaces.flatMap((declared): ReadonlyArray<string> => {
      if (declared?.kind !== "Interface") {
        report(type.name, "implements something that is not an interface")
        return []
      }
      intern(declared, type.name)
      if (type.kind === "Object") possibleOf(declared.name).add(type.name)
      return [declared.name]
    })
  const readMembers = Effect.fnUntraced(function*({ members, name }: UnionDefinition<R>) {
    const found = possibleOf(name)
    for (const [index, member] of (yield* readParts(name, "members", () => members().map((type) => type?.[definition]))).entries()) {
      if (member?.kind !== "Object") report(name, `its member ${index + 1} is not an object type`)
      else if (found.has(member.name)) report(name, `has the member ${JSON.stringify(member.name)} more than once`)
      else {
        intern(member, name)
        found.add(member.name)
      }
    }
    return found
  })

  const types = new Map<string, NamedPlan<R>>()
  intern(query, query.name)
  if (mutation !== undefined) intern(mutation, mutation.name)
  if (subscription !== undefined) intern(subscription, subscription.name)
  for (const [index, type] of others.entries()) {
    if (type?.kind === "Object") intern(type, `types[${index}]`)
    else report(`types[${index}]`, "is not an object type")
  }
  const root = planAnnotations(annotations, "SCHEMA", "schema")
  for (const [index, directive] of listed.entries()) {
    if (directive?.kind === "Directive") useDirective(directive, `directives[${index}]`)
    else report(`directives[${index}]`, "is not a directive")
  }
  const directivePlans = new Map<string, DirectivePlan>()
  const readDirective = Effect.fnUntraced(function*(directive: DirectiveDefinition) {
    const { name, read: readOptions } = directive
    const path = `@${name}`
    checkName(path, name)
    if (builtInDirectives.has(name)) report(path, "has the name of a built-in directive")
    if (incrementalDirectives.has(name) && incrementalDirectives.get(name) !== directive) report(path, `has the name of a directive of the GraphQL proposal for incremental delivery, which is "Gql.${name}"`)
    const read = yield* Effect.sync(readOptions).pipe(
      Effect.catchDefect((defect) => {
        report(path, `its options cannot be read: ${Formatter.format(defect)}`)
        return Effect.succeed(undefined)
      })
    )
    if (read === undefined) return
    const places = read.locations
    if (places.length === 0) report(path, "has no locations")
    for (const place of places) {
      if (!locations.has(place)) report(path, `has the location ${JSON.stringify(place)}, which does not exist`)
    }
    directivePlans.set(name, {
      name,
      args: planArguments(read.args, path),
      locations: places,
      isRepeatable: read.isRepeatable,
      ...planAnnotations(read.annotations, "DIRECTIVE_DEFINITION", path)
    })
  })
  for (const type of pending) {
    if (type.kind === "Directive") {
      yield* readDirective(type)
      continue
    }
    const { name } = type
    const noted = planAnnotations(type.annotations, typeLocations[type.kind], name)
    if (type !== builtInScalars.get(name) && !introspectionTypes.has(type)) {
      checkName(name, name)
      if (builtInScalars.has(name)) report(name, "has the name of a built-in scalar")
    }
    if (type.kind === "InputObject") {
      const fields = new Map<string, ArgumentPlan>()
      for (const [field, declared] of yield* readFields(name, type.fields)) {
        const path = `${name}.${field}`
        checkName(path, field)
        const plan = planArgument(declared, path, "INPUT_FIELD_DEFINITION")
        if (plan === undefined) continue
        fields.set(field, plan)
        if (!type.isOneOf) continue
        if (plan.type.kind === "NonNull") report(path, "cannot be nonNull, because only one field of a OneOf input object is given")
        if (declared.kind === "Place" && declared.default !== undefined) report(path, "cannot have a default, because only one field of a OneOf input object is given")
      }
      types.set(name, { kind: "InputObject", name, isOneOf: type.isOneOf, fields, definition: type, ...noted })
      continue
    }
    if (type.kind === "Union") {
      types.set(name, { kind: "Union", name, fields: new Map<string, never>(), possible: yield* readMembers(type), ...noted })
      continue
    }
    if (type.kind === "Interface") {
      const interfaces = readInterfaces(type)
      const fields = new Map<string, SignaturePlan<R>>()
      for (const [field, declaration] of yield* readFields(name, type.fields)) {
        const path = `${name}.${field}`
        checkName(path, field)
        if (declaration?.args === undefined) report(path, "is not a signature")
        else fields.set(field, planSignature(declaration, path))
      }
      types.set(name, { kind: "Interface", name, fields, interfaces, possible: possibleOf(name), ...noted })
      continue
    }
    if (type.kind !== "Object") {
      if (type.kind === "Scalar") {
        checkText(name, "a URL", type.specifiedBy)
        types.set(name, { kind: "Scalar", name, definition: type, ...noted })
        continue
      }
      checkEnum(type)
      const valueAnnotations = new Map<string, AnnotationsPlan>()
      const values = new Set(type.values.map(([value]) => value))
      for (const [value, declared] of type.valueAnnotations) {
        const path = `${name}.${value}`
        if (!values.has(value)) report(path, "is described, but it is not a value of the enum")
        const { annotations: plan } = planAnnotations(declared, "ENUM_VALUE", path)
        if (plan !== undefined) valueAnnotations.set(value, plan)
      }
      types.set(name, { kind: "Enum", name, definition: type, valueAnnotations, ...noted })
      continue
    }
    const interfaces = readInterfaces(type)
    const planField = (declaration: FieldDefinition<never, R>, path: string) => ({
      ...planSignature(declaration, path),
      resolve: declaration.resolve,
      ...(declaration.subscribe === undefined ? {} : { subscribe: declaration.subscribe })
    })
    const fields = new Map<string, FieldPlan<R>>()
    for (const [field, declaration] of yield* readFields(name, type.fields)) {
      const path = `${name}.${field}`
      checkName(path, field)
      // A record can have more entries than its type says.
      if (declaration?.resolve === undefined) report(path, "is not a field")
      else if (type === subscription && declaration.subscribe === undefined) report(path, "is not made with `subscription`, so it has no source of events")
      else if (type !== subscription && declaration.subscribe !== undefined) report(path, "is made with `subscription`, which is only for the fields of the subscription type")
      else fields.set(field, planField(declaration, path))
    }
    const metaFields = new Map(type === query
      ? Object.entries(introspectionFields(() => plan)).map(([field, declared]) => [field, planField(declared[definition], `${name}.${field}`)] as const)
      : [])
    types.set(name, { kind: "Object", name, fields, metaFields, interfaces, possible: new Set([name]), definition: type, ...noted })
  }

  const inputs = [...types.values()].filter((type) => type.kind === "InputObject")
  for (const name of findUnbuildable(inputs)) report(name, "has no finite value, because the fields that it needs contain each other without end")
  /** Writes a value in the GraphQL language, for clients and tools that read the schema. */
  const readText = (type: InputDefinition, input: unknown, path: string, what: string): Effect.Effect<string | undefined> =>
    Effect.match(printInput(types, type, input), {
      onFailure: (reason) => {
        report(path, `${what} that the GraphQL language cannot express, because ${reason}`)
        return undefined
      },
      onSuccess: (text) => text
    })
  // Encodes each default, so that later changes to it have no effect.
  // A default can be an object that leaves out a field with a default, which may be encoded later than this one.
  for (const { plan } of defaults) plan.defaultInput = { value: null, size: 1, text: "null" }
  for (const { place, plan, value } of defaults) {
    yield* Effect.suspend(() => encodeInput(types, plan.type, value)).pipe(
      Effect.matchEffect({
        onFailure: ({ message }) =>
          Effect.sync(() => report(place, `has a default that ${Object.values(limitProblems).includes(message) ? message : `is not a valid ${typeName(plan.type)}`}`)),
        onSuccess: Effect.fnUntraced(function*(input) {
          const size = sizeOf(input)
          if (size > largestDefault) return report(place, `has a default with ${size} values, which is more than limits.inputs allows for a whole request`)
          const text = yield* readText(plan.type, input, place, "has a default")
          if (text !== undefined) plan.defaultInput = { value: input, size, text }
        })
      }),
      // Reading the default can run code of the application, such as a getter.
      Effect.catchDefect(() => Effect.sync(() => report(place, `has a default that is not a valid ${typeName(plan.type)}`)))
    )
  }
  for (const { args, directive: { name }, given: declaration, path } of applications) {
    const declared = directivePlans.get(name)?.args
    // That it cannot be read is reported already.
    if (declared === undefined) continue
    // Reading the arguments can run code of the application, such as a getter.
    const given = yield* Effect.sync(() => fieldsOf(declaration, { fields: declared }, "encode")).pipe(Effect.catchDefect(() => Effect.succeed(undefined)))
    if (given === undefined) {
      report(path, `gives "@${name}" arguments that cannot be read`)
      continue
    }
    for (const arg of given.keys()) if (!declared.has(arg)) report(path, `gives "@${name}" the argument ${JSON.stringify(arg)}, which it does not have`)
    // A directive can have many arguments that nearly every use of it leaves out.
    for (const [arg] of absentIn(declared).required) {
      if (!given.has(arg)) report(path, `does not give "@${name}" the argument ${JSON.stringify(arg)}, which is required`)
    }
    for (const [arg, value] of given) {
      const type = declared.get(arg)?.type
      if (type === undefined) continue
      yield* Effect.suspend(() => encodeInput(types, type, value)).pipe(
        Effect.matchCauseEffect({
          onFailure: () => Effect.sync(() => report(path, `gives the argument "@${name}(${arg}:)" a value that is not a valid ${typeName(type)}`)),
          onSuccess: Effect.fnUntraced(function*(input) {
            const text = yield* readText(type, input, path, `gives the argument "@${name}(${arg}:)" a value`)
            if (text !== undefined) args.set(arg, text)
          })
        })
      )
    }
  }
  for (const { directive: { name }, isRepeated, location, path } of uses) {
    const plan = directivePlans.get(name)
    if (plan?.locations.includes(location) === false) report(path, `cannot have "@${name}", because that directive is not for ${location}`)
    if (isRepeated && plan?.isRepeatable === false) report(path, `has "@${name}" more than once, and that directive is not repeatable`)
  }
  for (const name of findDirectiveCycles(directivePlans, types)) report(`@${name}`, "refers to itself, through a directive or the type of an argument")
  for (const place of findDefaultCycles(inputs)) report(place, "has a default that contains itself, through the defaults of the fields that it leaves out")
  for (const type of types.values()) if (type.kind === "Object" || type.kind === "Interface") checkInterfaces(type, types, report)
  const operations = new Set<OperationType>(["query", ...(mutation === undefined ? [] : ["mutation"] as const), ...(subscription === undefined ? [] : ["subscription"] as const)])
  const plan: SchemaPlan<R> = { operations, types, directives: new Map([...directivePlans, ...builtInDirectives]), ...root }
  return { diagnostics, plan }
})
