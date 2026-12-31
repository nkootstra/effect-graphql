import type { AddressInfo } from "node:net"
import { createServer as createHttpServer, type RequestListener } from "node:http"
import type { HttpCase } from "./cases.ts"

export interface Endpoint {
  readonly url: string
  /** The resolvers that ran since the server started. */
  readonly calls: () => ReadonlyArray<"query" | "mutation">
  readonly close: () => Promise<void>
}

/** Serves a listener on a free local port. */
export const listen = async (listener: RequestListener, calls: Endpoint["calls"]): Promise<Endpoint> => {
  const server = createHttpServer(listener)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/graphql`,
    calls,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

/** Sends the request of one case over a real connection. */
export const exchange = (endpoint: Endpoint, input: HttpCase): Promise<Response> => {
  const url = new URL(endpoint.url)
  for (const [name, values] of Object.entries(input.query ?? {})) {
    for (const value of [values].flat()) url.searchParams.append(name, value)
  }
  return fetch(url, {
    method: input.method,
    redirect: "manual",
    headers: { ...input.headers },
    // Bytes, because `fetch` adds a Content-Type of its own to text.
    ...(input.body === undefined ? {} : { body: typeof input.body === "string" ? new TextEncoder().encode(input.body) : input.body })
  })
}

/** Sends one case and describes what differs from its expectation. */
export const httpDifferences = async (endpoint: Endpoint, input: HttpCase): Promise<ReadonlyArray<string>> => {
  const { expected } = input
  const before = endpoint.calls().length
  const response = await exchange(endpoint, input)
  const text = await response.text()

  const found: Array<string> = []
  const compare = (what: string, left: unknown, right: unknown) => {
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      found.push(`${what}: expected ${JSON.stringify(left)}, got ${JSON.stringify(right)}`)
    }
  }
  compare("status", expected.status, response.status)
  for (const [name, pattern] of Object.entries(expected.headers)) {
    const value = response.headers.get(name) ?? "nothing"
    if (!pattern.test(value)) found.push(`${name}: expected ${pattern}, got ${value}`)
  }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return [...found, `body: expected JSON, got ${JSON.stringify(text)}`]
  }
  if (!isRecord(body)) return [...found, `body: expected an object, got ${text}`]
  compare("has data", "data" in expected, "data" in body)
  compare("data", expected.data, body["data"])
  found.push(...errorDifferences(expected.errors, body))
  const unknown = Object.keys(body).filter((key) => !["data", "errors", "extensions"].includes(key))
  if (unknown.length > 0) found.push(`body: ${unknown.join()} is not an entry of a response`)
  if ("extensions" in body && !isRecord(body["extensions"])) found.push("extensions: expected a map")
  const calls = endpoint.calls().slice(before)
  compare("mutations", expected.mutations, calls.filter((kind) => kind === "mutation").length)
  // A request that is refused must not have read anything either.
  if (expected.errors === "request") compare("resolvers", 0, calls.length)
  // Otherwise a counter that never counts would make the check above pass. A result without fields needs no resolver.
  else if (calls.length === 0 && JSON.stringify(expected.data) !== "{}") found.push("resolvers: expected some, got 0")
  return found
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isPositive = (value: unknown): boolean => Number.isInteger(value) && Number(value) > 0

/** Whether an entry of `errors` has the format that the GraphQL specification requires. */
const isError = (error: unknown): boolean => {
  if (!isRecord(error) || typeof error["message"] !== "string") return false
  const { locations = [{ line: 1, column: 1 }], path = [""], extensions = {} } = error
  return Array.isArray(locations) && locations.length > 0 &&
    locations.every((at) => isRecord(at) && isPositive(at["line"]) && isPositive(at["column"])) &&
    Array.isArray(path) && path.length > 0 && typeof path[0] === "string" &&
    path.every((step) => typeof step === "string" || (Number.isInteger(step) && Number(step) >= 0)) &&
    isRecord(extensions)
}

/** Checks the `errors` entry: absent without errors, and otherwise a list of well-formed errors. */
const errorDifferences = (
  expected: HttpCase["expected"]["errors"],
  body: Readonly<Record<string, unknown>>
): ReadonlyArray<string> => {
  const { errors } = body
  if (expected === undefined) return "errors" in body ? [`errors: expected no such key, got ${JSON.stringify(errors)}`] : []
  if (!Array.isArray(errors) || errors.length === 0 || !errors.every(isError)) {
    return [`errors: expected a list of well-formed errors, got ${JSON.stringify(errors)}`]
  }
  if (expected === "request") {
    // Nothing was executed, so no error can belong to a position in the response.
    return errors.some((error) => "path" in (error as object)) ? ["errors: a request error has no path"] : []
  }
  const paths = JSON.stringify((errors as ReadonlyArray<Readonly<Record<string, unknown>>>).map(({ path }) => path ?? null).toSorted())
  const wanted = JSON.stringify(expected.toSorted())
  return paths === wanted ? [] : [`error paths: expected ${wanted}, got ${paths}`]
}
