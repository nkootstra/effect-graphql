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
import type { ConformanceCase, EngineReport, ErrorPosition, Json, Outcome } from "../outcome.ts"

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
  return problems.length > 0 ? problems.map(({ message }) => message).join("\n") : schema
}

const runCase = async (input: ConformanceCase): Promise<Outcome> => {
  const calls: Array<string> = []
  const schema = buildSchema(input.schema)
  if (typeof schema === "string") return { phase: "schema", reason: schema, errors: [], calls }

  let document: GraphQL.DocumentNode
  try {
    document = graphql.parse(input.document ?? "")
  } catch (error) {
    if (!(error instanceof graphql.GraphQLError)) throw error
    return { phase: "parse", reason: error.message, errors: positions([error]), calls }
  }
  const invalid = graphql.validate(schema, document)
  if (invalid.length > 0) {
    return { phase: "validate", reason: messages(invalid), errors: positions(invalid), calls }
  }

  const result = await graphql.execute({
    schema,
    document,
    rootValue: input.root,
    variableValues: input.variables,
    operationName: input.operationName,
    fieldResolver: (parent: unknown, args, _context, info) => {
      calls.push(`${info.parentType.name}.${info.fieldName}`)
      const value = isObject(parent) ? parent[info.fieldName] : undefined
      if (isObject(value) && typeof value["$error"] === "string") throw new Error(value["$error"])
      return isObject(value) && value["$arguments"] === true ? JSON.stringify(sorted(args as Json)) : value
    }
  })
  // An outcome cannot express these, so they would disappear from the comparison.
  const extra = Object.keys(result).filter((key) => !["data", "errors", "extensions"].includes(key))
  if (extra.length > 0 || result.errors?.length === 0) {
    throw new Error(`${input.id} returned a malformed response: ${JSON.stringify(result)}`)
  }
  const errors = positions(result.errors ?? [])
  return "data" in result
    ? { phase: "execute", data: JSON.parse(JSON.stringify(result.data)) as Json, errors, calls }
    : { phase: "request", reason: messages(result.errors ?? []), errors, calls }
}

const outcomes: Record<string, Outcome> = {}
for (const input of JSON.parse(readFileSync(0, "utf8")) as ReadonlyArray<ConformanceCase>) {
  try {
    outcomes[input.id] = await runCase(input)
  } catch (error) {
    throw new Error(`${input.id} stopped the engine`, { cause: error })
  }
}
const report: EngineReport = { engine: "graphql-js", version: graphql.version, entry, outcomes }
console.log(JSON.stringify(report))
