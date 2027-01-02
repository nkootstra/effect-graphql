/**
 * Runs the corpus with GraphQL.js in a process of its own, and prints an
 * EngineReport. Without an argument it uses the pinned package; with one, the
 * package built in that directory. It never falls back from one to the other.
 *
 * Usage: run.ts [<package directory>] < cases.json
 */
import { readFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import type * as GraphQL from "graphql"
import { type Complete, type DeferUse, type EngineInput, type EngineReport, type ErrorPosition, type Explanation, type Json, type Outcome, readResponse, type ResponseStream } from "../outcome.ts"
import { readDeliveries } from "../deliveries.ts"
import { makeRecorder } from "../recorder.ts"

const [, , directory] = process.argv
const entry = realpathSync(
  directory === undefined
    ? createRequire(import.meta.url).resolve("graphql")
    : createRequire(join(realpathSync(directory), "package.json")).resolve("./index.js")
)
const manifest = JSON.parse(readFileSync(join(dirname(entry), "package.json"), "utf8")) as {
  readonly name: string
  readonly version: string
}
if (manifest.name !== "graphql") throw new Error(`${entry} belongs to ${manifest.name}, not to graphql`)
if (directory !== undefined && relative(realpathSync(directory), entry) !== "index.js") {
  throw new Error(`${entry} is outside ${directory}`)
}
const graphql = await import(pathToFileURL(entry).href) as typeof GraphQL
if (graphql.version !== manifest.version) {
  throw new Error(`The loaded engine is ${graphql.version}, but its manifest says ${manifest.version}`)
}

/** What the resolvers of one execution returned, by the path of their field. One that threw an error, has `$after` or did not run is not in it. */
type Returned = Map<string, unknown>
type Response = ReturnType<typeof readResponse>

// GraphQL.js reads introspection with resolvers of its own, and not with the one of a case, so each of them records here what it returns.
// Only the pinned version says what is possible, so a newer one stays as it is.
if (directory === undefined) {
  const types = graphql.introspectionTypes.filter(graphql.isObjectType)
  const fields = types.flatMap((type) => Object.values(type.getFields()))
  for (const field of [graphql.SchemaMetaFieldDef, graphql.TypeMetaFieldDef, graphql.TypeNameMetaFieldDef, ...fields]) {
    const { name, resolve } = field
    if (resolve === undefined) throw new Error(`GraphQL.js has no resolver for ${name}`)
    field.resolve = (source, args, context, info) => {
      const value: unknown = resolve(source, args, context, info)
      if (context instanceof Map) context.set(JSON.stringify(pathOf(info.path)), value ?? null)
      return value
    }
  }
}

const isObject = (value: unknown): value is { readonly [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const sorted = (value: Json): Json => {
  if (Array.isArray(value)) return (value as ReadonlyArray<Json>).map(sorted)
  if (!isObject(value)) return value
  return Object.fromEntries(Object.keys(value).toSorted().map((key) => [key, sorted(value[key] ?? null)]))
}

const messages = (errors: ReadonlyArray<GraphQL.GraphQLError>): string => errors.map(({ message }) => message).join("\n")

const positions = (errors: ReadonlyArray<GraphQL.GraphQLError>): ReadonlyArray<ErrorPosition> =>
  errors.map(({ path, locations }) => ({
    ...(path === undefined ? {} : { path: [...path] }),
    ...(locations === undefined ? {} : { locations: locations.map(({ line, column }) => ({ line, column })) })
  }))

/**
 * Reads a literal as JSON, or gives undefined when there is no JSON for it.
 * How a custom scalar reads an enum value or a number that JavaScript cannot
 * represent is its own choice, so both engines get the same choice here.
 */
const readLiteral = (literal: GraphQL.ConstValueNode): unknown => {
  let hasJson = true
  graphql.visit(literal, {
    EnumValue: () => {
      hasJson = false
    },
    IntValue: ({ value }) => {
      hasJson &&= Number.isSafeInteger(Number(value))
    },
    FloatValue: ({ value }) => {
      // Zero is also what a number becomes that is too close to it.
      hasJson &&= Number.isFinite(Number(value)) && (Number(value) !== 0 || !/^[-0.]*[1-9]/.test(value))
    }
  })
  return hasJson ? graphql.valueFromASTUntyped(literal) : undefined
}

/** Returns the reason, as text, for an invalid schema. GraphQL.js reports some rules by throwing, and others in a list. */
const buildSchema = (text: string): GraphQL.GraphQLSchema | string => {
  // A syntax error is a mistake in the case, so it is not caught.
  const document = graphql.parse(text)
  let schema: GraphQL.GraphQLSchema
  try {
    schema = graphql.buildASTSchema(document)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  const problems = graphql.validateSchema(schema)
  for (const type of Object.values(schema.getTypeMap())) {
    if (graphql.isScalarType(type) && !graphql.isSpecifiedScalarType(type)) type.coerceInputLiteral = readLiteral
  }
  return problems.length > 0 ? problems.map(({ message }) => message).join("\n") : schema
}

/** The kind and the names of an element, as the library gives them. */
const namesOf = (element: GraphQL.ResolvedSchemaElement): { readonly [key: string]: Json } => {
  switch (element.kind) {
    case "NamedType":
      return { kind: "Type", type: element.type.name }
    case "Field":
      return { kind: "Field", type: element.type.name, field: element.field.name }
    case "InputField":
      return { kind: "InputField", type: element.type.name, field: element.inputField.name }
    case "EnumValue":
      return { kind: "EnumValue", type: element.type.name, value: element.enumValue.name }
    case "FieldArgument":
      return { kind: "FieldArgument", type: element.type.name, field: element.field.name, argument: element.fieldArgument.name }
    case "Directive":
      return { kind: "Directive", directive: element.directive.name }
    case "DirectiveArgument":
      return { kind: "DirectiveArgument", directive: element.directive.name, argument: element.directiveArgument.name }
  }
}

const findElement = (schema: GraphQL.GraphQLSchema, text: string): Outcome => {
  let coordinate: GraphQL.SchemaCoordinateNode
  try {
    coordinate = graphql.parseSchemaCoordinate(text)
  } catch (error) {
    if (!(error instanceof graphql.GraphQLError)) throw error
    return { phase: "parse", reason: error.message, errors: [{}], calls: [] }
  }
  try {
    const element = graphql.resolveASTSchemaCoordinate(schema, coordinate)
    return { phase: "execute", data: element === undefined ? null : namesOf(element), errors: [], calls: [] }
  } catch (error) {
    // It is a plain error, so the test of its message has to tell it from a mistake.
    if (!(error instanceof Error)) throw error
    return { phase: "validate", reason: error.message, errors: [{}], calls: [] }
  }
}

const runCase = async (input: EngineInput): Promise<Outcome> => {
  const schema = buildSchema(input.schema)
  if (typeof schema === "string") return { phase: "schema", reason: schema, errors: [], calls: [] }
  if (input.coordinate !== undefined) return findElement(schema, input.coordinate)

  let document: GraphQL.DocumentNode
  try {
    document = graphql.parse(input.document ?? "")
  } catch (error) {
    if (!(error instanceof graphql.GraphQLError)) throw error
    return { phase: "parse", reason: error.message, errors: positions([error]), calls: [] }
  }
  const invalid = graphql.validate(schema, document)
  if (invalid.length > 0) {
    return { phase: "validate", reason: messages(invalid), errors: positions(invalid), calls: [] }
  }

  const operation = graphql.getOperationAST(document, input.operationName)
  if (operation?.operation === graphql.OperationTypeNode.SUBSCRIPTION) return subscribe(input, schema, document)

  const canDivide = ["defer", "stream"].some((name) => schema.getDirective(name) != null)
  const execute = async (executed: GraphQL.DocumentNode) => {
    const recorder = makeRecorder()
    const paths: Array<Complete["calls"][number]["path"]> = []
    const returned: Returned = new Map()
    // The `execute` of GraphQL.js refuses a schema that has one of these directives.
    const given = await (canDivide ? graphql.experimentalExecuteIncrementally : graphql.execute)({
      schema,
      document: executed,
      rootValue: input.root,
      contextValue: returned,
      variableValues: input.variables,
      operationName: input.operationName,
      fieldResolver: (parent: unknown, args, _context, info) => {
        const give = recorder.onCall(`${info.parentType.name}.${info.fieldName}`, parent)
        paths.push(pathOf(info.path))
        const value = isObject(parent) ? parent[info.fieldName] ?? null : null
        if (isObject(value) && typeof value["$error"] === "string") throw new Error(value["$error"])
        const after = isObject(value) ? value["$after"] : undefined
        if (isObject(value) && typeof after === "string") {
          return new Promise((resume) => recorder.whenCalled(after, () => resume(give(value["$value"] ?? null))))
        }
        const answer = isObject(value) && value["$arguments"] === true ? JSON.stringify(sorted(args as Json)) : value
        returned.set(JSON.stringify(pathOf(info.path)), answer)
        return give(answer)
      }
    })
    if ("initialResult" in given) {
      const payloads = [given.initialResult as unknown]
      for await (const payload of given.subsequentResults) payloads.push(payload)
      return { ...recorder.take(), paths, returned, response: { errors: [] } as Response, payloads: JSON.parse(JSON.stringify(payloads)) as ReadonlyArray<Json>, reason: "" }
    }
    return { ...recorder.take(), paths, returned, response: readResponse(input.id, given), payloads: undefined, reason: messages(given.errors ?? []) }
  }
  const acted = input.acted === undefined ? document : withoutParts(document, input.acted)
  const { calls, origins, payloads, reason, response } = await execute(acted)
  if (payloads === undefined && !("data" in response)) return { ...response, phase: "request", reason, calls }
  const outcome: Outcome = { ...response, phase: "execute", calls, origins, ...(payloads === undefined ? {} : { payloads }) }
  // A newer version may drop this experiment, so only the pinned one says what is possible.
  if (directory !== undefined || "expected" in input) return outcome
  const completeOf = async (executed: GraphQL.DocumentNode): Promise<Complete> => {
    const all = await execute(withoutPropagation(executed))
    const { data = null } = all.response
    const { needsError, placeOf } = nullPlaces(schema, document, input.operationName, all.returned)
    return {
      data,
      needsError: needsError(data),
      calls: all.calls.map((call, index) => ({ call, path: all.paths[index] ?? [] })),
      errors: all.response.errors.map((error) => {
        // Without a path it is about all of the data.
        return { ...error, nulls: placeOf(error.path ?? []) }
      })
    }
  }
  const answer = async (executed: GraphQL.OperationDefinitionNode): Promise<Outcome> => {
    const all = await execute({ kind: graphql.Kind.DOCUMENT, definitions: [executed] })
    return { ...all.response, ...(all.payloads === undefined ? {} : { payloads: all.payloads }), phase: "execute", calls: all.calls }
  }
  const explain = async (): Promise<Explanation> => {
    const given = graphql.getOperationAST(acted, input.operationName)
    if (given == null) throw new Error("There is no operation to explain")
    const whole = withFragments(acted, given)
    const uses: Array<DeferUse> = []
    for (const { around, label, offset, only } of usesOfDefer(whole)) {
      const { parts } = readDeliveries(input.id, (await answer(only)).payloads ?? [])
      const own = parts.filter((part) => part.label === wantedLabel).map(({ fields, hasFailed, path }) => ({ path, fields: fields.filter((field) => !field.includes(conditionKey)), hasFailed }))
      uses.push({ offset, ...(label === undefined ? {} : { label }), ...(around === undefined ? {} : { around }), parts: own })
    }
    return { uses, inPlace: await answer(whole) }
  }
  const wrong = canDivide && operation !== undefined && operation !== null ? wrongStreams(schema, document, operation, input.variables) : []
  return {
    ...outcome,
    complete: await completeOf(canDivide ? withoutParts(document) : document),
    ...(input.isExplained === true ? { explanation: await explain() } : {}),
    ...(wrong.length === 0 ? {} : { completeInParts: await completeOf(withoutParts(document, wrong)) })
  }
}

/** Where a `@stream` is that asks for a negative number of items, in the operation that runs and its fragments. The variables are only for that one. */
const wrongStreams = (schema: GraphQL.GraphQLSchema, document: GraphQL.DocumentNode, operation: GraphQL.OperationDefinitionNode, given: EngineInput["variables"] = {}): ReadonlyArray<number> => {
  const stream = schema.getDirective("stream")
  const values = graphql.getVariableValues(schema, operation.variableDefinitions ?? [], given)
  const found: Array<number> = []
  if (stream == null || values.variableValues === undefined) return found
  const read = new Set<GraphQL.DefinitionNode>([operation])
  // A Set also visits the fragments that are added during the loop.
  for (const definition of read) graphql.visit(definition, {
    FragmentSpread: ({ name }) => {
      const fragment = document.definitions.find((other) => other.kind === "FragmentDefinition" && other.name.value === name.value)
      if (fragment !== undefined) read.add(fragment)
    },
    Field: (node) => {
      const { if: isActive, initialCount } = graphql.getDirectiveValues(stream, node, values.variableValues) ?? {}
      const place = node.directives?.find(({ name }) => name.value === "stream")?.loc?.start
      if (isActive === true && Number(initialCount) < 0 && place !== undefined) found.push(place)
    }
  })
  return found
}

/** Subscribes to the source of a case, and takes its results until the client has enough. */
const subscribe = async ({ id, operationName, source = { events: [] }, take = Number.POSITIVE_INFINITY, variables }: EngineInput, schema: GraphQL.GraphQLSchema, document: GraphQL.DocumentNode): Promise<Outcome> => {
  const recorder = makeRecorder()
  let released = 0
  const events = async function*() {
    try {
      yield* source.events
      if (source.fails === "end") throw new Error("The source failed")
    } finally {
      released++
    }
  }
  const subscribed = await graphql.subscribe({
    schema,
    document,
    variableValues: variables,
    operationName,
    subscribeFieldResolver: () => {
      if (source.fails === "creation") throw new Error("There is no source")
      return events()
    },
    fieldResolver: (parent: unknown, args, _context, info) => {
      const give = recorder.onCall(`${info.parentType.name}.${info.fieldName}`, parent)
      const value = isObject(parent) ? parent[info.fieldName] ?? null : null
      if (isObject(value) && typeof value["$error"] === "string") throw new Error(value["$error"])
      return give(isObject(value) && value["$arguments"] === true ? JSON.stringify(sorted(args as Json)) : value)
    }
  })
  if (!(Symbol.asyncIterator in subscribed)) {
    const response = readResponse(id, subscribed)
    if ("data" in response) throw new Error(`${id} has data without a stream`)
    return { ...response, phase: "request", reason: messages(subscribed.errors ?? []), calls: recorder.take().calls }
  }
  const results: Array<ResponseStream["results"][number]> = []
  let end: ResponseStream["end"] = "complete"
  try {
    for await (const result of subscribed) {
      results.push(readResponse(id, result))
      if (results.length < take) continue
      end = "unsubscribed"
      break
    }
  } catch {
    end = "error"
  }
  return { phase: "execute", errors: [], ...recorder.take(), stream: { results, end, released } }
}

const pathOf = (path: GraphQL.GraphQLResolveInfo["path"] | undefined): ReadonlyArray<string | number> =>
  path === undefined ? [] : [...pathOf(path.prev), path.key]

/**
 * Finds the nulls that need an error, and the place that an error makes null:
 * its own, or the first one around it that can be null. It reads the types of the selected fields, with every fragment in place.
 */
const nullPlaces = (schema: GraphQL.GraphQLSchema, document: GraphQL.DocumentNode, operationName: string | undefined, returned: ReadonlyMap<string, unknown>) => {
  const types = new Map<string, GraphQL.GraphQLOutputType>()
  const info = new graphql.TypeInfo(schema)
  const keys: Array<string> = []
  const operation = graphql.getOperationAST(document, operationName)
  if (operation == null) throw new Error("There is no operation to run")
  graphql.visit(withFragments(document, operation), graphql.visitWithTypeInfo(info, {
    Field: {
      enter: ({ alias, name }) => {
        keys.push((alias ?? name).value)
        const type = info.getType()
        if (type != null) types.set(JSON.stringify(keys), type)
      },
      leave: () => {
        keys.pop()
      }
    }
  }))
  const typeAt = (path: ReadonlyArray<string | number>): GraphQL.GraphQLOutputType => {
    if (typeof path.at(-1) === "string") {
      const type = types.get(JSON.stringify(path.filter((step) => typeof step === "string")))
      if (type !== undefined) return type
    } else if (path.length > 0) {
      const list = graphql.getNullableType(typeAt(path.slice(0, -1)))
      if (graphql.isListType(list)) return list.ofType
    }
    throw new Error(`No field gives a value at ${JSON.stringify(path)}`)
  }
  const isForbidden = (path: ReadonlyArray<string | number>): boolean => path.length > 0 && graphql.isNonNullType(typeAt(path))
  /** What the resolver returned for a place, or nothing when it did not run or threw an error. */
  const returnedAt = (path: ReadonlyArray<string | number>): unknown => {
    const step = path.at(-1)
    if (typeof step !== "number") return returned.get(JSON.stringify(path))
    const list = returnedAt(path.slice(0, -1))
    return Array.isArray(list) ? (list as ReadonlyArray<unknown>)[step] : undefined
  }
  const needsError = (value: Json, path: ReadonlyArray<string | number> = []): ReadonlyArray<ReadonlyArray<string | number>> => {
    if (value === null) return isForbidden(path) || returnedAt(path) !== null ? [path] : []
    // What is inside a custom scalar has no type of its own.
    if (path.length > 0 && graphql.isLeafType(graphql.getNullableType(typeAt(path)))) return []
    if (Array.isArray(value)) return value.flatMap((item: Json, index) => needsError(item, [...path, index]))
    return isObject(value) ? Object.entries(value).flatMap(([key, item]) => needsError(item, [...path, key])) : []
  }
  const placeOf = (path: ReadonlyArray<string | number>): ReadonlyArray<string | number> => {
    let place = path
    while (isForbidden(place)) place = place.slice(0, -1)
    return place
  }
  return { needsError, placeOf }
}

/** The operation with an inline fragment for each use of a named one. The document is valid, so none contains itself. */
const withFragments = (document: GraphQL.DocumentNode, operation: GraphQL.OperationDefinitionNode): GraphQL.OperationDefinitionNode => {
  const fragments = new Map(document.definitions.flatMap((node) => node.kind === graphql.Kind.FRAGMENT_DEFINITION ? [[node.name.value, node] as const] : []))
  // The visitor also reads what it puts in place, so this reaches the fragments inside fragments.
  return graphql.visit(operation, {
    FragmentSpread: ({ directives, name }) => {
      const fragment = fragments.get(name.value)
      return fragment && { kind: graphql.Kind.INLINE_FRAGMENT, typeCondition: fragment.typeCondition, directives, selectionSet: fragment.selectionSet }
    }
  })
}

/** Names the part that is asked for. No generated label is the same. */
const wantedLabel = "the wanted part"

const deferOf = (node: GraphQL.InlineFragmentNode) => node.directives?.find(({ name }) => name.value === "defer")

/** The response key of a field that only has the conditions of another one. */
const conditionKey = "conditionOfAnother"

/**
 * What is left of a fragment that another `@defer` postpones: its conditions
 * that read a variable. A wrong value in one of them is an error of the object,
 * also when the fields come later.
 */
const conditionsOf = ({ selectionSet }: GraphQL.InlineFragmentNode): ReadonlyArray<GraphQL.SelectionNode> =>
  selectionSet.selections.flatMap((selection): ReadonlyArray<GraphQL.SelectionNode> => {
    if (selection.kind === graphql.Kind.FRAGMENT_SPREAD) throw new Error("The fragment is not in place")
    const directives = (selection.directives ?? []).filter(({ name }) => name.value === "skip" || name.value === "include")
    const canBeWrong = directives.some(({ arguments: [only] = [] }) => only?.value.kind === graphql.Kind.VARIABLE)
    if (selection.kind === graphql.Kind.FIELD) {
      const named = (value: string) => ({ kind: graphql.Kind.NAME, value } as const)
      return canBeWrong ? [{ kind: graphql.Kind.FIELD, alias: named(conditionKey), name: named("__typename"), directives }] : []
    }
    const inside = conditionsOf(selection)
    // A fragment without any selection still reads its own conditions.
    return inside.length === 0 && !canBeWrong ? [] : [{ ...selection, directives, selectionSet: { ...selection.selectionSet, selections: inside } }]
  })

/** Each use of `@defer` in an operation without named fragments, with the operation that has only that use and those around it. Of what the others postpone it only has the conditions. */
const usesOfDefer = (operation: GraphQL.OperationDefinitionNode) => {
  const found: Array<{ readonly place: string; readonly node: GraphQL.DirectiveNode; readonly chain: ReadonlyArray<string> }> = []
  const open: Array<string> = []
  graphql.visit(operation, {
    InlineFragment: {
      enter: (node, _key, _parent, path) => {
        const directive = deferOf(node)
        if (directive === undefined) return
        found.push({ place: JSON.stringify(path), node: directive, chain: [...open] })
        open.push(JSON.stringify(path))
      },
      leave: (node) => {
        if (deferOf(node) !== undefined) open.pop()
      }
    }
  })
  return found.map(({ chain, node, place }) => {
    const label = node.arguments?.find(({ name }) => name.value === "label")?.value
    const around = found.findIndex((other) => other.place === chain.at(-1))
    return {
      offset: node.loc?.start ?? -1,
      label: label?.kind === graphql.Kind.STRING ? label.value : undefined,
      around: around === -1 ? undefined : around,
      only: graphql.visit(operation, {
        InlineFragment: (each, _key, _parent, path) => {
          const directive = deferOf(each)
          if (directive === undefined) return undefined
          const isWanted = JSON.stringify(path) === place
          if (!isWanted && !chain.includes(JSON.stringify(path))) {
            const selections = conditionsOf(each)
            const directives = each.directives?.filter((one) => one !== directive && one.name.value !== "stream") ?? []
            return selections.length + directives.length === 0 ? null : { ...each, directives, selectionSet: { ...each.selectionSet, selections } }
          }
          // Each of them is active, so nothing else in its arguments matters.
          const args = isWanted ? [{ kind: graphql.Kind.ARGUMENT, name: { kind: graphql.Kind.NAME, value: "label" }, value: { kind: graphql.Kind.STRING, value: wantedLabel } } as const] : []
          return { ...each, directives: each.directives?.map((one) => one === directive ? { ...one, arguments: args } : one) }
        }
      })
    }
  })
}

/** The same document, with only those of the directives that divide the response that are at these places. Without any, it comes at once. */
const withoutParts = (document: GraphQL.DocumentNode, kept: ReadonlyArray<number> = []): GraphQL.DocumentNode =>
  graphql.visit(document, { Directive: ({ loc, name }) => (name.value === "defer" || name.value === "stream") && !kept.includes(loc?.start ?? -1) ? null : undefined })

/** The same document, in which an error leaves the fields around it as they are. */
const withoutPropagation = (document: GraphQL.DocumentNode): GraphQL.DocumentNode => {
  const directive = { kind: graphql.Kind.DIRECTIVE, name: { kind: graphql.Kind.NAME, value: "experimental_disableErrorPropagation" } } as const
  return {
    ...document,
    definitions: document.definitions.map((definition) =>
      definition.kind === graphql.Kind.OPERATION_DEFINITION
        ? { ...definition, directives: [...definition.directives ?? [], directive] }
        : definition
    )
  }
}

const outcomes: Record<string, Outcome> = {}
for (const input of JSON.parse(readFileSync(0, "utf8")) as ReadonlyArray<EngineInput>) {
  try {
    outcomes[input.id] = await runCase(input)
  } catch (error) {
    throw new Error(`${input.id} stopped the engine`, { cause: error })
  }
}
const report: EngineReport = { engine: "graphql-js", version: graphql.version, entry, outcomes }
console.log(JSON.stringify(report))
