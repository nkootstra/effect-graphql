import { describe, expect, it, onTestFinished } from "vitest"
import { startConformanceServer } from "../../packages/graphql/test/http/conformance-server.ts"
import { bodyLimit, httpCases } from "./http/cases.ts"
import { type Defect, startFixtureServer } from "./http/fixture-server.ts"
import { exchange, httpDifferences, listen } from "./http/harness.ts"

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

const startLibrary = async () => {
  const endpoint = await startConformanceServer(bodyLimit)
  onTestFinished(endpoint.close)
  return endpoint
}

describe("native HTTP: the route of the library", () => {
  it.each(httpCases.map((input) => [input.id, input] as const))("%s", async (_id, input) => {
    expect(await httpDifferences(await startLibrary(), input), `level: ${input.level}`).toEqual([])
  })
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
