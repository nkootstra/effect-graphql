import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import { Deferred, Effect, Layer } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { connect } from "node:net"

/** Runs a test with a server of its own on a free port. Its connections close first, because a server waits for them when it stops. */
export const withServer = <E, R>(route: Layer.Layer<never, E, R>) => <A, E2, R2>(test: Effect.Effect<A, E2, R2>) =>
  test.pipe(
    Effect.scoped,
    Effect.provide(HttpRouter.serve(route, { disableLogger: true, disableListenLog: true }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)))
  )

export const origin = Effect.map(HttpServer.HttpServer, ({ address }) => HttpServer.formatAddress(address))

export interface Reply {
  readonly status: number
  readonly statusText: string
  readonly headers: Readonly<Record<string, string>>
  /** Parsed when it is JSON. */
  readonly body: unknown
}

export interface Sent {
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  /** The path and the parameters of the URL. */
  readonly url?: string
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** Sends a request over a real connection. An object becomes JSON. */
export const send = Effect.fn(function*(body: string | object | undefined, { headers = json, method = "POST", url = "/graphql" }: Sent = {}) {
  const base = yield* origin
  return yield* Effect.promise(async (signal): Promise<Reply> => {
    const response = await fetch(base + url, {
      method,
      signal,
      headers,
      // Bytes, because `fetch` adds a Content-Type of its own to text.
      ...(body === undefined ? {} : { body: new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)) })
    })
    const { status, statusText } = response
    return { status, statusText, headers: Object.fromEntries(response.headers), body: parsed(await response.text()) }
  })
})

export const json = { "content-type": "application/json" }

/** Reads a response with server-sent events, one block of lines at a time. The client disconnects with the scope. */
export const listen = Effect.fn(function*(body: object | undefined, { headers = {}, method = "POST", url = "/graphql" }: Sent = {}) {
  const base = yield* origin
  const connection = yield* Effect.acquireRelease(Effect.sync(() => new AbortController()), (controller) => Effect.sync(() => controller.abort()))
  const response = yield* Effect.promise(() =>
    fetch(base + url, {
      method,
      signal: connection.signal,
      headers: { ...json, accept: "text/event-stream", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
  )
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader()
  let received = ""
  /** The next block, or undefined after the last one. */
  const block = Effect.promise(async () => {
    while (!received.includes("\n\n")) {
      const chunk = await reader?.read()
      if (chunk?.value === undefined) return received === "" ? undefined : received
      received += chunk.value
    }
    const [first = "", ...others] = received.split("\n\n")
    received = others.join("\n\n")
    return first
  })
  /** The next event. Comments do not count. */
  const event: Effect.Effect<string | undefined> = Effect.flatMap(block, (text) => text === ":" ? event : Effect.succeed(text))
  const rest: Effect.Effect<ReadonlyArray<string>> = Effect.flatMap(event, (text) => text === undefined ? Effect.succeed([]) : Effect.map(rest, (others) => [text, ...others]))
  return { status: response.status, headers: Object.fromEntries(response.headers), block, event, rest, disconnect: Effect.sync(() => connection.abort()) }
})

/** Whether the text is a response with the whole body that its Content-Length promises. */
const isComplete = (text: string): boolean => {
  const [head = "", ...body] = text.split("\r\n\r\n")
  const length = /^content-length: (\d+)$/im.exec(head)?.[1]
  return length !== undefined && Buffer.byteLength(body.join("\r\n\r\n")) >= Number(length)
}

/** Opens a connection and writes text to it as it is, which `fetch` cannot do. It closes with the scope. */
export const open = Effect.fn(function*(text: string | Uint8Array) {
  const { hostname, port } = new URL(yield* origin)
  const response = yield* Deferred.make<string>()
  const closed = yield* Deferred.make<void>()
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const connection = connect(Number(port), hostname)
      let received = ""
      let problem = ""
      connection.setEncoding("utf8")
      connection.on("data", (chunk: string) => {
        received += chunk
        if (isComplete(received)) Deferred.doneUnsafe(response, Effect.succeed(received))
      })
      // A server that refuses a body may reset the connection while the client still sends.
      connection.on("error", ({ message }) => {
        problem = ` (${message})`
      })
      connection.on("close", () => {
        Deferred.doneUnsafe(response, Effect.succeed(`${received}[closed${problem}]`))
        Deferred.doneUnsafe(closed, Effect.void)
      })
      return connection
    }),
    (connection) => Effect.sync(() => connection.destroy())
  )
  socket.write(text)
  /** `response` is all that arrived until the response was complete or the connection closed. */
  return { disconnect: Effect.sync(() => socket.destroy()), stopReading: Effect.sync(() => socket.pause()), response: Deferred.await(response), closed: Deferred.await(closed) }
})

/** The text of a POST request with a body and these headers. */
export const written = (body: object, headers: ReadonlyArray<string> = []): string => {
  const text = JSON.stringify(body)
  return ["POST /graphql HTTP/1.1", "Host: x", "Content-Type: application/json", `Content-Length: ${Buffer.byteLength(text)}`, ...headers, "", text].join("\r\n")
}
