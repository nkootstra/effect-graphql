/** A subscription and a mutation with real requests to a server. */
import { NodeHttpServer } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer, Queue, Stream } from "effect"
import { HttpBody, HttpClient, type HttpClientResponse, HttpRouter } from "effect/http"
import { TestClock } from "effect/testing"
import { app } from "../src/app.ts"
import { Messages } from "../src/messages.ts"

/** The application on a free port, and a client that sends its requests there. */
const Server = app.pipe(
  HttpRouter.provideRequest(Messages.layer),
  (route) => HttpRouter.serve(route, { disableLogger: true, disableListenLog: true }),
  Layer.provideMerge(NodeHttpServer.layerTest)
)

const send = (query: string, accept: string) =>
  HttpClient.post("/graphql", { headers: { accept }, body: HttpBody.jsonUnsafe({ query }) })

/** What the server sends, without its comments. */
const dataOf = ({ stream }: HttpClientResponse.HttpClientResponse) =>
  stream.pipe(Stream.decodeText, Stream.splitLines, Stream.filter((line) => line.startsWith("data: ")))

describe("a client that subscribes", () => {
  it.effect("gets an event for each new message of its room", () =>
    Effect.gen(function*() {
      const response = yield* send("subscription { messageAdded(room: 1) { text } }", "text/event-stream")
      expect([response.status, response.headers["content-type"]]).toEqual([200, "text/event-stream; charset=utf-8"])
      // The response has started, so the subscription has too.
      yield* send(`mutation { a: sendMessage(room: 2, text: "Another room") { text } b: sendMessage(room: 1, text: "Hello") { text } }`, "application/json")

      const data = yield* Stream.runCollect(Stream.take(dataOf(response), 1))
      expect(data).toEqual([`data: {"data":{"messageAdded":{"text":"Hello"}}}`])
    }).pipe(Effect.provide(Server)))

  it.effect("can stay for an hour", () =>
    Effect.gen(function*() {
      const response = yield* send("subscription { messageAdded(room: 1) { text } }", "text/event-stream")
      const received = yield* Queue.unbounded<string>()
      const reader = yield* Effect.forkChild(Stream.runForEach(dataOf(response), (line) => Queue.offer(received, line)))

      yield* TestClock.adjust("59 minutes")
      yield* send(`mutation { sendMessage(room: 1, text: "Still here") { text } }`, "application/json")
      expect(yield* Queue.take(received)).toBe(`data: {"data":{"messageAdded":{"text":"Still here"}}}`)

      yield* TestClock.adjust("1 minute")
      // The response ends, and there was no `complete`, so the client knows that it can subscribe again.
      yield* Fiber.join(reader)
      expect(yield* Queue.size(received)).toBe(0)
    }).pipe(Effect.provide(Server)))
})
