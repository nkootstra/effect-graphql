import { describe, expect, it } from "@effect/vitest"
import { ByteSize, Cause, Deferred, Effect, Exit, Fiber, Latch, Queue, Ref } from "effect"
import { Activity, json, open, send, withServer } from "./server.ts"

const users = "{ users { name } }"
const everyone = { users: [{ name: "Ada" }, { name: "Grace" }] }
const reads = Effect.flatMap(Activity, (activity) => Ref.get(activity.reads))

describe("a request that runs", () => {
  it.effect("gets its data with status 200", () =>
    Effect.gen(function*() {
      const { body, headers, status } = yield* send({ query: "query ($id: ID!) { user(id: $id) { id name } }", variables: { id: "2" } }, json)

      expect(status).toBe(200)
      expect(headers["content-type"]).toBe("application/graphql-response+json; charset=utf-8")
      expect(headers["vary"]).toBe("Accept")
      expect(body).toEqual({ data: { user: { id: "2", name: "Grace" } } })
    }).pipe(withServer()))

  it.effect("gets partial data with status 294 when a field fails", () =>
    Effect.gen(function*() {
      const { body, headers, status, statusText } = yield* send({ query: "{ people: users { name email } }" }, { ...json, "x-user-id": "1" })

      expect([status, statusText]).toEqual([294, "Partial Success"])
      expect(headers["content-type"]).toBe("application/graphql-response+json; charset=utf-8")
      expect(body).toEqual({
        data: { people: [{ name: "Ada", email: "ada@example.com" }, { name: "Grace", email: null }] },
        errors: [{ message: "Users can only see their own email address", path: ["people", 1, "email"], locations: [{ line: 1, column: 24 }] }]
      })
    }).pipe(withServer()))

  it.effect("gets null as data, still with status 294, when the failure leaves nothing else", () =>
    Effect.gen(function*() {
      expect(yield* send({ query: users }, json)).toMatchObject({
        status: 294,
        body: { data: null, errors: [{ message: "Internal error", path: ["users"] }] }
      })
    }).pipe(withServer({ onRead: Effect.die(new Error("The database is gone")) })))

  it.effect("runs the operation that it names", () =>
    Effect.gen(function*() {
      const query = `query A { viewer { id } } query B ${users}`

      expect(yield* send({ query, operationName: "B" }, json)).toMatchObject({ status: 200, body: { data: everyone } })
    }).pipe(withServer()))

  it.effect("may have null for optional parameters, extensions and unknown parameters", () =>
    Effect.gen(function*() {
      const absent = { operationName: null, variables: null, extensions: null }

      expect(yield* send({ query: users, ...absent, later: [1] }, json)).toMatchObject({ status: 200, body: { data: everyone } })
      expect(yield* send({ query: users, extensions: { trace: true } }, json)).toMatchObject({ status: 200, body: { data: everyone } })
    }).pipe(withServer()))

  it.effect.each([
    "application/json; charset=utf-8",
    `Application/JSON;charset="UTF-8"`
  ])("may have the Content-Type %s", (contentType) =>
    Effect.gen(function*() {
      expect(yield* send({ query: users }, { "content-type": contentType })).toMatchObject({ status: 200, body: { data: everyone } })
    }).pipe(withServer()))
})

describe("a request that is refused", () => {
  it.effect.each<readonly [string, string | object, number, string]>([
    ["malformed JSON", `{"query":"${users}"`, 400, "The body is not JSON in UTF-8"],
    ["an empty body", "", 400, "The body is not JSON in UTF-8"],
    ["a batch", [{ query: users }], 422, "The body is not a GraphQL request: Expected object"],
    ["no query", { qeury: users }, 422, `Missing key\n  at ["query"]`],
    ["a query that is not text", { query: [users] }, 422, `Expected string\n  at ["query"]`],
    ["a list of variables", { query: users, variables: [] }, 422, `at ["variables"]`],
    ["extensions that are not a map", { query: users, extensions: "trace" }, 422, `at ["extensions"]`],
    ["an operation name that is not text", { query: users, operationName: 1 }, 422, `at ["operationName"]`],
    ["a syntax error", { query: "{ users { name }" }, 400, "Expected"],
    ["a field that does not exist", { query: "{ users { name } nope }" }, 422, `"nope"`],
    ["no operation of that name", { query: `query A ${users}`, operationName: "B" }, 422, `"B"`],
    ["more than one operation and no name", { query: `query A ${users} query B ${users}` }, 422, "more than one operation"],
    ["a variable of another type", { query: "query ($id: ID!) { users { name } user(id: $id) { name } }", variables: { id: true } }, 422, "id"]
  ])("runs nothing, given %s", ([, body, status, message]) =>
    Effect.gen(function*() {
      const reply = yield* send(body, json)

      expect(reply.status).toBe(status)
      expect(reply.headers["content-type"]).toBe("application/graphql-response+json; charset=utf-8")
      expect(Object.keys(reply.body as object)).toEqual(["errors"])
      expect(reply.body).toMatchObject({ errors: [{ message: expect.stringContaining(message) as string }] })
      expect(yield* reads).toBe(0)
      // The counter works: the same server counts a request that does run.
      yield* send({ query: users }, json)
      expect(yield* reads).toBe(1)
    }).pipe(withServer()))

  it.effect("runs nothing, given bytes that are not UTF-8", () =>
    Effect.gen(function*() {
      const body = `{"query":"${users} #\xff"}`
      const { response } = yield* open(
        Buffer.from(`POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`, "latin1")
      )

      expect(yield* response).toMatch(/^HTTP\/1\.1 400 [^]*not JSON in UTF-8/)
      expect(yield* reads).toBe(0)
    }).pipe(withServer()))

  it.effect.each<Readonly<Record<string, string>>>([
    {},
    { "content-type": "text/plain" },
    { "content-type": "application/json; charset=iso-8859-1" },
    { "content-type": "application/jsonp" },
    { "content-type": `application/json; note="x;charset=utf-8"; charset=iso-8859-1` },
    { "content-type": `application/json; charset="utf-8` },
    { "content-type": "application/json; charset=utf-8; charset=iso-8859-1" }
  ])("runs nothing, given the media type %o", (headers) =>
    Effect.gen(function*() {
      expect(yield* send({ query: users }, headers)).toMatchObject({
        status: 415,
        body: { errors: [{ message: "The body has to be application/json in UTF-8" }] }
      })
      expect(yield* reads).toBe(0)
    }).pipe(withServer()))

  it.effect.each(["GET", "PUT"])("runs nothing, given the method %s", (method) =>
    Effect.gen(function*() {
      const { body, headers, status } = yield* send({ query: users }, json, method)

      expect([status, headers["allow"]]).toEqual([405, "POST"])
      expect(body).toEqual({ errors: [{ message: "Use POST" }] })
      expect(yield* reads).toBe(0)
    }).pipe(withServer()))
})

describe("a body with a limit", () => {
  const maxBodySize = ByteSize.bytes(100)
  const head = "POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"
  /** Not JSON, so a server that parses it before it checks the size answers 400. */
  const tooLarge = "x".repeat(101)

  it.effect("may be as large as the limit, and not a byte larger", () =>
    Effect.gen(function*() {
      const largest = JSON.stringify({ query: users }).padEnd(100)

      expect(yield* send(largest, json)).toMatchObject({ status: 200, body: { data: everyone } })
      expect(yield* send(`${largest} `, json)).toMatchObject({
        status: 413,
        body: { errors: [{ message: "The body is larger than 100 B" }] }
      })
      expect(yield* reads).toBe(1)
    }).pipe(withServer({ maxBodySize })))

  it.effect.each([
    ["has no Content-Length", `Transfer-Encoding: chunked\r\n\r\n65\r\n${tooLarge}\r\n`],
    ["has only chunks that fit", `Transfer-Encoding: chunked\r\n\r\n${`3c\r\n${"x".repeat(60)}\r\n`.repeat(2)}`],
    ["is smaller than its Content-Length", `Content-Length: 1000\r\n\r\n${tooLarge}`]
  ])("is refused while it arrives when it %s", ([, rest]) =>
    Effect.gen(function*() {
      // The client never finishes the body, so the answer cannot have waited for it.
      const { response } = yield* open(head + rest)

      expect(yield* response).toMatch(/^HTTP\/1\.1 413 [^]*The body is larger than 100 B/)
      expect(yield* reads).toBe(0)
    }).pipe(withServer({ maxBodySize })))

  it.effect("runs nothing when it is larger than its Content-Length", () =>
    Effect.gen(function*() {
      // The route gets 10 bytes, which are not JSON. The server of Node refuses the others, which are not a request.
      const { response } = yield* open(`${head}Content-Length: 10\r\n\r\n${JSON.stringify({ query: users })}`)

      expect(yield* response).toMatch(/^HTTP\/1\.1 400 /)
      expect(yield* reads).toBe(0)
    }).pipe(withServer({ maxBodySize })))

  it.effect("has a limit of 256 KiB by default", () =>
    Effect.gen(function*() {
      const largest = JSON.stringify({ query: users }).padEnd(256 * 1024)

      expect(yield* send(largest, json)).toMatchObject({ status: 200 })
      expect(yield* send(`${largest} `, json)).toMatchObject({ status: 413 })
    }).pipe(withServer()))
})

describe("the users of a request", () => {
  const ids = Effect.flatMap(Activity, (activity) => Ref.get(activity.ids))

  it.effect("are read together, and again for the next request", () =>
    Effect.gen(function*() {
      const query = "{ users { buddy { name } } }"
      const buddies = { data: { users: [{ buddy: { name: "Grace" } }, { buddy: { name: "Ada" } }] } }

      expect(yield* send({ query }, json)).toMatchObject({ status: 200, body: buddies })
      expect(yield* ids).toEqual([["2", "1"]])
      expect(yield* send({ query }, json)).toMatchObject({ status: 200, body: buddies })
      expect(yield* ids).toEqual([["2", "1"], ["2", "1"]])
    }).pipe(withServer()))

  it.effect("have their new name after a mutation, also for a field that read the old one before", () =>
    Effect.gen(function*() {
      const rename = `mutation { a: renameUser(id: 2, name: "G") { name } b: renameUser(id: 1, name: "Ada L") { name buddy { buddy { name } } } c: renameUser(id: 1, name: "Ada K") { name } }`

      const { body, status } = yield* send({ query: rename }, { ...json, "x-user-id": "1" })
      expect(status).toBe(294)
      expect(body).toEqual({
        data: { a: null, b: { name: "Ada L", buddy: { buddy: { name: "Ada L" } } }, c: { name: "Ada K" } },
        errors: [{ message: "Users can only rename themselves", path: ["a"], locations: [{ line: 1, column: 12 }] }]
      })
      expect(yield* send({ query: users }, json)).toMatchObject({ body: { data: { users: [{ name: "Ada K" }, { name: "Grace" }] } } })
    }).pipe(withServer()))
})

describe("a name", () => {
  it.effect("is written with 100 characters, and not with one more", () =>
    Effect.gen(function*() {
      const query = "mutation ($name: String!) { renameUser(id: 1, name: $name) { name } }"
      const rename = (name: string) => send({ query, variables: { name } }, { ...json, "x-user-id": "1" })
      // Each of these is two code units in JavaScript, and one character for a client.
      const longest = "😀".repeat(100)

      expect(yield* rename(longest)).toMatchObject({ status: 200, body: { data: { renameUser: { name: longest } } } })
      expect(yield* rename(`${longest}n`)).toMatchObject({
        status: 294,
        body: { data: { renameUser: null }, errors: [{ message: "A name has at most 100 characters", path: ["renameUser"] }] }
      })
      expect(yield* send({ query: "{ user(id: 1) { name } }" }, json)).toMatchObject({ body: { data: { user: { name: longest } } } })
    }).pipe(withServer()))
})

describe("the services of a request", () => {
  it.effect("are built and released for each request, and those of the application once", () =>
    Effect.gen(function*() {
      const activity = yield* Activity
      for (const count of [1, 2]) {
        yield* send({ query: users }, json)
        yield* Queue.take(activity.released)
        expect(yield* Ref.get(activity.requestLayers)).toBe(count)
      }
      expect(yield* Ref.get(activity.applicationLayers)).toBe(1)
    }).pipe(withServer()))

  it.effect("are not visible to other requests at the same time", () =>
    Effect.gen(function*() {
      const arrived = yield* Queue.unbounded<void>()
      const latch = yield* Latch.make()
      yield* Effect.gen(function*() {
        const requests = yield* Effect.forEach(["1", "2"], (id) =>
          Effect.forkChild(send({ query: "{ viewer { id email } }" }, { ...json, "x-user-id": id })))
        // Both requests are inside a resolver now. Each reads its viewer again after this, for `email`.
        yield* Queue.takeN(arrived, 2)
        yield* latch.open

        const replies = yield* Effect.forEach(requests, Fiber.join)
        expect(replies.map(({ body }) => body)).toEqual([
          { data: { viewer: { id: "1", email: "ada@example.com" } } },
          { data: { viewer: { id: "2", email: "grace@example.com" } } }
        ])
      }).pipe(withServer({ onRead: Effect.andThen(Queue.offer(arrived, undefined), latch.await) }))
    }))
})

describe("a client that disconnects", () => {
  it.effect("interrupts its resolvers and releases its services, and the server answers the next request", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const cleaned = yield* Deferred.make<string>()
      const wait = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onExit((exit) => Deferred.succeed(cleaned, Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "ended"))
      )
      let waits = true
      const onRead = Effect.suspend(() => {
        const first = waits
        waits = false
        return first ? wait : Effect.void
      })
      yield* Effect.gen(function*() {
        const { released } = yield* Activity
        const body = JSON.stringify({ query: users })
        const { disconnect } = yield* open(`POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
        yield* Deferred.await(started)
        expect(yield* Queue.size(released)).toBe(0)
        yield* disconnect

        expect(yield* Deferred.await(cleaned)).toBe("interrupted")
        expect(yield* Queue.take(released)).toBe("released")
        expect(yield* send({ query: users }, json)).toMatchObject({ status: 200, body: { data: everyone } })
      }).pipe(withServer({ onRead }))
    }))
})
