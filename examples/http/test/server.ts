import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import { Context, Deferred, Effect, Layer, Queue, Ref } from "effect"
import { HttpRouter, HttpServer, type HttpServerRequest } from "effect/http"
import { connect } from "node:net"
import { viewerFromHeader } from "../src/app.ts"
import { graphqlRoute, type RouteOptions } from "../src/route.ts"
import { schema, type Viewer } from "../src/schema.ts"
import { type User, Users } from "../src/users.ts"

export const ada: User = { id: "1", name: "Ada", email: "ada@example.com" }
export const grace: User = { id: "2", name: "Grace", email: "grace@example.com" }

/** What the server did, seen from outside the route. */
export class Activity extends Context.Service<Activity, {
  /** How often a resolver asked for users. Every query in these tests that may not run would do that. */
  readonly reads: Ref.Ref<number>
  readonly applicationLayers: Ref.Ref<number>
  readonly requestLayers: Ref.Ref<number>
  /** Has one entry for each request layer that was released. */
  readonly released: Queue.Queue<"released">
}>()("test/Activity") {
  static readonly layer = Layer.effect(Activity, Effect.gen(function*() {
    return {
      reads: yield* Ref.make(0),
      applicationLayers: yield* Ref.make(0),
      requestLayers: yield* Ref.make(0),
      released: yield* Queue.unbounded<"released">()
    }
  }))
}

interface ServerOptions extends Pick<RouteOptions<never, never>, "maxBodySize"> {
  /** Runs before a user is read. */
  readonly onRead?: Effect.Effect<void>
}

/** The same schema and route as the application, with another backend. */
const serve = ({ maxBodySize, onRead = Effect.void }: ServerOptions) => {
  const users = Layer.effect(Users, Effect.gen(function*() {
    const { applicationLayers, reads } = yield* Activity
    yield* Ref.update(applicationLayers, (count) => count + 1)
    const read = Effect.andThen(Ref.update(reads, (count) => count + 1), onRead)
    return {
      all: Effect.as(read, [ada, grace]),
      find: (id: string) => Effect.as(read, [ada, grace].find((user) => user.id === id) ?? null)
    }
  }))
  const request: Layer.Layer<Viewer, never, Activity | HttpServerRequest.HttpServerRequest> = Layer.merge(
    viewerFromHeader,
    Layer.effectDiscard(Effect.gen(function*() {
      const { released, requestLayers } = yield* Activity
      yield* Effect.acquireRelease(Ref.update(requestLayers, (count) => count + 1), () => Queue.offer(released, "released"))
    }))
  )
  return graphqlRoute(schema, { path: "/graphql", request, ...(maxBodySize === undefined ? {} : { maxBodySize }) }).pipe(
    HttpRouter.provideRequest(Layer.merge(users, Layer.effect(Activity, Activity))),
    (route) => HttpRouter.serve(route, { disableLogger: true, disableListenLog: true }),
    // Listens on a free port of 127.0.0.1, until the test ends.
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provideMerge(Activity.layer)
  )
}

/** Runs a test with its own server. Its connections close first, because a server waits for them when it stops. */
export const withServer = (options: ServerOptions = {}) => <A, E, R>(test: Effect.Effect<A, E, R>) =>
  test.pipe(Effect.scoped, Effect.provide(serve(options)))

const origin = Effect.map(HttpServer.HttpServer, ({ address }) => HttpServer.formatAddress(address))

export interface Reply {
  readonly status: number
  readonly statusText: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: unknown
}

/** Sends a request over a real connection. A body of bytes gets no Content-Type of its own. */
export const send = Effect.fn(function*(body: string | object, headers: Readonly<Record<string, string>> = {}, method = "POST") {
  const url = `${yield* origin}/graphql`
  return yield* Effect.promise(async (signal): Promise<Reply> => {
    const response = await fetch(url, {
      method,
      signal,
      headers,
      ...(method === "GET" ? {} : { body: new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)) })
    })
    const { status, statusText } = response
    return { status, statusText, headers: Object.fromEntries(response.headers), body: JSON.parse(await response.text()) as unknown }
  })
})

export const json = { "content-type": "application/json" }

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
      connection.on("close", () => Deferred.doneUnsafe(response, Effect.succeed(`${received}[closed${problem}]`)))
      return connection
    }),
    (connection) => Effect.sync(() => connection.destroy())
  )
  socket.write(text)
  /** `response` is all that arrived until the response was complete or the connection closed. */
  return { disconnect: Effect.sync(() => socket.destroy()), response: Deferred.await(response) }
})
