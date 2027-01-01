import { describe, expect, it } from "@effect/vitest"
import { Cache, Cause, Context, Deferred, Effect, Exit, Fiber, Latch, Layer, Request, RequestResolver, Schema } from "effect"
import { HttpRouter } from "effect/http"
import { TestClock } from "effect/testing"
import * as GqlHttp from "../../src/http.ts"
import * as Gql from "../../src/index.ts"
import { json, open, send, withServer, written } from "./server.ts"

const greeted = { data: { greeting: "hello" } }

/** A schema whose fields say that they ran. */
const counting = () => {
  const calls: Array<string> = []
  const field = (name: string, value: string) => Gql.field({
    output: Gql.String,
    resolve: () => Effect.sync(() => {
      calls.push(name)
      return value
    })
  })
  return { calls, schema: Gql.schema({ query: { greeting: field("greeting", "hello") }, mutation: { touch: field("touch", "touched") } }) }
}
const endpoint = (options: Partial<GqlHttp.RouteOptions> = {}) => {
  const { calls, schema } = counting()
  return { calls, server: withServer(GqlHttp.route(schema, { path: "/graphql", ...options })) }
}

describe("the old name of the option `services`", () => {
  it.effect("is refused when the server starts, so that its layer is not left out", () => {
    const { calls, schema } = counting()
    const options = { path: "/graphql", request: Layer.effectDiscard(Effect.die("No access")) } as const
    return Effect.gen(function*() {
      const built = yield* Effect.exit(withServer(GqlHttp.route(schema, options))(send({ query: "{ greeting }" })))

      expect(Exit.isFailure(built) && Cause.pretty(built.cause)).toContain("options.request: is now called `services`")
      expect(calls).toEqual([])
    })
  })
})

describe("a deadline", () => {
  class GetValue extends Request.TaggedClass("GetValue")<{ readonly id: string }, string> {}
  class Loader extends Context.Service<Loader, Cache.Cache<GetValue, string>>()("test/Loader") {}

  /** Waits forever in one place, and lists what ended there. */
  const stuck = Effect.gen(function*() {
    const started = yield* Deferred.make<void>()
    const events: Array<string> = []
    const wait = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onExit((exit) => Effect.andThen(Effect.yieldNow, Effect.sync(() => {
        events.push(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "ended")
      })))
    )
    const loader = Gql.loader(RequestResolver.make<GetValue>(() => wait))
    const note = (event: string) => Effect.sync(() => {
      events.push(event)
      return event
    })
    const schema = Gql.schema({
      query: {
        waits: Gql.field({ output: Gql.String, resolve: () => wait }),
        batch: Gql.field({ output: Gql.String, resolve: () => Loader.use((cache) => Cache.get(cache, new GetValue({ id: "1" }))) })
      },
      mutation: { first: Gql.field({ output: Gql.String, resolve: () => note("first") }), waits: Gql.field({ output: Gql.String, resolve: () => wait }), last: Gql.field({ output: Gql.String, resolve: () => note("last") }) }
    })
    const request = Layer.merge(Layer.effect(Loader, loader), Layer.effectDiscard(Effect.acquireRelease(Effect.void, () => note("released"))))
    return { events, request, schema, started: Deferred.await(started) }
  })
  const message = "The operation was stopped, because it took longer than 30s"

  it.effect.each<readonly [string, string, ReadonlyArray<string>]>([
    ["{ waits }", message, ["interrupted", "released"]],
    ["{ batch }", message, ["interrupted", "released"]],
    ["mutation { first waits last }", `${message}. What it wrote before that is not undone`, ["first", "interrupted", "released"]]
  ])("interrupts %s after 30 seconds, runs its finalizers, and says so", ([query, reason, expected]) =>
    Effect.gen(function*() {
      const { events, request, schema, started } = yield* stuck
      yield* Effect.gen(function*() {
        const reply = yield* Effect.forkChild(send({ query }))
        yield* started
        yield* TestClock.adjust("29999 millis")
        expect(events).not.toContain("interrupted")
        yield* TestClock.adjust("1 millis")

        expect(yield* Fiber.join(reply)).toMatchObject({ status: 294, body: { data: null, errors: [{ message: reason }] } })
        // The server ends a request before it reads the next one of the same connection.
        yield* send("{")
        expect(events).toEqual(expected)
      }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql", services: request })))
    }))

  it.effect("waits for a write that cannot be interrupted, and starts no other one", () =>
    Effect.gen(function*() {
      const [started, latch] = [yield* Deferred.make<void>(), yield* Latch.make()]
      const writes: Array<string> = []
      const write = (name: string, before: Effect.Effect<unknown>) => Gql.field({
        output: Gql.String,
        resolve: () => Effect.uninterruptible(Effect.andThen(before, Effect.sync(() => {
          writes.push(name)
          return name
        })))
      })
      const mutation = { slow: write("slow", Effect.andThen(Deferred.succeed(started, undefined), latch.await)), next: write("next", Effect.void) }
      const schema = Gql.schema({ query: { ok: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) }, mutation })
      yield* Effect.gen(function*() {
        const reply = yield* Effect.forkChild(send({ query: "mutation { slow next }" }))
        yield* Deferred.await(started)
        yield* TestClock.adjust("1 second")
        expect(writes).toEqual([])
        yield* latch.open

        expect(yield* Fiber.join(reply)).toMatchObject({ status: 294, body: { data: null } })
        expect(writes).toEqual(["slow"])
      }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql", timeout: "1 second" })))
    }))

  it.effect.each<readonly [name: string, args: string]>([
    ["long numbers", `numbers: [${Array.from({ length: 7 }, () => `0.${"1".repeat(17_000)}`).join(" ")}]`],
    ["input objects with defaults", `pages: [${"{} ".repeat(200)}]`],
    ["a long list", `numbers: [${"1 ".repeat(990)}]`]
  ])("ends a request that reads %s again for each object", ([, args]) =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      let calls = 0
      const Page = Gql.input("Page", { sizes: Gql.withDefault(Gql.list(Gql.Int), [1, 2, 3, 4, 5, 6, 7, 8]) })
      const Item = Gql.object("Item", Schema.Struct({}), {
        match: Gql.field({
          args: { numbers: Gql.list(Gql.Float), pages: Gql.list(Page) },
          output: Gql.Int,
          resolve: () => Effect.suspend(() => Effect.as(Deferred.succeed(started, undefined), ++calls))
        })
      })
      const schema = Gql.schema({ query: { items: Gql.field({ output: Gql.list(Item), resolve: () => Effect.succeed(Array.from({ length: 1_000 }, () => ({}))) }) } })
      yield* Effect.gen(function*() {
        const reply = yield* Effect.forkChild(send({ query: `{ items { match(${args}) } }` }))
        yield* Deferred.await(started)
        yield* TestClock.adjust("1 second")

        expect(yield* Fiber.join(reply)).toMatchObject({ status: 294, body: { data: null, errors: [{ message: "The operation was stopped, because it took longer than 1s" }] } })
        expect(calls).toBeLessThanOrEqual(50)
      }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql", timeout: "1 second" })))
    }))

  it.effect.each(["0 seconds", -5, Number.NaN] as const)("of %s is refused when the server starts", (timeout) => {
    const { server } = endpoint({ timeout })
    return Effect.gen(function*() {
      const built = yield* Effect.exit(server(Effect.void))

      expect(Exit.isFailure(built) && Cause.pretty(built.cause)).toContain("options.timeout: is not longer than zero")
    })
  })

  it.effect("ends a request whose body does not arrive, with status 408, and its connection", () => {
    const { calls, schema } = counting()
    return Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const announced = HttpRouter.middleware((handled) => Effect.andThen(Deferred.succeed(started, undefined), handled))
      const route = GqlHttp.route(schema, { path: "/graphql", timeout: "100 seconds" }).pipe(Layer.provide(announced.layer))
      yield* Effect.gen(function*() {
        const { response } = yield* open(written({ query: "mutation { touch }" }).slice(0, -1))
        const answer = yield* Effect.forkChild(response)
        yield* Deferred.await(started)
        let seconds = 0
        yield* Effect.andThen(TestClock.adjust("1 second"), Effect.yieldNow).pipe(
          Effect.repeat({ until: () => answer.pollUnsafe() !== undefined || ++seconds > 900 })
        )
        // The answer needs a moment to come back over the connection, and time goes on meanwhile.
        expect(seconds).toBeGreaterThanOrEqual(99)
        expect(seconds).toBeLessThan(900)

        const received = yield* Fiber.join(answer)
        expect(received).toMatch(/^HTTP\/1\.1 408 /)
        expect(received).toMatch(/^connection: close\r$/im)
        expect(received).toContain(`{"errors":[{"message":"The body did not arrive within 1m 40s"}]}`)
        expect(calls).toEqual([])
      }).pipe(withServer(route))
    })
  })
})

/** The text of a request, without the body that its headers promise. */
const headOf = (line: string, headers: ReadonlyArray<string>) => [`${line} HTTP/1.1`, "Host: x", ...headers, "", ""].join("\r\n")

describe("a body that is not read", () => {
  it.effect.each<readonly [name: string, status: number, line: string, headers: ReadonlyArray<string>]>([
    ["another origin", 403, "POST /graphql", ["Sec-Fetch-Site: cross-site", "Content-Length: 60000"]],
    ["another method", 405, "PUT /graphql", ["Content-Length: 60000"]],
    ["a type that is not accepted", 406, "POST /graphql", ["Accept: text/html", "Content-Length: 60000"]],
    ["another type of body", 415, "POST /graphql", ["Content-Type: text/plain", "Transfer-Encoding: chunked"]],
    ["a query in the URL", 200, "GET /graphql?query=%7Bgreeting%7D", ["Content-Length: 60000"]],
    ["OPTIONS", 204, "OPTIONS /graphql", ["Content-Length: 60000"]]
  ])("ends the connection, so a slow client cannot keep it: %s", ([, status, line, headers]) => {
    const { server } = endpoint()
    return Effect.gen(function*() {
      const { closed, response } = yield* open(headOf(line, headers))

      expect(yield* response).toMatch(new RegExp(`^HTTP/1\\.1 ${status} [^]*^connection: close\r$`, "im"))
      yield* closed
    }).pipe(server)
  })

  it.effect("ends the connection also when a service of the request refuses it", () => {
    const { schema } = counting()
    const refuses = Layer.effectDiscard(Effect.die("no"))
    return Effect.gen(function*() {
      const { closed, response } = yield* open(headOf("GET /graphql?query=%7Bgreeting%7D", ["Content-Length: 60000"]))

      expect(yield* response).toMatch(/^HTTP\/1\.1 500 /)
      yield* closed
    }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql", services: refuses })))
  })

  it.effect.each([{ query: "{ greeting }" }, { query: "{" }])("is not what a request has whose body arrived: %o", (body) => {
    const { server } = endpoint()
    return Effect.gen(function*() {
      const { response } = yield* open(written(body))

      expect(yield* response).not.toMatch(/^connection: close/im)
    }).pipe(server)
  })
})

describe("a request that a browser sends for another page", () => {
  /** What browsers can send to another origin without asking first, with the cookies of the user. */
  const simple = [
    ["a form", { "content-type": "application/x-www-form-urlencoded" }, "query=mutation+%7B+touch+%7D"],
    ["a form with files", { "content-type": "multipart/form-data; boundary=x" }, "--x\r\nContent-Disposition: form-data; name=\"query\"\r\n\r\nmutation { touch }\r\n--x--"],
    ["text", { "content-type": "text/plain" }, JSON.stringify({ query: "mutation { touch }" })],
    ["a body without a type", {}, JSON.stringify({ query: "mutation { touch }" })]
  ] as const

  it.effect.each(simple)("runs no mutation when it has %s, also when the browser does not say where it comes from", ([, headers, body]) => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      const cookie = { cookie: "session=1" }
      expect(yield* send(body, { headers: { ...headers, ...cookie } })).toMatchObject({ status: 415 })
      expect(yield* send(body, { headers: { ...headers, ...cookie, origin: "https://evil.example" } })).toMatchObject({ status: 403 })
      expect(yield* send(undefined, { method: "GET", headers: cookie, url: "/graphql?query=mutation{touch}" })).toMatchObject({ status: 405 })
      expect(calls).toEqual([])
    }).pipe(server)
  })

  it.effect.each<readonly [string, Readonly<Record<string, string>>, number]>([
    ["a client that is not a browser", {}, 200],
    ["a page of the server itself", { "sec-fetch-site": "same-origin", origin: "https://api.example" }, 200],
    ["the address bar", { "sec-fetch-site": "none" }, 200],
    ["another site", { "sec-fetch-site": "cross-site", origin: "https://evil.example" }, 403],
    ["another site, without its name", { "sec-fetch-site": "cross-site" }, 403],
    ["a subdomain", { "sec-fetch-site": "same-site", origin: "https://blog.api.example" }, 403],
    ["a sandboxed page", { "sec-fetch-site": "cross-site", origin: "null" }, 403],
    ["an unknown value", { "sec-fetch-site": "later" }, 403],
    ["a sandboxed page in an older browser", { origin: "null" }, 403],
    ["another site in an older browser", { origin: "https://evil.example" }, 403],
    ["a name that starts with that of the server", { origin: "https://127.0.0.1.evil.example" }, 403]
  ])("from %s is judged by what the browser says about it", ([, headers, status]) => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      for (const query of ["{ greeting }", "mutation { touch }"]) {
        expect(yield* send({ query }, { headers: { ...json, ...headers } })).toMatchObject({ status })
      }
      expect(yield* send(undefined, { method: "GET", headers, url: "/graphql?query={greeting}" })).toMatchObject({ status })
      expect(calls).toEqual(status === 200 ? ["greeting", "touch", "greeting"] : [])
    }).pipe(server)
  })

  it.effect("runs in an older browser when the page and the server have the same host and port", () => {
    const { server } = endpoint()
    return Effect.gen(function*() {
      const { response } = yield* open(written({ query: "{ greeting }" }, ["Origin: http://x"]))
      const { response: other } = yield* open(written({ query: "{ greeting }" }, ["Origin: http://x:81"]))

      expect(yield* response).toMatch(/^HTTP\/1\.1 200 /)
      expect(yield* other).toMatch(/^HTTP\/1\.1 403 /)
    }).pipe(server)
  })

  it.effect("is refused before the services of the request are built, without an entry for CORS", () => {
    let built = 0
    const request = Layer.effectDiscard(Effect.sync(() => built++))
    const { server } = endpoint({ services: request })
    return Effect.gen(function*() {
      const { body, headers } = yield* send({ query: "{ greeting }" }, { headers: { ...json, origin: "https://evil.example" } })

      expect(body).toEqual({ errors: [{ message: "Pages of this origin may not use this endpoint" }] })
      expect(Object.keys(headers).filter((name) => name.startsWith("access-control-"))).toEqual([])
      expect(built).toBe(0)
    }).pipe(server)
  })
})

const app = "https://app.example"
const other = "https://admin.example"
const evil = "https://evil.example"
const preflight = (origin: string) => send(undefined, {
  method: "OPTIONS",
  headers: { origin, "sec-fetch-site": "cross-site", "access-control-request-method": "POST", "access-control-request-headers": "content-type,authorization" }
})
const ask = (origin: string) => send({ query: "{ greeting }" }, { headers: { ...json, origin, "sec-fetch-site": "cross-site" } })
/** What a browser needs to give the page an answer. */
const sharedWith = ({ headers }: { readonly headers: Readonly<Record<string, string>> }) => [headers["access-control-allow-origin"], headers["access-control-allow-credentials"]]

describe("CORS", () => {
  it.effect("is off by default, also for a preflight", () => {
    const { server } = endpoint()
    return Effect.gen(function*() {
      const reply = yield* preflight(app)

      expect(reply.headers["allow"]).toBe("GET, HEAD, POST, OPTIONS")
      expect(Object.keys(reply.headers).filter((name) => name.startsWith("access-control-"))).toEqual([])
    }).pipe(server)
  })

  it.effect.each(["https://app.example.com/", "app.example.com", "https://App.example.com", "*", "null", "https://app.example.com/graphql", "https://app.example.com:443", "http://app.example.com:80", "https://app.example.com:", "https://[::1]:443", "https://é.example"])(
    "refuses to start with %s, which no browser sends as an origin",
    (origin) => Effect.gen(function*() {
      const { schema } = counting()
      const built = yield* Effect.exit(Effect.void.pipe(withServer(GqlHttp.route(schema, { path: "/graphql", allowedOrigins: [app, origin] }))))

      expect(Exit.isFailure(built) && Cause.pretty(built.cause)).toContain(`options.allowedOrigins: has "${origin}", which is not an origin`)
    })
  )

  it.effect.each(["http://localhost:3000", "https://app.example.com:8443", "http://app.example.com:443", "http://[::1]:3000", "http://[::1]", "chrome-extension://abcdef"])(
    "starts with %s, and answers its pages",
    (origin) => {
      const { server } = endpoint({ allowedOrigins: [origin] })
      return Effect.gen(function*() {
        const { headers, status } = yield* send({ query: "{ greeting }" }, { headers: { ...json, origin, "sec-fetch-site": "cross-site" } })

        expect([status, headers["access-control-allow-origin"]]).toEqual([200, origin])
      }).pipe(server)
    }
  )

  it.effect.each([[[app]], [[app, other]]])("answers only the origins %o, without cookies", ([allowedOrigins]) => {
    const { calls, server } = endpoint({ allowedOrigins })
    return Effect.gen(function*() {
      const allowed = yield* preflight(app)
      expect([allowed.status, allowed.headers["allow"], ...sharedWith(allowed)]).toEqual([204, "GET, HEAD, POST, OPTIONS", app, undefined])
      expect(allowed.headers).toMatchObject({ "access-control-allow-methods": "GET, HEAD, POST", "access-control-allow-headers": "content-type,authorization", "access-control-max-age": "600" })
      const answer = yield* ask(app)
      expect([answer.status, answer.body, ...sharedWith(answer)]).toEqual([200, greeted, app, undefined])
      expect(answer.headers["vary"]).toBe("Accept, Origin")

      expect(sharedWith(yield* preflight(evil))).toEqual([undefined, undefined])
      const refused = yield* ask(evil)
      expect([refused.status, ...sharedWith(refused)]).toEqual([403, undefined, undefined])
      // The end of the name of an allowed origin is not enough, and neither is another scheme.
      for (const origin of [`https://evil-app.example`, `${app}.evil.example`, "http://app.example", "null"]) {
        const reply = yield* ask(origin)
        expect([reply.status, ...sharedWith(reply)]).toEqual([403, undefined, undefined])
      }
      expect(calls).toEqual(["greeting"])
    }).pipe(server)
  })

  it.effect("lets the pages of an allowed origin send cookies when the application says so, and no others", () => {
    const { server } = endpoint({ allowedOrigins: [app], allowCredentials: true })
    return Effect.gen(function*() {
      expect(sharedWith(yield* preflight(app))).toEqual([app, "true"])
      expect(sharedWith(yield* ask(app))).toEqual([app, "true"])
      // Without the origin, the browser does not look at the other header.
      expect(sharedWith(yield* preflight(evil))[0]).toBeUndefined()
      expect(sharedWith(yield* ask(evil))[0]).toBeUndefined()
    }).pipe(server)
  })

  it.effect("can allow every page, and then never with cookies", () => {
    const { server } = endpoint({ allowedOrigins: "*", allowCredentials: true })
    return Effect.gen(function*() {
      expect(sharedWith(yield* preflight(evil))).toEqual(["*", undefined])
      const reply = yield* ask(evil)
      expect([reply.status, ...sharedWith(reply)]).toEqual([200, "*", undefined])
    }).pipe(server)
  })

  it.effect("lets an allowed page read a refusal and a failure of the application too", () => {
    const { schema } = counting()
    const request = Layer.effectDiscard(Effect.die("no database"))
    return Effect.gen(function*() {
      const refused = yield* send("{", { headers: { ...json, origin: app } })
      expect([refused.status, ...sharedWith(refused)]).toEqual([400, app, undefined])
      const failed = yield* ask(app)
      expect([failed.status, failed.body, ...sharedWith(failed)]).toEqual([500, "", app, undefined])
    }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql", services: request, allowedOrigins: [app] })))
  })
})
