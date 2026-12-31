import type { Json } from "../outcome.ts"

/**
 * The schema behind every HTTP case:
 *
 *   type Query { health: String!  broken: String  required: String!  echo(text: String!): String }
 *   type Mutation { touch: Boolean! }
 *
 * `broken` and `required` always fail. The endpoint counts each resolver that runs.
 */
export interface HttpCase {
  readonly id: string
  /**
   * The weakest rule that the whole expectation needs. `must` and `should` are the
   * specification's words, and `policy` is this project's choice where it leaves
   * room. The library has to pass every case; a failure names its level.
   */
  readonly level: "must" | "should" | "policy"
  readonly method: "GET" | "POST" | "PUT" | "DELETE"
  /** The parameters of the URL. A list gives a parameter more than once. */
  readonly query?: Readonly<Record<string, string | ReadonlyArray<string>>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string | Uint8Array<ArrayBuffer>
  readonly expected: {
    readonly status: number
    readonly headers: Readonly<Record<string, RegExp>>
    readonly data?: Json
    /** `request` for errors before execution. A list holds the path of each execution error. */
    readonly errors?: "request" | ReadonlyArray<ReadonlyArray<string | number>>
    /** How often a mutation resolver may have run. */
    readonly mutations: number
  }
}

const accept = "application/graphql-response+json"
const json = { "content-type": "application/json", accept }
// The body depends on Accept, so a cache has to know that. This is HTTP's rule, not one of GraphQL.
const vary = /(^|,)\s*(accept|\*)\s*(,|$)/i
const graphqlResponse = { "content-type": /^application\/graphql-response\+json; *charset=(utf-8|"utf-8")$/i, vary }
/** A client that knows only `application/json` gets that type back, but only with a 2xx status. */
const legacyResponse = { "content-type": /^application\/json; *charset=(utf-8|"utf-8")$/i, vary }
const allowsPost = /(^|,)\s*POST\s*(,|$)/
const post = (query: string, rest: Readonly<Record<string, Json>> = {}) => JSON.stringify({ query, ...rest })

const success = { status: 200, data: { health: "ok" }, mutations: 0 } as const
/** Asks for `health` with one Accept header. */
const negotiation = (
  id: string,
  level: HttpCase["level"],
  value: string,
  headers: HttpCase["expected"]["headers"]
): HttpCase => ({
  id: `http.accept.${id}`,
  level,
  method: "POST",
  headers: { ...json, accept: value },
  body: post("{ health }"),
  expected: { ...success, headers }
})

/** Nothing ran. */
const refused = { headers: graphqlResponse, errors: "request", mutations: 0 } as const

/** Requests larger than this must be refused before they are parsed. */
export const bodyLimit = 10_000

export const httpCases: ReadonlyArray<HttpCase> = [
  {
    id: "http.post.success",
    level: "should",
    method: "POST",
    headers: json,
    body: post("{ health }"),
    expected: { status: 200, headers: graphqlResponse, data: { health: "ok" }, mutations: 0 }
  },
  {
    id: "http.post.mutation",
    level: "should",
    method: "POST",
    headers: json,
    body: post("mutation { touch }"),
    expected: { status: 200, headers: graphqlResponse, data: { touch: true }, mutations: 1 }
  },
  {
    id: "http.status.partialData",
    level: "should",
    method: "POST",
    headers: json,
    body: post("{ health broken }"),
    expected: {
      status: 294,
      headers: graphqlResponse,
      data: { health: "ok", broken: null },
      errors: [["broken"]],
      mutations: 0
    }
  },
  {
    id: "http.status.nullData",
    level: "should",
    method: "POST",
    headers: json,
    body: post("{ required }"),
    expected: { status: 294, headers: graphqlResponse, data: null, errors: [["required"]], mutations: 0 }
  },
  {
    id: "http.status.malformedJson",
    level: "should",
    method: "POST",
    headers: json,
    body: "{",
    expected: { status: 400, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.status.malformedRequest",
    level: "should",
    method: "POST",
    headers: json,
    body: JSON.stringify({ query: "{ health }", variables: [7] }),
    expected: { status: 422, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.status.syntaxError",
    level: "should",
    method: "POST",
    headers: json,
    body: post("{"),
    expected: { status: 400, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.status.validationError",
    level: "should",
    method: "POST",
    headers: json,
    body: post("{ missing }"),
    expected: { status: 422, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.post.utf8",
    level: "should",
    method: "POST",
    headers: json,
    body: post(`{ echo(text: "é😀") }`),
    expected: { status: 200, headers: graphqlResponse, data: { echo: "é😀" }, mutations: 0 }
  },
  {
    // The specification does not define batches, and this library does not accept them by default.
    id: "http.status.batch",
    level: "policy",
    method: "POST",
    headers: json,
    body: JSON.stringify([{ query: "mutation { touch }" }, { query: "mutation { touch }" }]),
    expected: { status: 422, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    // Refusing is a must, and 405 is what the specification recommends for it.
    id: "http.get.mutation",
    level: "should",
    method: "GET",
    query: { query: "mutation { touch }" },
    headers: { accept },
    expected: { status: 405, headers: { ...graphqlResponse, allow: allowsPost }, errors: "request", mutations: 0 }
  },
  {
    // The operation decides, not the start of the document.
    id: "http.get.mutationByName",
    level: "should",
    method: "GET",
    query: { query: "query A { health } mutation B { touch }", operationName: "B" },
    headers: { accept },
    expected: { status: 405, headers: { ...graphqlResponse, allow: allowsPost }, errors: "request", mutations: 0 }
  },
  {
    id: "http.contentType.unsupported",
    level: "should",
    method: "POST",
    headers: { ...json, "content-type": "text/plain" },
    body: post("mutation { touch }"),
    expected: { status: 415, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.accept.unsupported",
    level: "should",
    method: "POST",
    headers: { ...json, accept: "text/html" },
    body: post("mutation { touch }"),
    expected: { status: 406, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.body.tooLarge",
    level: "should",
    method: "POST",
    headers: json,
    // Malformed as well, so a server that parses it before it checks the size answers 400.
    body: `{"query":"mutation { touch }" ${"x".repeat(bodyLimit)}`,
    expected: { status: 413, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.get.query",
    level: "policy",
    method: "GET",
    query: { query: "{ health }" },
    headers: { accept },
    expected: { ...success, headers: graphqlResponse }
  },
  {
    id: "http.get.variables",
    level: "policy",
    method: "GET",
    query: { query: "query ($if: Boolean!) { health @skip(if: $if) }", variables: `{"if":true}` },
    headers: { accept },
    expected: { status: 200, headers: graphqlResponse, data: {}, mutations: 0 }
  },
  {
    id: "http.method.unsupported",
    level: "should",
    method: "PUT",
    headers: json,
    body: post("mutation { touch }"),
    expected: { status: 405, headers: { ...graphqlResponse, allow: allowsPost }, errors: "request", mutations: 0 }
  },
  {
    id: "http.request.unknownProperty",
    level: "should",
    method: "POST",
    headers: json,
    body: post("{ health }", { operationName: null, variables: null, extensions: null, later: true }),
    expected: { ...success, headers: graphqlResponse }
  },
  {
    id: "http.status.ambiguousOperation",
    level: "should",
    method: "POST",
    headers: json,
    body: post("mutation A { touch } mutation B { touch }"),
    expected: { status: 422, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.status.variableCoercion",
    level: "should",
    method: "POST",
    headers: json,
    body: post("query ($if: Boolean!) { health @skip(if: $if) }", { variables: { if: "no" } }),
    expected: { status: 422, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.post.variables",
    level: "should",
    method: "POST",
    headers: json,
    body: post("query ($text: String!) { echo(text: $text) }", { variables: { text: "hi" } }),
    expected: { status: 200, headers: graphqlResponse, data: { echo: "hi" }, mutations: 0 }
  },
  {
    id: "http.post.operationName",
    level: "should",
    method: "POST",
    headers: json,
    body: post(`query A { health } query B { echo(text: "b") }`, { operationName: "B" }),
    expected: { status: 200, headers: graphqlResponse, data: { echo: "b" }, mutations: 0 }
  },
  {
    id: "http.request.missingQuery",
    level: "should",
    method: "POST",
    headers: json,
    body: JSON.stringify({ operationName: "A" }),
    expected: { status: 422, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    // Any appropriate 4xx status is allowed. 415 is what another unsupported type gets.
    id: "http.contentType.missing",
    level: "policy",
    method: "POST",
    headers: { accept },
    body: post("{ health }"),
    expected: { status: 415, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.status.ambiguousQuery",
    level: "should",
    method: "POST",
    headers: json,
    body: post("query A { health } query B { health }"),
    expected: { status: 422, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.status.unknownOperation",
    level: "should",
    method: "POST",
    headers: json,
    body: post("query A { health }", { operationName: "B" }),
    expected: { status: 422, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  {
    id: "http.status.variableType",
    level: "should",
    method: "POST",
    headers: json,
    body: post("query ($text: String!) { echo(text: $text) }", { variables: { text: 1 } }),
    expected: { status: 422, headers: graphqlResponse, errors: "request", mutations: 0 }
  },
  negotiation("legacy", "should", "application/json", legacyResponse),
  negotiation("priority", "must", "application/json;q=0.5, application/graphql-response+json;q=0.9", graphqlResponse),
  negotiation("legacyPreferred", "should", "application/json;q=0.9, application/graphql-response+json;q=0.5", legacyResponse),
  negotiation("excluded", "must", "application/graphql-response+json;q=0, application/json", legacyResponse),
  negotiation("wildcard", "policy", "text/html, */*;q=0.1", graphqlResponse),
  negotiation("subtypeWildcard", "policy", "application/*", graphqlResponse),
  negotiation("wildcardExcluded", "must", "*/*, application/graphql-response+json;q=0", legacyResponse),
  // The order of the entries only decides when the qualities are equal, and then the type of the specification goes first.
  negotiation("recommended", "must", "application/graphql-response+json, application/json;q=0.9", graphqlResponse),
  negotiation("equalQuality", "policy", "application/json, application/graphql-response+json", graphqlResponse),
  negotiation("specificRange", "must", "application/*;q=0.2, application/json;q=0.8, */*;q=0.9", legacyResponse),
  negotiation("letterCase", "must", "Application/JSON;Q=1", legacyResponse),
  negotiation("charset", "must", "application/graphql-response+json; charset=utf-8, application/json;q=0.5", graphqlResponse),
  negotiation("quotedComma", "must", `text/html;note="a, application/graphql-response+json, b", application/json`, legacyResponse),
  // RFC 9110 does not say what to do with an entry that has mistakes. Here it counts as absent.
  negotiation("repeatedType", "policy", "application/graphql-response+json;q=0.1, application/graphql-response+json;q=0.9, application/json;q=0.5", { ...graphqlResponse }),
  negotiation("escapedQuote", "policy", `text/html;note="\\", application/graphql-response+json, ", application/json`, legacyResponse),
  negotiation("charsetExcluded", "policy", "application/graphql-response+json;charset=utf-8;q=0, application/graphql-response+json, application/json;q=0.1", legacyResponse),
  negotiation("malformedEntry", "policy", "graphql, application/graphql-response+json;q=high, ;;, application/json;q=0.1", legacyResponse),
  ...([
    ["everythingExcluded", "should", "*/*;q=0"],
    ["onlyTypeExcluded", "should", "application/graphql-response+json;q=0"],
    ["otherCharset", "should", "application/json;charset=iso-8859-1"],
    ["onlyMalformed", "policy", "graphql"]
  ] as const).map(([id, level, value]): HttpCase => ({
    id: `http.accept.${id}`,
    level,
    method: "POST",
    headers: { ...json, accept: value },
    body: post("mutation { touch }"),
    expected: { ...refused, status: 406 }
  })),
  {
    // Nothing outside the body of a POST request is part of the GraphQL request.
    id: "http.url.otherParameters",
    level: "should",
    method: "POST",
    query: { trace: "1", query: "{ missing }" },
    headers: json,
    body: post("{ health }"),
    expected: { ...success, headers: graphqlResponse }
  },
  {
    id: "http.format.escapes",
    level: "must",
    method: "POST",
    headers: json,
    body: String.raw`{"query":"query ($text: String!) { echo(text: $text) }","variables":{"text":"\u00e9\ud83d\ude00\n\"\\\/"}}`,
    expected: { status: 200, headers: graphqlResponse, data: { echo: `é😀\n"\\/` }, mutations: 0 }
  },
  ...([
    ["charset", "application/json; charset=utf-8"],
    ["letterCase", `Application/JSON;Charset="UTF-8"`]
  ] as const).map(([id, contentType]): HttpCase => ({
    id: `http.mediaType.${id}`,
    level: "must",
    method: "POST",
    headers: { ...json, "content-type": contentType },
    body: post(`{ echo(text: "é😀") }`),
    expected: { status: 200, headers: graphqlResponse, data: { echo: "é😀" }, mutations: 0 }
  })),
  {
    id: "http.mediaType.otherCharset",
    level: "should",
    method: "POST",
    headers: { ...json, "content-type": "application/json; charset=iso-8859-1" },
    body: post("mutation { touch }"),
    expected: { ...refused, status: 415 }
  },
  {
    id: "http.request.everyParameter",
    level: "should",
    method: "POST",
    headers: json,
    body: post("query A { health } query C ($text: String!) { echo(text: $text) }", { operationName: "C", variables: { text: "hi" }, extensions: { trace: true } }),
    expected: { status: 200, headers: graphqlResponse, data: { echo: "hi" }, mutations: 0 }
  },
  ...([
    ["queryType", { query: 1 }],
    ["operationNameType", { query: "{ health }", operationName: 1 }],
    ["extensionsType", { query: "{ health }", extensions: [] }]
  ] as const).map(([id, envelope]): HttpCase => ({
    id: `http.request.${id}`,
    level: "should",
    method: "POST",
    headers: json,
    body: JSON.stringify(envelope),
    expected: { ...refused, status: 422 }
  })),
  {
    id: "http.response.aliasedError",
    level: "should",
    method: "POST",
    headers: json,
    body: post("{ a: health b: broken }"),
    expected: { status: 294, headers: graphqlResponse, data: { a: "ok", b: null }, errors: [["b"]], mutations: 0 }
  },
  {
    id: "http.validation.unusedVariable",
    level: "should",
    method: "POST",
    headers: json,
    body: post("query ($text: String) { health }"),
    expected: { ...refused, status: 422 }
  },
  {
    id: "http.validation.unusedFragment",
    level: "should",
    method: "POST",
    headers: json,
    body: post("mutation { touch } fragment F on Query { health }"),
    expected: { ...refused, status: 422 }
  },
  {
    id: "http.execution.mutations",
    level: "should",
    method: "POST",
    headers: json,
    body: post("mutation { a: touch b: touch }"),
    expected: { status: 200, headers: graphqlResponse, data: { a: true, b: true }, mutations: 2 }
  },
  {
    // The start of the text of a JSON string, then a byte that no UTF-8 text has.
    id: "http.status.invalidUtf8",
    level: "should",
    method: "POST",
    headers: json,
    body: Uint8Array.from([...new TextEncoder().encode(`{"query":"mutation { touch } #`), 0xff, 0x22, 0x7d]),
    expected: { ...refused, status: 400 }
  },
  {
    id: "http.method.delete",
    level: "should",
    method: "DELETE",
    headers: json,
    body: post("mutation { touch }"),
    expected: { ...refused, status: 405, headers: { ...graphqlResponse, allow: allowsPost } }
  },
  {
    id: "http.get.emptyParameters",
    level: "must",
    method: "GET",
    query: { query: "{ health }", operationName: "", variables: "", extensions: "" },
    headers: { accept },
    expected: { ...success, headers: graphqlResponse }
  },
  {
    // In a URL this is a name, and not the absence of one.
    id: "http.get.operationNamedNull",
    level: "must",
    method: "GET",
    query: { query: `query A { health } query null { echo(text: "null") }`, operationName: "null" },
    headers: { accept },
    expected: { status: 200, headers: graphqlResponse, data: { echo: "null" }, mutations: 0 }
  },
  {
    id: "http.get.unicode",
    level: "must",
    method: "GET",
    query: { query: "query ($text: String!) { echo(text: $text) }", variables: `{"text":"é😀 +&="}` },
    headers: { accept },
    expected: { status: 200, headers: graphqlResponse, data: { echo: "é😀 +&=" }, mutations: 0 }
  },
  {
    id: "http.get.legacy",
    level: "should",
    method: "GET",
    query: { query: "{ health }" },
    headers: { accept: "application/json" },
    expected: { ...success, headers: legacyResponse }
  },
  ...([
    ["missingQuery", "should", 422, {}],
    ["emptyQuery", "should", 400, { query: "" }],
    ["syntaxError", "should", 400, { query: "{" }],
    ["variablesNotJson", "should", 422, { query: "{ health }", variables: "{" }],
    ["variablesType", "should", 422, { query: "{ health }", variables: "[7]" }],
    ["variableCoercion", "should", 422, { query: "query ($text: String!) { echo(text: $text) }", variables: `{"text":1}` }],
    // The specification does not say which of them counts, so a proxy and this server could each choose another one.
    ["duplicateQuery", "policy", 422, { query: ["{ health }", "{ health }"] }],
    ["duplicateVariables", "policy", 422, { query: "{ health }", variables: ["{}", "{}"] }]
  ] as const).map(([id, level, status, query]): HttpCase => ({
    id: `http.get.${id}`,
    level,
    method: "GET",
    query,
    headers: { accept },
    expected: { ...refused, status }
  })),
  {
    id: "http.accept.legacyPartialData",
    level: "should",
    method: "POST",
    headers: { ...json, accept: "application/json" },
    body: post("{ health broken }"),
    expected: { status: 294, headers: legacyResponse, data: { health: "ok", broken: null }, errors: [["broken"]], mutations: 0 }
  },
  {
    id: "http.accept.legacyError",
    level: "should",
    method: "POST",
    headers: { ...json, accept: "application/json" },
    body: post("{ missing }"),
    expected: { status: 422, headers: graphqlResponse, errors: "request", mutations: 0 }
  }
]
