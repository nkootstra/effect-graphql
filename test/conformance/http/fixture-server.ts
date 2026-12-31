import type { IncomingMessage, ServerResponse } from "node:http"
import { bodyLimit } from "./cases.ts"
import { type Endpoint, listen } from "./harness.ts"

/** One thing the fixture server can do wrong. */
export type Defect =
  | "mutates-on-get"
  | "judges-get-by-the-first-operation"
  | "reads-before-checking-variables"
  | "ignores-get-variables"
  | "decodes-as-latin1"
  | "runs-batches"
  | "redirects"
  | "adds-a-path-to-request-errors"
  | "omits-allow"
  | "adds-an-entry"
  | "returns-malformed-extensions"
  | "parses-before-checking-size"
  | "ignores-qualities"
  | "answers-200-for-everything"
  | "returns-null-data-for-request-errors"
  | "returns-empty-errors"
  | "returns-malformed-errors"
  | "returns-malformed-error-entries"
  | "answers-500-for-null-data"
  | "relabels-only-200"
  | "omits-error-paths"
  | "ignores-accept"
  | "ignores-exclusions"
  | "always-answers-graphql-response"
  | "answers-errors-as-plain-json"
  | "omits-vary"
  | "runs-before-checking-content-type"
  | "plain-json-content-type"

interface Reply {
  readonly status: number
  readonly body: { readonly data?: unknown; readonly errors?: unknown }
  readonly headers?: Readonly<Record<string, string>>
}

const preferred = "application/graphql-response+json"
const legacy = "application/json"

/** Whether this is JSON in UTF-8. */
const isJson = (type = "") => /^application\/json(; ?charset="?utf-8"?)?$/i.test(type)

const isMap = (value: unknown): boolean => value === undefined || value === null || (typeof value === "object" && !Array.isArray(value))

/** The quality that an Accept header gives a media type. The most specific range decides. */
const quality = (accept: string, type: string): number => {
  // This is enough for the headers in the cases, where a quoted text only has to go.
  const ranges = accept.replaceAll(/"(\\.|[^"\\])*"/g, "").split(",").flatMap((text) => {
    const [range = "", ...parameters] = text.split(";").map((part) => part.trim().toLowerCase())
    const q = parameters.find((parameter) => parameter.startsWith("q="))
    const weight = q === undefined ? 1 : Number(q.slice(2))
    return Number.isNaN(weight) || parameters.includes("charset=iso-8859-1") ? [] : [{ range, hasCharset: parameters.some((parameter) => parameter.startsWith("charset=")), quality: weight }]
  })
  for (const range of [type, "application/*", "*/*"]) {
    const all = ranges.filter((candidate) => candidate.range === range)
    const withCharset = all.filter(({ hasCharset }) => hasCharset)
    if (all.length > 0) return Math.max(...(withCharset.length > 0 ? withCharset : all).map((candidate) => candidate.quality))
  }
  return 0
}

/**
 * Answers the HTTP cases from a table. It contains no GraphQL engine; it exists
 * to show that the harness accepts correct responses and rejects wrong ones.
 */
export const startFixtureServer = (defect?: Defect): Promise<Endpoint> => {
  const calls: Array<"query" | "mutation"> = []
  const refuse = (status: number, message: string, headers: Reply["headers"] = {}): Reply => ({
    status,
    headers,
    body: {
      ...(defect === "returns-null-data-for-request-errors" ? { data: null } : {}),
      errors: defect === "returns-malformed-errors" ? message : [{ message, ...(defect === "returns-malformed-error-entries" ? { extensions: 42 } : {}), ...(defect === "adds-a-path-to-request-errors" ? { path: ["missing"] } : {}) }]
    }
  })
  const touch = (): Reply => {
    calls.push("mutation")
    return { status: 200, body: { data: { touch: true } } }
  }
  const read = (reply: Reply): Reply => {
    calls.push("query")
    return reply
  }
  const answers: Readonly<Record<string, (variables: unknown, operationName?: string) => Reply>> = {
    "{ health }": () => read({
      status: 200,
      body: { data: { health: "ok" }, ...(defect === "returns-empty-errors" ? { errors: [] } : {}) }
    }),
    "{ health broken }": () => read({
      status: 294,
      body: {
        data: { health: "ok", broken: null },
        errors: [{ message: "broken", ...(defect === "omits-error-paths" ? {} : { path: ["broken"] }) }]
      }
    }),
    "{ required }": () => read({
      status: defect === "answers-500-for-null-data" ? 500 : 294,
      body: { data: null, errors: [{ message: "required", path: ["required"] }] }
    }),
    [`{ echo(text: "é😀") }`]: () => read({ status: 200, body: { data: { echo: "é😀" } } }),
    "query ($text: String!) { echo(text: $text) }": (variables) => {
      const text = (variables as { readonly text?: unknown } | undefined)?.text
      return typeof text === "string" ? read({ status: 200, body: { data: { echo: text } } }) : refuse(422, "Expected a String")
    },
    "query A { health } query C ($text: String!) { echo(text: $text) }": (_, name) =>
      name === "C" ? read({ status: 200, body: { data: { echo: "hi" } } }) : refuse(422, "Name an operation"),
    [`query A { health } query null { echo(text: "null") }`]: (_, name) =>
      name === "null" ? read({ status: 200, body: { data: { echo: "null" } } }) : refuse(422, "Name an operation"),
    "{ a: health b: broken }": () => read({
      status: 294,
      body: { data: { a: "ok", b: null }, errors: [{ message: "broken", path: ["b"] }] }
    }),
    "query ($text: String) { health }": () => refuse(422, "Unused variable"),
    "mutation { touch } fragment F on Query { health }": () => refuse(422, "Unused fragment"),
    "mutation { a: touch b: touch }": () => {
      touch()
      touch()
      return { status: 200, body: { data: { a: true, b: true } } }
    },
    "": () => refuse(400, "Syntax error"),
    [`query A { health } query B { echo(text: "b") }`]: (_, name) =>
      name === "B" ? read({ status: 200, body: { data: { echo: "b" } } }) : refuse(422, "Name an operation"),
    "query A { health } query B { health }": () => refuse(422, "Name an operation"),
    "query A { health }": (_, name) =>
      name === undefined || name === "A" ? read({ status: 200, body: { data: { health: "ok" } } }) : refuse(422, "Unknown operation"),
    "mutation { touch }": touch,
    "query A { health } mutation B { touch }": touch,
    "mutation A { touch } mutation B { touch }": () => refuse(422, "Name an operation"),
    "query ($if: Boolean!) { health @skip(if: $if) }": (variables) => {
      const value = (variables as { readonly if?: unknown } | undefined)?.if
      if (value === true) return { status: 200, body: { data: {} } }
      if (defect === "reads-before-checking-variables") read({ status: 200, body: {} })
      return refuse(422, "Expected a Boolean")
    },
    "{": () => refuse(400, "Syntax error"),
    "{ missing }": () => refuse(422, "Unknown field")
  }

  /** The media type for a success, or nothing when the client accepts none. */
  const negotiate = (accept: string): string | undefined => {
    if (defect === "ignores-accept") return preferred
    const weigh = (type: string) => defect === "ignores-exclusions" && quality(accept, type) === 0 && accept.includes(type)
      ? 1
      : quality(accept, type)
    const [first, second] = [weigh(preferred), weigh(legacy)]
    if (first === 0 && second === 0) return undefined
    return first >= second || (defect === "ignores-qualities" && first > 0) || defect === "always-answers-graphql-response" ? preferred : legacy
  }

  const reply = async (request: IncomingMessage, acceptable: boolean): Promise<Reply> => {
    if (!acceptable) return refuse(406, "No acceptable media type")
    const allow: Readonly<Record<string, string>> = defect === "omits-allow" ? {} : { allow: "GET, POST" }
    if (request.method === "GET") {
      const parameters = new URL(request.url ?? "", "http://localhost").searchParams
      if (["query", "variables"].some((name) => parameters.getAll(name).length > 1)) return refuse(422, "Give a parameter once")
      const query = parameters.get("query")
      if (query === null) return refuse(422, "Give a query")
      const named = parameters.get("operationName") === "B" && defect !== "judges-get-by-the-first-operation"
      if ((query.startsWith("mutation") || named) && defect !== "mutates-on-get") return refuse(405, "Use POST for mutations", allow)
      let variables: unknown
      try {
        if (defect !== "ignores-get-variables") variables = JSON.parse(parameters.get("variables") || "{}")
      } catch {
        return refuse(422, "Malformed variables")
      }
      if (!isMap(variables)) return refuse(422, "Variables must be an object")
      return answers[query]?.(variables, parameters.get("operationName") || undefined) ?? refuse(422, "Unknown query")
    }
    if (request.method !== "POST") return refuse(405, "Use GET or POST", allow)
    const chunks: Array<Buffer> = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const bytes = Buffer.concat(chunks)
    const text = bytes.toString(defect === "decodes-as-latin1" ? "latin1" : "utf8")
    if (bytes.length > bodyLimit && defect !== "parses-before-checking-size") return refuse(413, "Body too large")
    const supported = isJson(request.headers["content-type"])
    if (!supported && defect !== "runs-before-checking-content-type") return refuse(415, "Send application/json")
    if (text.includes("\ufffd")) return refuse(400, "Malformed UTF-8")
    let envelope: { readonly query?: unknown; readonly operationName?: unknown; readonly variables?: unknown; readonly extensions?: unknown }
    try {
      envelope = JSON.parse(text) as typeof envelope
    } catch {
      return refuse(400, "Malformed JSON")
    }
    if (Array.isArray(envelope)) return defect === "runs-batches" ? touch() : refuse(422, "Send one request")
    const { extensions, operationName, query, variables } = envelope
    if (typeof query !== "string" || !isMap(variables) || !isMap(extensions) || !["string", "undefined"].includes(typeof (operationName ?? undefined))) {
      return refuse(422, "Malformed request")
    }
    const result = answers[query]?.(variables, operationName as string | undefined) ?? refuse(422, "Unknown query")
    return supported ? result : refuse(415, "Send application/json")
  }

  const respond = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (defect === "redirects" && request.url === "/graphql") {
      response.writeHead(307, { location: "/other" }).end()
      return
    }
    const negotiated = negotiate(request.headers.accept ?? "*/*")
    const { status, headers, body } = await reply(request, negotiated !== undefined)
    // `application/json` says nothing about GraphQL, so a failure keeps the type that does.
    const type = (defect === "relabels-only-200" ? status === 200 : status < 300) || defect === "answers-errors-as-plain-json" ? negotiated ?? preferred : preferred
    response.writeHead(defect === "answers-200-for-everything" ? 200 : status, {
      "content-type": `${defect === "plain-json-content-type" ? legacy : type}; charset=utf-8`,
      ...(defect === "omits-vary" ? {} : { vary: "Accept" }),
      ...headers
    })
    response.end(JSON.stringify({
      ...body,
      ...(defect === "adds-an-entry" ? { debug: true } : {}),
      ...(defect === "returns-malformed-extensions" ? { extensions: 42 } : {})
    }))
  }
  return listen((request, response) => {
    respond(request, response).catch((error: Error) => response.destroy(error))
  }, () => calls)
}
