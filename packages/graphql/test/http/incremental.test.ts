import { describe, expect, it } from "@effect/vitest"
import { Clock, Context, Deferred, type Duration, Effect, Layer, Metric, Schema, Stream } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerRespondable, HttpServerResponse } from "effect/http"
import { TestClock } from "effect/testing"
import * as GqlHttp from "../../src/http.ts"
import * as Gql from "../../src/index.ts"
import { json, open, origin, send, type Sent, withServer, written } from "./server.ts"

/** What Apollo Client 4.3.12 sends with the handler for this format. */
const accept = "multipart/mixed;incrementalSpec=v0.2,application/graphql-response+json,application/json;q=0.9"
const headers = { ...json, accept }
const multipart = `multipart/mixed; boundary="-"; incrementalSpec=v0.2`
const wholeJson = "application/graphql-response+json; charset=utf-8"

/** A user with a field that waits until the test opens it, and one that fails. `events` has what happened, in order. */
const makeApi = () => {
  const events: Array<string> = []
  const gate = Deferred.makeUnsafe<void>()
  const starts = Deferred.makeUnsafe<void>()
  const note = (event: string) => Effect.sync(() => {
    events.push(event)
  })
  const User = Gql.object("User", Schema.Struct({ id: Schema.String }), {
    id: Gql.property("id", Gql.nonNull(Gql.ID)),
    name: Gql.field({ output: Gql.String, resolve: () => Effect.as(note("name"), "Ada") }),
    waits: Gql.field({
      output: Gql.String,
      resolve: () => note("waits").pipe(
        Effect.andThen(Deferred.succeed(starts, undefined)),
        Effect.andThen(Deferred.await(gate)),
        Effect.as("opened"),
        Effect.onInterrupt(() => note("waits is interrupted"))
      )
    }),
    fails: Gql.field({ output: Gql.String, errors: () => ({ message: "It failed" }), resolve: () => Effect.fail("broken") })
  })
  const user = Gql.field({ output: User, resolve: () => Effect.succeed({ id: "1" }) })
  const users = Gql.field({ output: Gql.list(User), resolve: () => Effect.succeed([{ id: "1" }, { id: "2" }]) })
  const roots = { query: { user, users }, mutation: { touch: Gql.field({ output: User, resolve: () => Effect.as(note("touch"), { id: "1" }) }) } }
  return { events, note, roots, schema: Gql.schema({ ...roots, directives: [Gql.defer, Gql.stream] }), starts: Deferred.await(starts), open: Deferred.succeed(gate, undefined) }
}

/** Reads a body in parts, as far as each boundary. The client disconnects with the scope. */
const readParts = Effect.fn(function*(body: object, sent: Readonly<Record<string, string>> = headers) {
  const base = yield* origin
  const connection = yield* Effect.acquireRelease(Effect.sync(() => new AbortController()), (controller) => Effect.sync(() => controller.abort()))
  const response = yield* Effect.promise(() => fetch(`${base}/graphql`, { method: "POST", signal: connection.signal, headers: sent, body: JSON.stringify(body) }))
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader()
  let received = ""
  /** The text up to the next boundary, or what is left when there is none. */
  const next = Effect.promise(async () => {
    for (;;) {
      const end = received.indexOf("\r\n---")
      if (end !== -1) {
        const text = received.slice(0, end)
        received = received.slice(end + 5)
        return text
      }
      const chunk = await reader?.read()
      if (chunk?.value === undefined) return received
      received += chunk.value
    }
  })
  /** The result in the next part. */
  const part = Effect.map(next, (text): unknown => JSON.parse(text.slice(text.indexOf("\r\n\r\n"))))
  return { headers: response.headers, next, part, disconnect: Effect.sync(() => connection.abort()) }
})

const deferred = "{ user { id ... @defer { name } } }"

describe("a response in parts", () => {
  it.effect("has each result as a part of one body, which a browser of an allowed origin may read", () => {
    const route = GqlHttp.route(makeApi().schema, { path: "/graphql", allowedOrigins: ["https://app.example.com"] })
    return Effect.gen(function*() {
      const reply = yield* send({ query: deferred }, { headers: { ...headers, origin: "https://app.example.com" } })
      expect(reply).toMatchObject({
        status: 200,
        headers: { "content-type": multipart, "cache-control": "no-store", "x-accel-buffering": "no", "access-control-allow-origin": "https://app.example.com" }
      })
      expect(reply.headers["vary"]).toContain("Accept")
      expect(reply.body).toBe([
        "",
        "---",
        "content-type: application/json; charset=utf-8",
        "",
        `{"data":{"user":{"id":"1"}},"pending":[{"id":"0","path":["user"]}],"hasNext":true}`,
        "---",
        "content-type: application/json; charset=utf-8",
        "",
        `{"incremental":[{"id":"0","data":{"name":"Ada"}}],"completed":[{"id":"0"}],"hasNext":false}`,
        "-----",
        ""
      ].join("\r\n"))
    }).pipe(withServer(route))
  })

  it.effect("sends the boundary after a part with that part, and not with the next one", () => {
    const api = makeApi()
    return Effect.gen(function*() {
      const { next, part } = yield* readParts({ query: "{ users @stream(initialCount: 1) { id } user { ... @defer { waits } } }" })
      expect(yield* next).toBe("")
      // The last part still waits, so these end without it.
      expect(yield* part).toMatchObject({ data: { users: [{ id: "1" }], user: {} }, hasNext: true })
      expect(yield* part).toMatchObject({ incremental: [{ items: [{ id: "2" }] }], hasNext: true })
      yield* api.open
      expect(yield* part).toMatchObject({ incremental: [{ data: { waits: "opened" } }], hasNext: false })
      expect(yield* next).toBe("--\r\n")
    }).pipe(withServer(GqlHttp.route(api.schema, { path: "/graphql" })))
  })

  it.effect("comes also when only a fragment with a name has the directive", () =>
    Effect.gen(function*() {
      const reply = yield* send({ query: "{ user { ...F } } fragment F on User { id ... @defer { name } }" }, { headers })
      expect(reply.headers["content-type"]).toBe(multipart)
      expect(reply.body).toContain(`"data":{"name":"Ada"}`)
    }).pipe(withServer(GqlHttp.route(makeApi().schema, { path: "/graphql" }))))

  it.effect("has the status 200 also when its first result has errors, and is the same for a mutation and a GET", () => {
    const api = makeApi()
    return Effect.gen(function*() {
      const first = yield* send({ query: "{ user { fails ... @defer { name } } }" }, { headers })
      expect(first).toMatchObject({ status: 200, headers: { "content-type": multipart } })
      expect(first.body).toContain(`"errors":[{"message":"It failed"`)
      expect(yield* send({ query: "mutation { touch { id ... @defer { name } } }" }, { headers })).toMatchObject({ status: 200, headers: { "content-type": multipart } })
      expect(yield* send(undefined, { method: "GET", headers: { accept }, url: `/graphql?${new URLSearchParams({ query: deferred })}` })).toMatchObject({ status: 200, headers: { "content-type": multipart } })
    }).pipe(withServer(GqlHttp.route(api.schema, { path: "/graphql" })))
  })

  it.effect("has only its headers for HEAD, and its parts do not run", () => {
    const api = makeApi()
    // The parts would have time to run while this still works on the response.
    const slow = HttpRouter.middleware(Effect.tap(Effect.repeat(Effect.yieldNow, { times: 200 })))
    return Effect.gen(function*() {
      const reply = yield* send(undefined, { method: "HEAD", headers: { accept }, url: `/graphql?${new URLSearchParams({ query: deferred })}` })
      expect(reply).toMatchObject({ status: 200, headers: { "content-type": multipart }, body: "" })
      expect(api.events).toEqual([])
      const outcomes = (yield* Metric.snapshot).flatMap(({ attributes = {} }) => "outcome" in attributes ? [attributes["outcome"]] : [])
      expect(outcomes).toEqual(["success"])
    }).pipe(withServer(GqlHttp.route(api.schema, { path: "/graphql" }).pipe(Layer.provide(slow.layer))), Effect.provideService(Metric.MetricRegistry, new Map()))
  })

  it.effect.each(["HEAD", "GET"])("does not wait for the services to be released, with %s", (method) => {
    const gate = Deferred.makeUnsafe<void>()
    const services = Layer.effectDiscard(Effect.acquireRelease(Effect.void, () => Deferred.await(gate)))
    return Effect.gen(function*() {
      for (const query of [deferred, "{ user { id } }"]) {
        expect(yield* send(undefined, { method, headers: { accept }, url: `/graphql?${new URLSearchParams({ query })}` })).toMatchObject({ status: 200 })
      }
      // The server waits for the release when it stops.
      yield* Deferred.succeed(gate, undefined)
    }).pipe(withServer(GqlHttp.route(makeApi().schema, { path: "/graphql", services })))
  })
})

describe("who gets a response in parts", () => {
  it.effect.each<readonly [string, string, string | number]>([
    ["the version", "multipart/mixed;incrementalSpec=v0.2, application/json", multipart],
    ["the version in other letters and in quotes, which is allowed for a parameter", `Multipart/Mixed; INCREMENTALSPEC="v0.2", */*`, multipart],
    ["the version with a charset, which each part has", "multipart/mixed;incrementalSpec=v0.2;charset=utf-8, application/json", multipart],
    ["the version as much as JSON", "multipart/mixed;incrementalSpec=v0.2;q=0.5, application/json;q=0.5", multipart],
    ["the version less than JSON", "multipart/mixed;incrementalSpec=v0.2;q=0.5, application/graphql-response+json", wholeJson],
    ["the version with the quality 0", "multipart/mixed;incrementalSpec=v0.2;q=0, */*", wholeJson],
    ["no version, as urql", "application/graphql-response+json, application/graphql+json, application/json, text/event-stream, multipart/mixed", wholeJson],
    ["another version", "multipart/mixed;incrementalSpec=v0.3, application/graphql-response+json", wholeJson],
    ["the format of 2022", "multipart/mixed;deferSpec=20220824,application/graphql-response+json,application/json;q=0.9", wholeJson],
    ["the version of another type", "multipart/form-data;incrementalSpec=v0.2, */*;incrementalSpec=v0.2, application/graphql-response+json", wholeJson],
    ["everything", "*/*", wholeJson],
    ["the version and no JSON", "multipart/mixed;incrementalSpec=v0.2", 406]
  ])("depends on a client that accepts %s", ([, accepted, expected]) => {
    const { schema } = makeApi()
    return Effect.gen(function*() {
      const { headers: { "content-type": type }, status } = yield* send({ query: deferred }, { headers: { ...json, accept: accepted } })
      expect(status === 200 ? type : status).toBe(expected)
    }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql" })))
  })

  it.effect("depends on the directives of the schema, and a document with another one is refused", () => {
    const { roots } = makeApi()
    const streamed = "{ users @stream { id } }"
    const typesOf = (directives: NonNullable<Parameters<typeof Gql.schema>[0]["directives"]>) =>
      Effect.forEach([deferred, streamed, "{ user { id } }"], (query) => Effect.map(send({ query }, { headers }), ({ headers: { "content-type": type }, status }) => status === 200 ? type : status)).pipe(
        withServer(GqlHttp.route(Gql.schema({ ...roots, directives }), { path: "/graphql" }))
      )
    return Effect.gen(function*() {
      expect(yield* typesOf([Gql.defer])).toEqual([multipart, 422, wholeJson])
      expect(yield* typesOf([Gql.stream])).toEqual([422, multipart, wholeJson])
      expect(yield* typesOf([])).toEqual([422, 422, wholeJson])
    })
  })

  it.effect.each<readonly [string, string, string, string]>([
    ["the version and events", "multipart/mixed;incrementalSpec=v0.2, text/event-stream", multipart, "text/event-stream; charset=utf-8"],
    ["the version less than events", "multipart/mixed;incrementalSpec=v0.2;q=0.5, text/event-stream", "text/event-stream; charset=utf-8", "text/event-stream; charset=utf-8"],
    ["only events", "text/event-stream", "text/event-stream; charset=utf-8", "text/event-stream; charset=utf-8"]
  ])("does not depend on JSON in a schema with subscriptions, for a client that accepts %s", ([, accepted, inParts, atOnce]) => {
    const { roots } = makeApi()
    const ticks = Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.empty), resolve: () => Effect.succeed(1) })
    return Effect.gen(function*() {
      const replies = yield* Effect.forEach([deferred, "{ user { id } }"], (query) => send({ query }, { headers: { ...json, accept: accepted } }))
      expect(replies.map((reply) => reply.headers["content-type"])).toEqual([inParts, atOnce])
    }).pipe(withServer(GqlHttp.route(Gql.schema({ ...roots, subscription: { ticks }, directives: [Gql.defer] }), { path: "/graphql" })))
  })

  it.effect.each<readonly [string, object | string, number]>([
    ["has no directive", { query: "{ user { id name } }" }, 200],
    ["has one that is not active", { query: "{ user { id ... @defer(if: false) { name } } }" }, 200],
    ["has an error and no part", { query: "{ user { id fails } }" }, 294],
    ["cannot be read", { query: "{" }, 400],
    ["is not valid", { query: "{ user { nothing ... @defer { name } } }" }, 422],
    ["has a variable that does not fit", { query: "query ($if: Boolean!) { user { id ... @defer(if: $if) { name } } }", variables: { if: 1 } }, 422],
    ["is not JSON", "{", 400]
  ])("is none for a request that %s, which gets the same as without the version", ([, body, status]) => {
    const { schema } = makeApi()
    return Effect.gen(function*() {
      const reply = yield* send(body, { headers })
      expect(reply.status).toBe(status)
      const { body: same, headers: sameHeaders, status: sameStatus } = yield* send(body, { headers: { ...json, accept: "application/graphql-response+json" } })
      expect([reply.status, { ...reply.headers, date: "" }, reply.body]).toEqual([sameStatus, { ...sameHeaders, date: "" }, same])
    }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql" })))
  })

  // A response in parts runs in a fiber of its own, and costs more.
  it.effect.each<readonly [what: string, field: string, query: string, sent: Omit<Sent, "headers">]>([
    ["a query", "user", "{ user { id } }", {}],
    ["a mutation", "touch", "mutation { touch { id } }", {}],
    ["a query in a GET", "user", "{ user { id } }", { method: "GET" }]
  ])("does not change how %s without the directives runs", ([, field, query, sent]) =>
    Effect.gen(function*() {
      const started = Effect.map(Metric.snapshot, (metrics) =>
        metrics.reduce((sum, metric) => metric.type === "Counter" && metric.id === "child_fibers_started" ? sum + Number(metric.state.count) : sum, 0))
      const fibersFor = Effect.fnUntraced(function*(document: string, accepted: string) {
        const before = yield* started
        const reply = yield* sent.method === "GET"
          ? send(undefined, { ...sent, headers: { accept: accepted }, url: `/graphql?query=${encodeURIComponent(document)}` })
          : send({ query: document }, { ...sent, headers: { ...json, accept: accepted } })
        expect(reply).toMatchObject({ status: 200, body: { data: { [field]: { id: "1" } } } })
        return (yield* started) - before
      })
      const onlyJson = "application/graphql-response+json"
      // The first request also starts what the server keeps.
      yield* fibersFor(query, onlyJson)
      const ordinary = yield* fibersFor(query, onlyJson)
      expect(yield* fibersFor(query, accept)).toBe(ordinary)
      // This one also comes at once, but takes the other way. It shows that the count sees the difference.
      expect(yield* fibersFor(query.replace("id", "id ... @defer(if: false) { name }"), accept)).toBeGreaterThan(ordinary)
    }).pipe(withServer(GqlHttp.route(makeApi().schema, { path: "/graphql" })), Metric.enableRuntimeMetrics))

  it.effect("decides whether a negative number of first items is an error, because nobody else gets parts", () => {
    const query = "{ users @stream(initialCount: -1) { id } }"
    return Effect.gen(function*() {
      expect(yield* send({ query }, { headers })).toMatchObject({ status: 294, headers: { "content-type": wholeJson }, body: { data: { users: null }, errors: [{ path: ["users"] }] } })
      expect(yield* send({ query })).toMatchObject({ status: 200, body: { data: { users: [{ id: "1" }, { id: "2" }] } } })
    }).pipe(withServer(GqlHttp.route(makeApi().schema, { path: "/graphql" })))
  })

  it.effect("does not change `partialSuccessStatus` and the deadline of a response that comes at once", () => {
    const api = makeApi()
    return Effect.gen(function*() {
      expect(yield* send({ query: "{ user { fails } }" }, { headers })).toMatchObject({ status: 200, headers: { "content-type": wholeJson } })
      const [reply] = yield* Effect.all([send({ query: "{ user { waits ... @defer { name } } }" }, { headers }), Effect.andThen(api.starts, TestClock.adjust("5 seconds"))], { concurrency: 2 })
      expect(reply).toMatchObject({ status: 200, body: { data: null, errors: [{ message: "The operation was stopped, because it took longer than 5s" }] } })
      expect(api.events).toEqual(["waits", "waits is interrupted"])
    }).pipe(withServer(GqlHttp.route(api.schema, { path: "/graphql", partialSuccessStatus: 200, timeout: "5 seconds" })))
  })
})

class Viewer extends Context.Service<Viewer, string>()("test/Viewer") {}
class SignedOut extends Schema.TaggedError<SignedOut>()("SignedOut", {}) {
  [HttpServerRespondable.symbol]() {
    return Effect.succeed(HttpServerResponse.empty({ status: 401 }))
  }
}

const makeServices = ({ note }: Pick<ReturnType<typeof makeApi>, "note">) => {
  const released = Deferred.makeUnsafe<void>()
  const services = Layer.effect(Viewer, Effect.gen(function*() {
    const { headers: { "x-user": name } } = yield* HttpServerRequest.HttpServerRequest
    if (name === undefined) return yield* new SignedOut()
    return yield* Effect.acquireRelease(Effect.as(note("built"), name), () => Effect.andThen(note("released"), Deferred.succeed(released, undefined)))
  }))
  return { released: Deferred.await(released), services }
}

describe("the services of a response in parts", () => {
  it.effect("live until the last part", () => {
    const api = makeApi()
    const { released, services } = makeServices(api)
    return Effect.gen(function*() {
      yield* send({ query: deferred }, { headers: { ...headers, "x-user": "ada" } })
      yield* released
      expect(api.events).toEqual(["built", "name", "released"])
    }).pipe(withServer(GqlHttp.route(api.schema, { path: "/graphql", services })))
  })

  it.effect("take nothing from the client when they cannot be released", () => {
    const services = Layer.effectDiscard(Effect.acquireRelease(Effect.void, () => Effect.die(new Error("It stays open"))))
    return Effect.gen(function*() {
      const { body } = yield* send({ query: deferred }, { headers })
      expect(body).toMatch(/"data":\{"name":"Ada"\}.*"hasNext":false\}\r\n-----\r\n$/)
    }).pipe(withServer(GqlHttp.route(makeApi().schema, { path: "/graphql", services })))
  })

  it.effect("that take too long end a mutation with the same message as for a client that accepts only JSON", () => {
    const starts = Deferred.makeUnsafe<void>()
    const services = Layer.effectDiscard(Effect.andThen(Deferred.succeed(starts, undefined), Effect.never))
    return Effect.gen(function*() {
      const [reply] = yield* Effect.all([send({ query: "mutation { touch { id ... @defer { name } } }" }, { headers }), Effect.andThen(Deferred.await(starts), TestClock.adjust("30 seconds"))], { concurrency: 2 })
      expect(reply).toMatchObject({ status: 294, body: { data: null, errors: [{ message: "The operation was stopped, because it took longer than 30s. What it wrote before that is not undone" }] } })
    }).pipe(withServer(GqlHttp.route(makeApi().schema, { path: "/graphql", services })))
  })

  it.effect("can refuse the request with a response of their own", () => {
    const api = makeApi()
    return Effect.gen(function*() {
      expect(yield* send({ query: deferred }, { headers })).toMatchObject({ status: 401, body: "" })
      expect(api.events).toEqual([])
    }).pipe(withServer(GqlHttp.route(api.schema, { path: "/graphql", services: makeServices(api).services })))
  })

  it.effect("are released after the parts that are interrupted when the client leaves", () => {
    const api = makeApi()
    const { released, services } = makeServices(api)
    return Effect.gen(function*() {
      const { disconnect, next, part } = yield* readParts({ query: "{ user { id ... @defer { waits } } }" }, { ...headers, "x-user": "ada" })
      yield* next
      yield* part
      yield* api.starts
      yield* disconnect
      yield* released
      expect(api.events).toEqual(["built", "waits", "waits is interrupted", "released"])
      const outcomes = (yield* Metric.snapshot).flatMap(({ attributes = {} }) => "outcome" in attributes ? [attributes["outcome"]] : [])
      expect(outcomes).toEqual(["interrupted"])
    }).pipe(withServer(GqlHttp.route(api.schema, { path: "/graphql", services })), Effect.provideService(Metric.MetricRegistry, new Map()))
  })
})

/** Lets time pass, a bit at each turn of Node, so connections go on in between. */
const passing = (step: Duration.Input) => Effect.forever(Effect.andThen(Effect.promise(() => new Promise((resolve) => {
  setImmediate(resolve)
})), TestClock.adjust(step)))

describe("a deadline", () => {
  it.effect("completes the parts that did not arrive with an error, and ends the body", () => {
    const api = makeApi()
    return Effect.gen(function*() {
      const { next, part } = yield* readParts({ query: "{ user { id ... @defer { waits } } }" })
      yield* next
      yield* part
      yield* api.starts
      yield* TestClock.adjust("30 seconds")
      expect(yield* part).toEqual({ completed: [{ id: "0", errors: [{ message: "The operation was stopped, because it took longer than 30s" }] }], hasNext: false })
      expect(yield* next).toBe("--\r\n")
    }).pipe(withServer(GqlHttp.route(api.schema, { path: "/graphql" })))
  })

  it.effect.each<readonly [string, { readonly timeout?: Duration.Input }, number]>([
    ["30 seconds", {}, 30_000],
    ["the timeout of the route", { timeout: "5 seconds" }, 5_000]
  ])("of %s holds for a client that does not read, and only what the connection takes has run", ([, options, limit]) =>
    Effect.gen(function*() {
      const long = "x".repeat(1_000_000)
      const [starts, released] = [yield* Deferred.make<void>(), yield* Deferred.make<number>()]
      let ran = 0
      const Item = Gql.object("Item", Schema.Struct({}), { text: Gql.field({ output: Gql.String, resolve: () => Effect.as(Effect.andThen(Effect.sync(() => ran++), Deferred.succeed(starts, undefined)), long) }) })
      const schema = Gql.schema({ query: { items: Gql.field({ output: Gql.list(Item), resolve: () => Effect.succeed(Array.from({ length: 400 }, () => ({}))) }) }, directives: [Gql.stream] })
      const services = Layer.effectDiscard(Effect.acquireRelease(Effect.void, () => Effect.flatMap(Clock.currentTimeMillis, (now) => Deferred.succeed(released, now))))
      yield* Effect.gen(function*() {
        const begun = yield* Clock.currentTimeMillis
        const { stopReading } = yield* open(written({ query: "{ items @stream { text } }" }, [`Accept: ${accept}`]))
        yield* stopReading
        yield* Deferred.await(starts)
        // The connection does not close, so only the time releases the services.
        const end = yield* Effect.raceFirst(Deferred.await(released), passing("100 millis"))
        expect(end - begun).toBe(limit)
        expect(ran).toBeLessThan(100)
      }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql", concurrency: 2, services, ...options })))
    }))
})
