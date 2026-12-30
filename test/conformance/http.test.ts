import { readFileSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { describe, expect, it, onTestFinished } from "vitest"
import type { Coverage } from "../../scripts/conformance/coverage.ts"
import { startConformanceServer } from "../../examples/http/test/conformance-server.ts"
import { bodyLimit, type HttpCase, httpCases } from "./http/cases.ts"
import { type Defect, startFixtureServer } from "./http/fixture-server.ts"
import { type Endpoint, exchange, httpDifferences, listen } from "./http/harness.ts"

const start = async (defect?: Defect) => {
  const endpoint = await startFixtureServer(defect)
  onTestFinished(endpoint.close)
  return endpoint
}

const caseNamed = (id: string) => {
  const found = httpCases.find((input) => input.id === id)
  if (found === undefined) throw new Error(`There is no HTTP case ${id}`)
  return found
}

describe("harness only: a correct fixture server", () => {
  it.each(httpCases.map((input) => [input.id, input] as const))("%s", async (_id, input) => {
    expect(await httpDifferences(await start(), input), `level: ${input.level}`).toEqual([])
  })
})

// The library has no HTTP support. These cases run with the route of the example, which applications can copy.
const { outsideExample } = JSON.parse(readFileSync(join(import.meta.dirname, "coverage.json"), "utf8")) as Coverage
const isOutside = new Set(outsideExample.map((item) => item.case))
const startExample = async () => {
  const endpoint = await startConformanceServer(bodyLimit)
  onTestFinished(endpoint.close)
  return endpoint
}

describe("example only: the route in examples/http", () => {
  it.each(httpCases.filter(({ id }) => !isOutside.has(id)).map((input) => [input.id, input] as const))("%s", async (_id, input) => {
    expect(await httpDifferences(await startExample(), input), `level: ${input.level}`).toEqual([])
  })
})

const answerOf = async (endpoint: Endpoint, input: HttpCase) => {
  const response = await exchange(endpoint, input)
  return { status: response.status, type: response.headers.get("content-type"), body: await response.text() }
}
/** Whether a client that prefers the GraphQL media type gets the same answer. */
const ignoresAccept = async (endpoint: Endpoint, input: HttpCase): Promise<boolean> => {
  const preferred = { ...input, headers: { ...input.headers, accept: "application/graphql-response+json" } }
  return isDeepStrictEqual(await answerOf(endpoint, input), await answerOf(endpoint, preferred))
}

describe("example only: cases that need a feature it does not have", () => {
  const ofAccept = outsideExample.filter(({ needs }) => needs === "Accept")

  it.each(outsideExample.filter((item) => !ofAccept.includes(item)).map((item) => [item.case, item.needs] as const))("%s", async (id, needs) => {
    const { errors = [] } = JSON.parse((await answerOf(await startExample(), caseNamed(id))).body) as { readonly errors?: ReadonlyArray<{ readonly message: string }> }
    expect(errors.map(({ message }) => message)).toContainEqual(expect.stringContaining(needs))
  })

  it.each(ofAccept.map((item) => [item.case] as const))("%s", async (id) => {
    const input = caseNamed(id)
    expect(id).toMatch(/^http\.accept\./)
    expect(await ignoresAccept(await startExample(), input)).toBe(true)
  })
})

it("harness only: notices a server that chooses by Accept", async () => {
  expect(await ignoresAccept(await start(), caseNamed("http.accept.legacy"))).toBe(false)
  expect(await ignoresAccept(await start("ignores-accept"), caseNamed("http.accept.legacy"))).toBe(true)
})

it("harness only: sends the headers of a case, and no Content-Type of its own", async () => {
  const seen: Array<ReadonlyArray<string | undefined>> = []
  const endpoint = await listen(({ headers }, response) => {
    seen.push([headers["content-type"], headers.accept])
    response.end()
  }, () => [])
  onTestFinished(endpoint.close)
  await exchange(endpoint, caseNamed("http.contentType.missing"))
  await exchange(endpoint, caseNamed("http.contentType.unsupported"))
  await exchange(endpoint, caseNamed("http.accept.legacy"))
  expect(seen).toEqual([
    [undefined, "application/graphql-response+json"],
    ["text/plain", "application/graphql-response+json"],
    ["application/json", "application/json"]
  ])
})

describe("harness only: a wrong fixture server is rejected", () => {
  it.each<readonly [Defect, string, string]>([
    ["mutates-on-get", "http.get.mutation", "mutations: expected 0, got 1"],
    ["reads-before-checking-variables", "http.status.variableCoercion", "resolvers: expected 0, got 1"],
    ["ignores-get-variables", "http.get.variables", "status: expected 200, got 422"],
    ["decodes-as-latin1", "http.post.utf8", "status: expected 200, got 422"],
    ["runs-batches", "http.status.batch", "mutations: expected 0, got 1"],
    ["redirects", "http.post.success", "status: expected 200, got 307"],
    ["adds-a-path-to-request-errors", "http.status.validationError", "a request error has no path"],
    ["omits-allow", "http.get.mutation", "allow: expected"],
    ["answers-200-for-everything", "http.status.partialData", "status: expected 294, got 200"],
    ["returns-null-data-for-request-errors", "http.status.validationError", "has data: expected false, got true"],
    ["ignores-accept", "http.accept.unsupported", "status: expected 406, got 200"],
    ["ignores-exclusions", "http.accept.excluded", "content-type: expected"],
    ["always-answers-graphql-response", "http.accept.legacy", "content-type: expected"],
    ["answers-errors-as-plain-json", "http.accept.legacyError", "content-type: expected"],
    ["ignores-qualities", "http.accept.legacyPreferred", "content-type: expected"],
    ["judges-get-by-the-first-operation", "http.get.mutationByName", "status: expected 405, got 200"],
    ["parses-before-checking-size", "http.body.tooLarge", "status: expected 413, got 400"],
    ["adds-an-entry", "http.post.success", "body: debug is not an entry of a response"],
    ["returns-malformed-extensions", "http.post.success", "extensions: expected a map"],
    ["omits-vary", "http.accept.priority", "vary: expected"],
    ["returns-empty-errors", "http.post.success", "errors: expected no such key, got []"],
    ["returns-malformed-errors", "http.status.validationError", "errors: expected a list"],
    ["returns-malformed-error-entries", "http.status.validationError", "errors: expected a list"],
    ["answers-500-for-null-data", "http.status.nullData", "status: expected 294, got 500"],
    ["relabels-only-200", "http.accept.legacyPartialData", "content-type: expected"],
    ["omits-error-paths", "http.status.partialData", 'error paths: expected [["broken"]], got [null]'],
    ["runs-before-checking-content-type", "http.contentType.unsupported", "mutations: expected 0, got 1"],
    ["plain-json-content-type", "http.post.success", "content-type: expected"]
  ])("%s fails %s", async (defect, id, difference) => {
    expect((await httpDifferences(await start(defect), caseNamed(id))).join("\n")).toContain(difference)
  })
})
