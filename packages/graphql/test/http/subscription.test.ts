import { describe, expect, it } from "@effect/vitest"
import { type Cause, Clock, Context, Deferred, type Duration, Effect, Exit, Fiber, Layer, Logger, Queue, Ref, Schema, type Scope, Stream } from "effect"
import { HttpServerRequest, HttpServerRespondable, HttpServerResponse } from "effect/http"
import { TestClock } from "effect/testing"
import * as GqlHttp from "../../src/http.ts"
import * as Gql from "../../src/index.ts"
import { type Client, createClient } from "../../../../test/conformance/reference/client.ts"
import { listen, open, origin, send, withServer, written } from "./server.ts"

const next = (result: Gql.ExecutionResult) => `event: next\ndata: ${JSON.stringify(result)}`
const complete = "event: complete\ndata: "
const query = "subscription { ticks }"
const secret = "password=hunter2"

class Broken extends Schema.TaggedError<Broken>()("Broken", { reason: Schema.String }) {}

/** A source that gives what the test puts in its queue, and counts how often it was opened and released. */
const makeSource = Effect.gen(function*() {
  const queue = yield* Queue.unbounded<number, Broken | Cause.Done>()
  const released = yield* Deferred.make<void>()
  const counts = { opened: 0, released: 0, ran: 0 }
  const source = Effect.as(
    Effect.acquireRelease(
      Effect.sync(() => {
        counts.opened++
      }),
      () => Effect.andThen(Effect.sync(() => {
        counts.released++
      }), Deferred.succeed(released, undefined))
    ),
    Stream.fromQueue(queue)
  )
  return { counts, queue, released: Deferred.await(released), source }
})
interface Source extends Pick<Effect.Success<typeof makeSource>, "counts"> {
  readonly source: Effect.Effect<Stream.Stream<number, Broken>, Broken, Scope.Scope>
}

const schemaOf = <R = never>({ counts, source }: Source, resolve: (tick: number) => Effect.Effect<number, never, R> = Effect.succeed) =>
  Gql.schema({
    query: { one: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) },
    mutation: { touch: Gql.field({ output: Gql.Int, resolve: () => Effect.sync(() => counts.ran++) }) },
    subscription: {
      ticks: Gql.subscription({ output: Gql.Int, subscribe: () => source, resolve, errors: ({ reason }) => ({ message: reason, code: "BROKEN" }) })
    }
  })

describe("a subscription", () => {
  it.effect("gives an event for each result, and one that says that it is complete", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      yield* Effect.gen(function*() {
        const { block, headers, rest, status } = yield* listen({ query })
        expect(status).toBe(200)
        expect(headers).toMatchObject({ "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", vary: "Accept", "x-accel-buffering": "no" })
        // The headers arrive without an event, and a comment comes with them.
        expect(yield* block).toBe(":")
        yield* Queue.offerAll(source.queue, [1, 2])
        yield* Queue.end(source.queue)
        expect(yield* rest).toEqual([next({ data: { ticks: 1 } }), next({ data: { ticks: 2 } }), complete])
        yield* source.released
        expect(source.counts).toMatchObject({ opened: 1, released: 1 })
      }).pipe(withServer(GqlHttp.route(schemaOf(source), { path: "/graphql" })))
    }))
})

const json = "application/graphql-response+json"
const sse = "text/event-stream"
const documents = { query: "{ one }", mutation: "mutation { touch }", subscription: query, unreadable: "{" }

/** What each kind of request gets: the status, the type and, for events, their names. */
describe("the response to a request", () => {
  const accepts = [["JSON", json], ["events", sse], ["both", `${json}, ${sse}`], ["anything", "*/*"]] as const
  const events = (...names: ReadonlyArray<string>) => [200, sse, ...names]
  const expected: Readonly<Record<string, Readonly<Record<keyof typeof documents, ReadonlyArray<number | string>>>>> = {
    "POST JSON": { query: [200, json], mutation: [200, json], subscription: [406, json], unreadable: [400, json] },
    "POST events": { query: events("next", "complete"), mutation: events("next", "complete"), subscription: events("next", "complete"), unreadable: events("next", "complete") },
    "POST both": { query: [200, json], mutation: [200, json], subscription: events("next", "complete"), unreadable: [400, json] },
    "POST anything": { query: [200, json], mutation: [200, json], subscription: events("next", "complete"), unreadable: [400, json] },
    "GET JSON": { query: [200, json], mutation: [405, json], subscription: [406, json], unreadable: [400, json] },
    "GET events": { query: events("next", "complete"), mutation: [405, json], subscription: events("next", "complete"), unreadable: events("next", "complete") },
    "GET both": { query: [200, json], mutation: [405, json], subscription: events("next", "complete"), unreadable: [400, json] },
    "GET anything": { query: [200, json], mutation: [405, json], subscription: events("next", "complete"), unreadable: [400, json] },
    "HEAD JSON": { query: [200, json], mutation: [405, json], subscription: [405, json], unreadable: [400, json] },
    "HEAD events": { query: events(), mutation: [405, json], subscription: [405, json], unreadable: events() },
    "HEAD both": { query: [200, json], mutation: [405, json], subscription: [405, json], unreadable: [400, json] },
    "HEAD anything": { query: [200, json], mutation: [405, json], subscription: [405, json], unreadable: [400, json] }
  }
  const cells = ["POST", "GET", "HEAD"].flatMap((method) =>
    accepts.flatMap(([name, accept]) =>
      (["query", "mutation", "subscription", "unreadable"] as const).map((kind) => ({ method, name, accept, kind }))))

  it.effect.each(cells)("$method, $kind, accepts $name", ({ accept, kind, method, name }) =>
    Effect.gen(function*() {
      const source = yield* makeSource
      yield* Queue.offer(source.queue, 1)
      yield* Queue.end(source.queue)
      yield* Effect.gen(function*() {
        const document = { query: documents[kind] }
        const { body, headers, status } = yield* method === "POST"
          ? send(document, { headers: { "content-type": "application/json", accept } })
          : send(undefined, { method, headers: { accept }, url: `/graphql?${new URLSearchParams(document)}` })
        const names = typeof body === "string" ? [...body.matchAll(/^event: (.*)$/gm)].map(([, event = ""]) => event) : []
        expect([status, headers["content-type"]?.replace(/;.*/, ""), ...names]).toEqual(expected[`${method} ${name}`]?.[kind])
        expect(source.counts).toMatchObject({ opened: kind === "subscription" && status === 200 ? 1 : 0, ran: kind === "mutation" && status === 200 ? 1 : 0 })
      }).pipe(withServer(GqlHttp.route(schemaOf(source), { path: "/graphql" })))
    }))

  it.effect.each<readonly [string, number]>([["text/*", 200], ["text/event-stream;q=0, */*", 406], ["text/event-stream; charset=utf-8", 200], ["text/html", 406]])(
    "to a subscription depends on what is accepted: %s",
    ([accept, status]) =>
      Effect.gen(function*() {
        const source = yield* makeSource
        yield* Queue.end(source.queue)
        yield* Effect.gen(function*() {
          expect((yield* listen({ query }, { headers: { accept } })).status).toBe(status)
          expect(source.counts.opened).toBe(status === 200 ? 1 : 0)
        }).pipe(withServer(GqlHttp.route(schemaOf(source), { path: "/graphql" })))
      })
  )

  // `fetch` always sends the header.
  it.effect.each<readonly [string, ReadonlyArray<string>]>([["no Accept", []], ["an empty Accept", ["Accept:"]]])("to a subscription has events for %s", ([, accept]) =>
    Effect.gen(function*() {
      const source = yield* makeSource
      yield* Queue.end(source.queue)
      yield* Effect.gen(function*() {
        const { response } = yield* open(written({ query }, ["Connection: close", ...accept]))
        const text = yield* response
        expect(text).toMatch(/^HTTP\/1\.1 200 /)
        expect(text).toContain(complete)
      }).pipe(withServer(GqlHttp.route(schemaOf(source), { path: "/graphql" })))
    }))

  it.effect("that accepts only events is refused when the schema has no subscription", () =>
    Effect.gen(function*() {
      expect(yield* send({ query: "{ one }" }, { headers: { "content-type": "application/json", accept: sse } })).toMatchObject({
        status: 406,
        body: { errors: [{ message: "The response is application/graphql-response+json or application/json" }] }
      })
    }).pipe(withServer(GqlHttp.route(Gql.schema({ query: { one: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) } }), { path: "/graphql" }))))

  it.effect.each<readonly [string, object | string, Readonly<Record<string, string>>, number]>([
    ["a list of requests", [{ query }], {}, 422],
    ["a body that is not JSON", "{", {}, 400],
    ["a body of another type", { query }, { "content-type": "text/plain" }, 415],
    ["a page of another origin", { query }, { "sec-fetch-site": "cross-site", origin: "https://evil.example" }, 403]
  ])("is a status, and no event, for %s", ([, body, headers, status]) =>
    Effect.gen(function*() {
      const source = yield* makeSource
      yield* Effect.gen(function*() {
        const reply = yield* send(body, { headers: { "content-type": "application/json", accept: sse, ...headers } })
        expect(reply).toMatchObject({ status, body: { errors: [{}] } })
        expect(source.counts.opened).toBe(0)
      }).pipe(withServer(GqlHttp.route(schemaOf(source), { path: "/graphql" })))
    }))
})

class Viewer extends Context.Service<Viewer, string>()("test/Viewer") {}
class SignedOut extends Schema.TaggedError<SignedOut>()("SignedOut", {}) {
  [HttpServerRespondable.symbol]() {
    return Effect.succeed(HttpServerResponse.empty({ status: 401 }))
  }
}

/** The ends of a subscription, and what the client sees of each. One without `complete` makes it subscribe again. */
describe("the end of a subscription", () => {
  it.effect("because its source cannot be created is an event with the error, and complete", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      const failing = { ...source, source: Effect.andThen(source.source, new Broken({ reason: "No topic" })) }
      yield* Effect.gen(function*() {
        const errors = [{ message: "No topic", locations: [{ line: 1, column: 16 }], extensions: { code: "BROKEN" } }]
        expect(yield* (yield* listen({ query })).rest).toEqual([next({ errors }), complete])
        // A client that also reads JSON gets a status.
        expect(yield* send({ query })).toMatchObject({ status: 422, body: { errors } })
        expect(source.counts).toMatchObject({ opened: 2, released: 2 })
      }).pipe(withServer(GqlHttp.route(schemaOf(failing), { path: "/graphql" })))
    }))

  it.effect("because its source fails is an event with the error, and complete", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      yield* Effect.gen(function*() {
        const { event, rest } = yield* listen({ query })
        yield* Queue.offer(source.queue, 1)
        expect(yield* event).toBe(next({ data: { ticks: 1 } }))
        yield* Queue.fail(source.queue, new Broken({ reason: "Gone" }))
        expect(yield* rest).toEqual([next({ errors: [{ message: "Gone", locations: [{ line: 1, column: 16 }], extensions: { code: "BROKEN" } }] }), complete])
        yield* source.released
        expect(source.counts).toMatchObject({ opened: 1, released: 1 })
      }).pipe(withServer(GqlHttp.route(schemaOf(source), { path: "/graphql" })))
    }))

  it.effect("because its viewer lost access has no complete, and the next request gets the status for that", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      const signedOut = yield* Ref.make(false)
      const viewer = Layer.effect(Viewer, Effect.gen(function*() {
        if (yield* Ref.get(signedOut)) return yield* new SignedOut()
        return (yield* HttpServerRequest.HttpServerRequest).headers["x-user"] ?? ""
      }))
      const schema = schemaOf(source, (tick) => Viewer.use((name) => Effect.succeed(name === "ada" ? tick : -1)))
      yield* Effect.gen(function*() {
        const { event, rest } = yield* listen({ query }, { headers: { "x-user": "ada" } })
        yield* Queue.offer(source.queue, 1)
        expect(yield* event).toBe(next({ data: { ticks: 1 } }))
        yield* Ref.set(signedOut, true)
        yield* Queue.offer(source.queue, 2)
        expect(yield* rest).toEqual([])
        yield* source.released
        expect((yield* listen({ query })).status).toBe(401)
        expect(source.counts).toMatchObject({ opened: 1, released: 1 })
      }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql", services: viewer })))
    }))

  it.effect("because of a defect has no complete, and only the log has the cause", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      const logs: Array<unknown> = []
      const logger = Logger.layer([Logger.make<unknown, void>(({ logLevel, message }) => {
        logs.push([logLevel, message])
      })])
      let built = 0
      const viewer = Layer.effect(Viewer, Effect.suspend(() => ++built > 1 ? Effect.die(new Error(secret)) : Effect.succeed("ada")))
      yield* Effect.gen(function*() {
        const { rest } = yield* listen({ query })
        yield* Queue.offer(source.queue, 1)
        expect(yield* rest).toEqual([])
        yield* source.released
        expect(logs).toEqual([["Error", ["A GraphQL subscription failed", new Error(secret)]]])
      }).pipe(withServer(GqlHttp.route(schemaOf(source, (tick) => Viewer.use(() => Effect.succeed(tick))), { path: "/graphql", services: viewer }).pipe(Layer.provideMerge(logger))))
    }))
})

describe("a client that leaves", () => {
  it.effect("releases the source while it waits for an event", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      yield* Effect.gen(function*() {
        const { disconnect, event } = yield* listen({ query })
        yield* Queue.offer(source.queue, 1)
        yield* event
        yield* disconnect
        yield* source.released
        expect(source.counts).toMatchObject({ opened: 1, released: 1 })
      }).pipe(withServer(GqlHttp.route(schemaOf(source), { path: "/graphql" })))
      expect(source.counts).toMatchObject({ opened: 1, released: 1 })
    }))

  it.effect("interrupts the event that runs, and then releases the source", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      const runs = yield* Deferred.make<void>()
      let releasedBefore: number | undefined
      const schema = schemaOf(source, () => Deferred.succeed(runs, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(() => {
          releasedBefore = source.counts.released
        }))
      ))
      yield* Effect.gen(function*() {
        const { disconnect } = yield* listen({ query })
        yield* Queue.offerAll(source.queue, [1, 2])
        yield* Deferred.await(runs)
        yield* disconnect
        yield* source.released
        expect(releasedBefore).toBe(0)
        expect(source.counts).toMatchObject({ opened: 1, released: 1 })
      }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql" })))
    }))

  it.effect("stops the creation of the source, and releases what that had", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      const creates = yield* Deferred.make<void>()
      const slow = { ...source, source: source.source.pipe(Effect.andThen(Deferred.succeed(creates, undefined)), Effect.andThen(Effect.never)) }
      yield* Effect.gen(function*() {
        const { disconnect } = yield* open(written({ query }, ["Accept: text/event-stream"]))
        yield* Deferred.await(creates)
        yield* disconnect
        yield* source.released
        expect(source.counts).toMatchObject({ opened: 1, released: 1 })
      }).pipe(withServer(GqlHttp.route(schemaOf(slow), { path: "/graphql" })))
    }))

  it.effect.each<readonly [string, { readonly timeout?: Duration.Input }, number]>([
    ["30 seconds", {}, 30_000],
    ["the timeout of the route", { timeout: "5 seconds" }, 5_000]
  ])("is treated as gone when it does not read for %s, and the source gives only what the connection takes", ([, options, patience]) =>
    Effect.gen(function*() {
      const long = "x".repeat(1_000_000)
      const [starts, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const counts = { pulled: 0, released: 0 }
      const times = { pulled: 0, released: 0 }
      const count = (name: "pulled" | "released") => Effect.map(Clock.currentTimeMillis, (now) => {
        counts[name]++
        times[name] = now
      })
      const events = Stream.range(1, 200).pipe(
        Stream.rechunk(1),
        Stream.tap(() => Effect.andThen(count("pulled"), Deferred.succeed(starts, undefined))),
        Stream.ensuring(Effect.andThen(count("released"), Deferred.succeed(released, undefined)))
      )
      const schema = Gql.schema({
        query: { one: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) },
        subscription: { ticks: Gql.subscription({ output: Gql.String, subscribe: () => Effect.succeed(events), resolve: () => Effect.succeed(long) }) }
      })
      yield* Effect.gen(function*() {
        const { stopReading } = yield* open(written({ query }, ["Accept: text/event-stream"]))
        yield* stopReading
        yield* Deferred.await(starts)
        // Time only passes here, and the connection does not close.
        yield* Effect.raceFirst(Deferred.await(released), passing("1 second"))
        // What is not in the buffers of the connection was never asked for.
        expect(counts.pulled).toBeLessThan(50)
        expect(counts.released).toBe(1)
        const waited = times.released - times.pulled
        expect(waited).toBeGreaterThanOrEqual(patience)
        expect(waited).toBeLessThan(patience + 10_000)
      }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql", ...options })))
    }))
})

describe("a subscription that stays open", () => {
  it.effect.each<readonly [Duration.Input, { readonly keepAlive?: Duration.Input }]>([["15 seconds", {}], ["10 seconds", { keepAlive: "10 seconds" }]])("gets a comment every %s, also when the client is slow to ask for an event", ([time, options]) =>
    Effect.gen(function*() {
      const source = yield* makeSource
      yield* Effect.gen(function*() {
        const { block } = yield* listen({ query })
        expect(yield* block).toBe(":")
        for (let index = 0; index < 5; index++) {
          yield* TestClock.adjust(time)
          expect(yield* block).toBe(":")
        }
        // More than the 30 seconds of `timeout` have passed, which is not for a source without events.
        yield* Queue.offer(source.queue, 1)
        expect(yield* block).toBe(next({ data: { ticks: 1 } }))
      }).pipe(withServer(GqlHttp.route(schemaOf(source), { path: "/graphql", ...options })))
    }))

  it.effect("goes on after an event that takes longer than the timeout, whose result says so", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      const runs = yield* Deferred.make<void>()
      const schema = schemaOf(source, (tick) => tick === 1 ? Effect.andThen(Deferred.succeed(runs, undefined), Effect.never) : Effect.succeed(tick))
      yield* Effect.gen(function*() {
        const { event } = yield* listen({ query })
        yield* Queue.offerAll(source.queue, [1, 2])
        yield* Deferred.await(runs)
        yield* TestClock.adjust("5 seconds")
        expect(yield* event).toBe(next({ errors: [{ message: "The operation was stopped, because it took longer than 5s" }], data: null }))
        expect(yield* event).toBe(next({ data: { ticks: 2 } }))
      }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql", timeout: "5 seconds" })))
    }))

  it.effect("does not start when its source takes longer than the timeout to be created", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      const creates = yield* Deferred.make<void>()
      const slow = { ...source, source: source.source.pipe(Effect.andThen(Deferred.succeed(creates, undefined)), Effect.andThen(Effect.never)) }
      yield* Effect.gen(function*() {
        const answer = yield* Effect.forkChild(send({ query }))
        yield* Deferred.await(creates)
        yield* TestClock.adjust("5 seconds")
        expect(yield* Fiber.join(answer)).toMatchObject({ status: 422, body: { errors: [{ message: "The subscription did not start, because that took longer than 5s" }] } })
        expect(source.counts).toMatchObject({ opened: 1, released: 1 })
      }).pipe(withServer(GqlHttp.route(schemaOf(slow), { path: "/graphql", timeout: "5 seconds" })))
    }))

  it.effect("ends without complete after its longest duration, and releases the source", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      yield* Effect.gen(function*() {
        const { event, rest } = yield* listen({ query })
        yield* Queue.offer(source.queue, 1)
        yield* event
        yield* TestClock.adjust("1 hour")
        expect(yield* rest).toEqual([])
        yield* source.released
        expect(source.counts).toMatchObject({ opened: 1, released: 1 })
      }).pipe(withServer(GqlHttp.route(schemaOf(source), { path: "/graphql", maxSubscriptionDuration: "1 hour" })))
    }))
})

/** What the client gives for a document until it ends. */
const all = (client: Client, document: string) => Effect.tryPromise(async () => {
  const results: Array<unknown> = []
  for await (const result of client.iterate({ query: document })) results.push(result)
  return results
})

/** Lets time pass, a bit at each turn of Node, so connections go on in between. */
const passing = (step: Duration.Input) => Effect.forever(Effect.andThen(Effect.promise(() => new Promise((resolve) => {
  setImmediate(resolve)
})), TestClock.adjust(step)))

describe("the client of graphql-sse", () => {
  const connect = Effect.fnUntraced(function*(options: Partial<Parameters<typeof createClient>[0]> = {}) {
    const url = `${yield* origin}/graphql`
    return yield* Effect.acquireRelease(Effect.sync(() => createClient({ url, retryAttempts: 0, ...options })), (client) => Effect.sync(() => client.dispose()))
  })

  it.effect("reads the results of every kind of operation, and the errors of one that does not run", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      yield* Queue.offerAll(source.queue, [1, 2])
      yield* Queue.end(source.queue)
      yield* Effect.gen(function*() {
        const client = yield* connect()
        expect(yield* all(client, query)).toEqual([{ data: { ticks: 1 } }, { data: { ticks: 2 } }])
        expect(yield* all(client, "{ one }")).toEqual([{ data: { one: 1 } }])
        expect(yield* all(client, "subscription { ticks b: ticks }")).toMatchObject([{ errors: [{ message: "A subscription can only select one field" }] }])
      }).pipe(withServer(GqlHttp.route(schemaOf(source), { path: "/graphql" })))
    }))

  it.effect("subscribes again when the longest duration is over", () =>
    Effect.gen(function*() {
      const source = yield* makeSource
      const [starts, retried] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const signaling = { ...source, source: Effect.tap(source.source, Deferred.succeed(starts, undefined)) }
      yield* Effect.gen(function*() {
        const client = yield* connect({ retryAttempts: 1, retry: async () => {
          Deferred.doneUnsafe(retried, Effect.void)
        } })
        const reading = yield* Effect.forkChild(all(client, query))
        // Before this, time that passes would end the request itself, which has a timeout.
        yield* Deferred.await(starts)
        yield* Effect.raceFirst(Deferred.await(retried), passing("1 minute"))
        yield* Queue.offer(source.queue, 1)
        yield* Queue.end(source.queue)
        expect(yield* Fiber.join(reading)).toEqual([{ data: { ticks: 1 } }])
        expect(source.counts).toMatchObject({ opened: 2 })
      }).pipe(withServer(GqlHttp.route(schemaOf(signaling), { path: "/graphql", maxSubscriptionDuration: "1 hour" })))
    }))
})

describe("the options of a subscription", () => {
  it.effect.each(["timeout", "keepAlive", "maxSubscriptionDuration"] as const)("cannot have a %s of zero", (name) =>
    Effect.gen(function*() {
      const source = yield* makeSource
      const exit = yield* Effect.exit(Effect.void.pipe(withServer(GqlHttp.route(schemaOf(source), { path: "/graphql", [name]: 0 }))))
      expect(exit).toEqual(Exit.fail(new Gql.InvalidSchemaError({ diagnostics: [{ path: `options.${name}`, message: "is not longer than zero" }] })))
    }))
})
