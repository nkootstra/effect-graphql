import { describe, expect, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Latch, Queue, Ref } from "effect"
import { Activity, json, open, send, subscribe, withServer } from "./server.ts"

const users = "{ users { name } }"
const everyone = { users: [{ name: "Ada" }, { name: "Grace" }] }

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

const rename = (id: string, name: string) => send({ query: `mutation { renameUser(id: ${id}, name: "${name}") { name } }` }, { ...json, "x-user-id": id })

describe("a client that subscribes", () => {
  it.effect("gets each user with a new name, as the viewer of its own request, until it disconnects", () =>
    Effect.gen(function*() {
      const { released, requestLayers } = yield* Activity
      const query = "subscription { userRenamed { name email } }"
      const asAda = yield* subscribe({ query }, { "x-user-id": "1" })
      const onlyAda = yield* subscribe({ query: "subscription { userRenamed(id: 1) { name } }" })
      yield* rename("2", "G")
      yield* rename("1", "A")

      const denied = [{ message: "Users can only see their own email address", path: ["userRenamed", "email"], locations: [{ line: 1, column: 35 }] }]
      expect(yield* asAda.result).toEqual({ errors: denied, data: { userRenamed: { name: "G", email: null } } })
      expect(yield* asAda.result).toEqual({ data: { userRenamed: { name: "A", email: "ada@example.com" } } })
      expect(yield* onlyAda.result).toEqual({ data: { userRenamed: { name: "A" } } })

      // Everything that a subscription, an event or a mutation had is released.
      yield* asAda.disconnect
      yield* onlyAda.disconnect
      yield* Queue.takeN(released, yield* Ref.get(requestLayers))
    }).pipe(withServer()))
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
