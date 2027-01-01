import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import { describe, expect, it } from "@effect/vitest"
import { ByteSize, Cache, Cause, Context, Deferred, Effect, Exit, Fiber, Latch, Layer, Queue, Request, RequestResolver, Schema } from "effect"
import { FindMyWay, HttpRouter, HttpServerRequest, HttpServerRespondable, HttpServerResponse } from "effect/http"
import * as GqlHttp from "../../src/http.ts"
import * as Gql from "../../src/index.ts"
import { json, open, send, withServer, written } from "./server.ts"

const greeting = "{ greeting }"
const greeted = { data: { greeting: "hello" } }
const graphqlResponse = "application/graphql-response+json; charset=utf-8"

/** A schema whose fields count how often they ran. */
const counting = () => {
  const calls: Array<string> = []
  const called = <A, E>(name: string, result: Effect.Effect<A, E>) => Effect.suspend(() => {
    calls.push(name)
    return result
  })
  const schema = Gql.schema({
    query: {
      greeting: Gql.field({ output: Gql.String, resolve: () => called("greeting", Effect.succeed("hello")) }),
      broken: Gql.field({ output: Gql.String, resolve: () => called("broken", Effect.die(new Error("The password of the database is secret"))) }),
      echo: Gql.field({ args: { text: Gql.nonNull(Gql.String) }, output: Gql.String, resolve: (_, { text }) => called("echo", Effect.succeed(text)) }),
      numbers: Gql.field({ output: Gql.list(Gql.Int), resolve: () => called("numbers", Effect.succeed([1, 2, 3])) })
    },
    mutation: { touch: Gql.field({ output: Gql.Boolean, resolve: () => called("touch", Effect.succeed(true)) }) }
  })
  return { calls, schema }
}
/** The same endpoint with any options, and the list of the resolvers that ran. */
const endpoint = (options: Partial<GqlHttp.RouteOptions> = {}) => {
  const { calls, schema } = counting()
  return { calls, server: withServer(GqlHttp.route(schema, { path: "/graphql", ...options })) }
}
/** The endpoint in an application whose router matches only what it has to. */
const strictEndpoint = () => {
  const { calls, schema } = counting()
  const route = GqlHttp.route(schema, { path: "/graphql" })
  const served = HttpRouter.serve(route, { routerConfig: FindMyWay.strictConfig, disableLogger: true, disableListenLog: true })
  return { calls, server: Effect.provide(Layer.provideMerge(served, NodeHttpServer.layerTest)) }
}
const get = (parameters: Readonly<Record<string, string>>, method = "GET", headers: Readonly<Record<string, string>> = {}) =>
  send(undefined, { method, headers, url: `/graphql?${new URLSearchParams(parameters).toString()}` })

describe("a response", () => {
  it.effect("says what a cache has to know, and gives the reason for the status 294", () => {
    const { server } = endpoint()
    return Effect.gen(function*() {
      const { body, headers, status, statusText } = yield* send({ query: "{ greeting broken }" })

      expect([status, statusText]).toEqual([294, "Partial Success"])
      expect(headers).toMatchObject({ "content-type": graphqlResponse, vary: "Accept", "cache-control": "no-store" })
      // The cause stays on the server.
      expect(body).toEqual({
        data: { greeting: "hello", broken: null },
        errors: [{ message: "Internal error", path: ["broken"], locations: [{ line: 1, column: 12 }] }]
      })
      expect((yield* send("{")).headers).toMatchObject({ vary: "Accept", "cache-control": "no-store" })
    }).pipe(server)
  })

  it.effect("with errors can have the status 200, and a refused request keeps its own", () => {
    const { server } = endpoint({ partialSuccessStatus: 200 })
    return Effect.gen(function*() {
      const partial = yield* send({ query: "{ greeting broken }" })

      expect([partial.status, partial.statusText]).toEqual([200, "OK"])
      expect(partial.body).toMatchObject({ data: { greeting: "hello", broken: null }, errors: [{ path: ["broken"] }] })
      expect(yield* send({ query: "{ nope }" })).toMatchObject({ status: 422 })
    }).pipe(server)
  })

  it.effect.each<readonly [string, ReadonlyArray<string>]>([
    ["no Accept header", []],
    ["an empty Accept header", ["Accept:"]],
    ["the type in a second Accept header", ["Accept: text/html", "Accept: application/graphql-response+json"]]
  ])("has the type of GraphQL, given %s", ([, headers]) => {
    const { server } = endpoint()
    return Effect.gen(function*() {
      const { response } = yield* open(written({ query: greeting }, headers))

      expect(yield* response).toMatch(/^HTTP\/1\.1 200 OK\r\n/)
      expect(yield* response).toContain(`content-type: ${graphqlResponse}\r\n`)
    }).pipe(server)
  })
})

describe("introspection", () => {
  it.effect("answers a request for the schema by default", () => {
    const { server } = endpoint()
    return Effect.gen(function*() {
      expect(yield* send({ query: `{ __type(name: "Query") { name } }` })).toMatchObject({ status: 200, body: { data: { __type: { name: "Query" } } } })
    }).pipe(server)
  })

  it.effect("refuses it with POST and GET when introspection is turned off", () => {
    const { server } = endpoint({ introspection: false })
    return Effect.gen(function*() {
      const query = "{ __schema { description } }"
      const refused = {
        status: 422,
        body: { errors: [{ message: `"__schema" is not available, because introspection is turned off`, locations: [{ line: 1, column: 3 }] }] }
      }

      expect(yield* send({ query })).toMatchObject(refused)
      expect(yield* get({ query })).toMatchObject(refused)
      expect(yield* send({ query: "{ __typename }" })).toMatchObject({ status: 200, body: { data: { __typename: "Query" } } })
    }).pipe(server)
  })
})

describe("a request that is refused", () => {
  it.effect.each<readonly [string, string | object, number, string]>([
    ["malformed JSON", `{"query":"${greeting}"`, 400, "The body is not JSON"],
    ["an empty body", "", 400, "The body is not JSON"],
    ["a batch", [{ query: greeting }], 422, "The body is not a GraphQL request: Expected object"],
    ["null", "null", 422, "The body is not a GraphQL request: Expected object"],
    ["no query", { qeury: greeting }, 422, `Missing key\n  at ["query"]`],
    ["a query that is not text", { query: [greeting] }, 422, `Expected string\n  at ["query"]`],
    ["a list of variables", { query: greeting, variables: [] }, 422, `at ["variables"]`],
    ["extensions that are not a map", { query: greeting, extensions: "trace" }, 422, `at ["extensions"]`],
    ["an operation name that is not text", { query: greeting, operationName: 1 }, 422, `at ["operationName"]`],
    ["a syntax error", { query: "{ greeting " }, 400, "Expected"],
    ["a field that does not exist", { query: "{ greeting nope }" }, 422, `"nope"`],
    ["no operation of that name", { query: `query A ${greeting}`, operationName: "B" }, 422, `"B"`],
    ["more than one operation and no name", { query: `query A ${greeting} query B ${greeting}` }, 422, "more than one operation"],
    ["a variable of another type", { query: "query ($text: String!) { greeting echo(text: $text) }", variables: { text: true } }, 422, "text"]
  ])("runs nothing and says why, given %s", ([, body, status, message]) => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      const reply = yield* send(body)

      expect([reply.status, reply.headers["content-type"]]).toEqual([status, graphqlResponse])
      expect(Object.keys(reply.body as object)).toEqual(["errors"])
      expect(reply.body).toMatchObject({ errors: [{ message: expect.stringContaining(message) as string }] })
      expect(calls).toEqual([])
      // The list works: the same server adds a request that does run.
      yield* send({ query: greeting })
      expect(calls).toEqual(["greeting"])
    }).pipe(server)
  })

  it.effect("because its bytes are not UTF-8 says so", () => {
    const { calls, server } = endpoint()
    const body = `{"query":"${greeting} #\xff"}`
    return Effect.gen(function*() {
      const { response } = yield* open(Buffer.from(
        `POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
        "latin1"
      ))

      expect(yield* response).toMatch(/^HTTP\/1\.1 400 [^]*The body is not UTF-8/)
      expect(calls).toEqual([])
    }).pipe(server)
  })

  it.effect.each<readonly [string, Readonly<Record<string, string>>, string]>([
    ["no query", {}, `The URL is not a GraphQL request: Missing key\n  at ["query"]`],
    ["variables that are not JSON", { query: greeting, variables: "{" }, `The parameter "variables" of the URL is not JSON`],
    ["extensions that are not JSON", { query: greeting, extensions: "x" }, `The parameter "extensions" of the URL is not JSON`],
    ["a list of extensions", { query: greeting, extensions: "[]" }, `at ["extensions"]`]
  ])("runs nothing and says why, given a URL with %s", ([, parameters, message]) => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      const { body, status } = yield* get(parameters)

      expect(status).toBe(422)
      expect(body).toMatchObject({ errors: [{ message: expect.stringContaining(message) as string }] })
      expect(calls).toEqual([])
    }).pipe(server)
  })
})

describe("a method", () => {
  it.effect("HEAD gets the status and the headers of GET, and no body", () => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      const [whole, head] = [yield* get({ query: greeting }), yield* get({ query: greeting }, "HEAD")]

      expect(whole).toMatchObject({ status: 200, body: greeted })
      expect(head).toMatchObject({ status: 200, body: "" })
      for (const name of ["content-type", "content-length", "vary", "cache-control"]) expect(head.headers[name]).toBe(whole.headers[name])
      expect(head.headers["content-length"]).toBe(String(JSON.stringify(greeted).length))
      expect(calls).toEqual(["greeting", "greeting"])
    }).pipe(server)
  })

  it.effect.each(["GET", "HEAD"])("%s runs no mutation", (method) => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      const { headers, status } = yield* get({ query: "mutation { touch }" }, method)

      expect([status, headers["allow"]]).toEqual([405, "POST"])
      expect(calls).toEqual([])
      // The counter works: the same server counts a mutation that does run.
      expect(yield* send({ query: "mutation { touch }" })).toMatchObject({ status: 200, body: { data: { touch: true } } })
      expect(calls).toEqual(["touch"])
    }).pipe(server)
  })

  it.effect("OPTIONS gets the methods of the endpoint, whatever the client accepts", () => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      const { body, headers, status } = yield* get({ query: "mutation { touch }" }, "OPTIONS", { accept: "text/html" })

      expect([status, headers["allow"], body]).toEqual([204, "GET, HEAD, POST, OPTIONS", ""])
      expect(calls).toEqual([])
    }).pipe(server)
  })

  it.effect.each(["PUT", "PATCH", "DELETE"])("%s is refused with the methods of the endpoint", (method) => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      const { body, headers, status } = yield* send({ query: greeting }, { method, headers: { ...json, accept: "text/html" } })

      expect([status, headers["allow"]]).toEqual([405, "GET, HEAD, POST, OPTIONS"])
      expect(body).toEqual({ errors: [{ message: "Use GET or POST" }] })
      expect(calls).toEqual([])
    }).pipe(server)
  })
})

describe("the parameters of a URL", () => {
  it.effect.each(["query", "operationName", "variables", "extensions"])("may have %s once", (name) => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      const { body, status } = yield* send(undefined, { method: "GET", headers: {}, url: `/graphql?query=${greeting}&${name}=&${name}=` })

      expect(status).toBe(422)
      expect(body).toEqual({ errors: [{ message: `The URL has the parameter "${name}" more than once` }] })
      expect(calls).toEqual([])
    }).pipe(server)
  })
})

describe("the text of a parameter", () => {
  it.effect.each([
    ["the bytes of UTF-8", "%C3%A9+%2B", "é +"],
    ["a byte that is not UTF-8", "%FF%C3%A9", "\uFFFDé"],
    ["a percent sign without a code", "100%25%20%", "100% %"]
  ])("is decoded as the specification of URLs says, with %s", ([, encoded, text]) => {
    const { server } = endpoint()
    const query = encodeURIComponent("query ($text: String!) { echo(text: $text) }")
    return Effect.gen(function*() {
      const { body } = yield* send(undefined, { method: "GET", headers: {}, url: `/graphql?query=${query}&variables=%7B%22text%22:%22${encoded}%22%7D` })

      expect(body).toEqual({ data: { echo: text } })
    }).pipe(server)
  })

  it.effect("cannot be read when the Host header makes the URL invalid", () => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      const { response } = yield* open(`GET /graphql?query=${greeting.replaceAll(" ", "")} HTTP/1.1\r\nHost: a b\r\n\r\n`)

      expect(yield* response).toMatch(/^HTTP\/1\.1 400 [^]*The URL or the Host header is not valid/)
      expect(calls).toEqual([])
    }).pipe(server)
  })
})

describe("a variable", () => {
  // A record of variables with a prototype would lose the name `__proto__`, or find `toString` without a value.
  it.effect.each(["POST", "GET"])("may have the name of a property of every object, with %s", (method) => {
    const { server } = endpoint()
    const query = "query ($__proto__: String!, $constructor: String = \"none\") { echo(text: $__proto__) greeting: echo(text: $constructor) }"
    const variables = `{"__proto__":"a"}`
    return Effect.gen(function*() {
      const reply = method === "GET" ? get({ query, variables }) : send(`{"query":${JSON.stringify(query)},"variables":${variables}}`)

      expect(yield* reply).toMatchObject({ status: 200, body: { data: { echo: "a", greeting: "none" } } })
    }).pipe(server)
  })
})

describe("a body", () => {
  it.effect.each([
    "text/plain",
    "application/jsonp",
    "application/graphql",
    `application/json; note="x;charset=utf-8"; charset=iso-8859-1`,
    `application/json; charset="utf-8`,
    "application/json; charset=utf-8; charset=iso-8859-1",
    "multipart/form-data; boundary=x",
    "application/x-www-form-urlencoded"
  ])("of the type %s is refused", (contentType) => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      expect(yield* send({ query: greeting }, { headers: { "content-type": contentType } })).toMatchObject({
        status: 415,
        headers: { "content-type": graphqlResponse },
        body: { errors: [{ message: "The body has to be application/json in UTF-8" }] }
      })
      expect(calls).toEqual([])
    }).pipe(server)
  })

  it.effect("that is compressed is refused, because its size is not known before it is read", () => {
    const { calls, server } = endpoint()
    return Effect.gen(function*() {
      expect(yield* send({ query: greeting }, { headers: { ...json, "content-encoding": "gzip" } })).toMatchObject({
        status: 415,
        body: { errors: [{ message: "The body may not be compressed" }] }
      })
      expect(calls).toEqual([])
      expect(yield* send({ query: greeting }, { headers: { ...json, "content-encoding": "identity" } })).toMatchObject({ status: 200 })
      expect(yield* send({ query: greeting }, { headers: { ...json, "content-encoding": "" } })).toMatchObject({ status: 200 })
    }).pipe(server)
  })
})

describe("a body with a limit", () => {
  const maxBodySize = ByteSize.bytes(100)
  const head = "POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"
  /** Not JSON, so a server that parses it before it checks the size answers 400. */
  const tooLarge = "x".repeat(101)

  it.effect("may be as large as the limit, and not a byte larger", () => {
    const { calls, server } = endpoint({ maxBodySize })
    return Effect.gen(function*() {
      // Two bytes for one character, so a limit on the length of the text would let more through.
      const largest = JSON.stringify({ query: `${greeting} #é` }).padEnd(99)

      expect(yield* send(largest)).toMatchObject({ status: 200, body: greeted })
      expect(yield* send(`${largest} `)).toMatchObject({ status: 413, body: { errors: [{ message: "The body is larger than 100 B" }] } })
      expect(calls).toEqual(["greeting"])
    }).pipe(server)
  })

  it.effect.each([
    ["has no Content-Length", `Transfer-Encoding: chunked\r\n\r\n65\r\n${tooLarge}\r\n`],
    ["has only chunks that fit", `Transfer-Encoding: chunked\r\n\r\n${`3c\r\n${"x".repeat(60)}\r\n`.repeat(2)}`],
    ["is smaller than its Content-Length", `Content-Length: 1000\r\n\r\n${tooLarge}`]
  ])("is refused while it arrives when it %s", ([, rest]) => {
    const { calls, server } = endpoint({ maxBodySize })
    return Effect.gen(function*() {
      // The client never finishes the body, so the answer cannot have waited for it.
      const { response } = yield* open(head + rest)

      expect(yield* response).toMatch(/^HTTP\/1\.1 413 [^]*The body is larger than 100 B/)
      expect(calls).toEqual([])
    }).pipe(server)
  })

  it.effect("runs nothing when it is larger than its Content-Length", () => {
    const { calls, server } = endpoint({ maxBodySize })
    return Effect.gen(function*() {
      // The route gets 10 bytes, which are not JSON. The server of Node refuses the others, which are not a request.
      const { response } = yield* open(`${head}Content-Length: 10\r\n\r\n${JSON.stringify({ query: greeting })}`)

      expect(yield* response).toMatch(/^HTTP\/1\.1 400 /)
      expect(calls).toEqual([])
    }).pipe(server)
  })

  it.effect("has a limit of 256 KiB by default", () => {
    const { server } = endpoint()
    return Effect.gen(function*() {
      const largest = JSON.stringify({ query: greeting }).padEnd(256 * 1024)

      expect(yield* send(largest)).toMatchObject({ status: 200 })
      expect(yield* send(`${largest} `)).toMatchObject({ status: 413 })
    }).pipe(server)
  })
})

describe("the options of a schema", () => {
  it.effect("also hold for a route, with the status of each limit", () => {
    const { calls, server } = endpoint({ limits: { depth: 1, work: 3, listSize: 2 } })
    return Effect.gen(function*() {
      expect(yield* send({ query: "{ a: greeting b: greeting }" })).toMatchObject({ status: 200 })
      expect(yield* send({ query: "{ a: greeting b: greeting c: greeting d: greeting }" })).toMatchObject({
        status: 422,
        body: { errors: [{ message: "The operation can need more work than the limit of 3, if each list has 2 items" }] }
      })
      expect(yield* send({ query: "{ __schema { types { name } } }" })).toMatchObject({ status: 400 })
      expect(calls).toEqual(["greeting", "greeting"])
      expect(yield* send({ query: "{ numbers }" })).toMatchObject({
        status: 294,
        body: { data: null, errors: [{ message: "The operation was stopped, because it needs more work than the limit of 3" }] }
      })
    }).pipe(server)
  })

  it.effect("fail the layer when the schema is not valid", () => {
    const wrong = Gql.schema({ query: { empty: Gql.field({ output: Gql.object("Empty", Schema.Struct({}), {}), resolve: () => Effect.succeed({}) }) } })
    return Effect.gen(function*() {
      const problem = yield* Effect.flip(withServer(GqlHttp.route(wrong, { path: "/graphql" }))(Effect.void))

      expect(problem.message).toBe("Empty: has no fields")
    })
  })
})

// ---------------------------------------------------------------------------
// Services of a request
// ---------------------------------------------------------------------------

class Viewer extends Context.Service<Viewer, { readonly id: string }>()("test/Viewer") {}
class GetSecret extends Request.TaggedClass("GetSecret")<{ readonly key: string }, string, never, Viewer> {}
class Secrets extends Context.Service<Secrets, Cache.Cache<GetSecret, string, never, Viewer>>()("test/Secrets") {}
class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {}) {
  [HttpServerRespondable.symbol]() {
    return Effect.succeed(HttpServerResponse.empty({ status: 401 }))
  }
}

const viewer = Layer.effect(Viewer, Effect.flatMap(HttpServerRequest.HttpServerRequest, ({ headers }) =>
  headers["x-user"] === undefined ? Effect.fail(new Unauthorized()) : Effect.succeed({ id: headers["x-user"] })))

/** Every value here is made once and used by each request, as in an application. The loader effect is one of these. */
const secrets = ({ onBatch = Effect.void, onField = Effect.void }: { readonly onBatch?: Effect.Effect<void>; readonly onField?: Effect.Effect<void> } = {}) => {
  const activity = { batches: new Array<ReadonlyArray<string>>(), built: 0, released: 0 }
  const loader = Gql.loader(RequestResolver.make<GetSecret>((entries) => Effect.gen(function*() {
    activity.batches.push(entries.map(({ context, request }) => `${Context.get(context, Viewer).id}:${request.key}`))
    yield* onBatch
    // Reads for the viewer of the first entry, as a backend with one session does. So a shared batch would leak.
    const [first] = entries
    for (const entry of entries) entry.completeUnsafe(Exit.succeed(`${entry.request.key} of ${Context.get(first.context, Viewer).id}`))
  })))
  const counted = Layer.effectDiscard(Effect.acquireRelease(
    Effect.sync(() => {
      activity.built++
    }),
    () => Effect.sync(() => {
      activity.released++
    })
  ))
  const schema = Gql.schema({
    query: {
      me: Gql.field({ output: Gql.String, resolve: () => Viewer.use(({ id }) => Effect.succeed(id)) }),
      secret: Gql.field({
        args: { key: Gql.nonNull(Gql.String) },
        output: Gql.String,
        resolve: (_, { key }) => Secrets.use((cache) => Effect.andThen(onField, Cache.get(cache, new GetSecret({ key }))))
      }),
      forbidden: Gql.field({
        output: Gql.String,
        resolve: () => Effect.andThen(onField, Viewer.use(({ id }) => Effect.fail(id))),
        errors: (id) => ({ message: `${id} may not see this`, code: "FORBIDDEN" })
      })
    }
  })
  const request = Layer.mergeAll(viewer, Layer.effect(Secrets, loader), counted)
  return { activity, request, route: GqlHttp.route(schema, { path: "/graphql", services: request }) }
}
const as = (user: string) => ({ headers: { ...json, "x-user": user } })

describe("the services of a request", () => {
  it.effect("are built for each operation, and released after its response", () => {
    const { activity, route } = secrets()
    return Effect.gen(function*() {
      for (const count of [1, 2]) {
        expect(yield* send({ query: "{ me }" }, as("ada"))).toMatchObject({ status: 200, body: { data: { me: "ada" } } })
        // A request on the same connection begins after the one before it ended.
        expect(activity).toMatchObject({ built: count, released: count })
      }
    }).pipe(withServer(route))
  })

  it.effect.each<readonly [string, string | object, number]>([
    ["a syntax error", { query: "{" }, 400],
    ["a field that does not exist", { query: "{ nope }" }, 422],
    ["a variable of another type", { query: "query ($key: String!) { secret(key: $key) }", variables: { key: 1 } }, 422]
  ])("are not built for %s, whoever sends it", ([, body, status]) => {
    const { activity, route } = secrets()
    return Effect.gen(function*() {
      expect(yield* send(body, { headers: json })).toMatchObject({ status })
      expect(activity.built).toBe(0)
    }).pipe(withServer(route))
  })

  it.effect("can refuse the request with a response of their own", () => {
    const { activity, route } = secrets()
    return Effect.gen(function*() {
      const { body, headers, status } = yield* send({ query: `{ secret(key: "a") }` })

      expect([status, body]).toEqual([401, ""])
      expect(headers["content-type"]).toBeUndefined()
      expect(activity.batches).toEqual([])
    }).pipe(withServer(route))
  })

  it.effect("that die give a response without the cause and without the type of GraphQL", () => {
    const { schema } = counting()
    const request = Layer.effectDiscard(Effect.die(new Error("The password of the database is secret")))
    return Effect.gen(function*() {
      const { body, headers, status } = yield* send({ query: greeting })

      expect([status, body]).toEqual([500, ""])
      expect(headers["content-type"]).toBeUndefined()
    }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql", services: request })))
  })

  /** Two viewers ask the same at the same time. `arrived` gets an entry for each field that is about to read. */
  const together = Effect.fnUntraced(function*<E, R>(query: string, provide: (made: ReturnType<typeof secrets>) => Layer.Layer<never, E, R>) {
    const arrived = yield* Queue.unbounded<void>()
    const latch = yield* Latch.make()
    const server = secrets({ onField: Effect.andThen(Queue.offer(arrived, undefined), latch.await) })
    return yield* Effect.gen(function*() {
      const requests = yield* Effect.forEach(["ada", "bob"], (user) => Effect.forkChild(send({ query }, as(user))))
      yield* Queue.takeN(arrived, 2)
      yield* latch.open
      const replies = yield* Effect.forEach(requests, Fiber.join)
      return { batches: server.activity.batches.toSorted(), bodies: replies.map(({ body }) => body) }
    }).pipe(withServer(provide(server)))
  })

  it.effect("share no batch and no result with another request at the same time", () =>
    Effect.gen(function*() {
      expect(yield* together(`{ secret(key: "a") }`, ({ route }) => route)).toEqual({
        batches: [["ada:a"], ["bob:a"]],
        bodies: [{ data: { secret: "a of ada" } }, { data: { secret: "a of bob" } }]
      })
    }))

  it.effect("share no error with another request at the same time", () =>
    Effect.gen(function*() {
      const { bodies } = yield* together("{ forbidden }", ({ route }) => route)

      expect(bodies).toMatchObject([
        { data: { forbidden: null }, errors: [{ message: "ada may not see this", extensions: { code: "FORBIDDEN" } }] },
        { data: { forbidden: null }, errors: [{ message: "bob may not see this", extensions: { code: "FORBIDDEN" } }] }
      ])
    }))

  it.effect("are not those that the application built from the same layer", () =>
    Effect.gen(function*() {
      // The same layer value serves another route. Effect builds a layer once for everything that is built together.
      const { batches, bodies } = yield* together(`{ secret(key: "a") }`, ({ request, route }) => {
        const other = HttpRouter.add("GET", "/other", Viewer.use(({ id }) => Effect.succeed(HttpServerResponse.text(id))))
        const asHost = Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new globalThis.Request("http://host/", { headers: { "x-user": "host" } })))
        return Layer.mergeAll(route, other).pipe(HttpRouter.provideRequest(Layer.provide(request, asHost)))
      })

      expect(bodies).toEqual([{ data: { secret: "a of ada" } }, { data: { secret: "a of bob" } }])
      expect(batches).toEqual([["ada:a"], ["bob:a"]])
    }))
})

describe("a client that disconnects", () => {
  /** Waits forever, and tells when it started and how it ended. */
  const stuck = Effect.gen(function*() {
    const started = yield* Deferred.make<void>()
    const ended = yield* Deferred.make<string>()
    const wait = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onExit((exit) => Deferred.succeed(ended, Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "ended"))
    )
    return { ended: Deferred.await(ended), started: Deferred.await(started), wait }
  })

  it.effect.each<readonly [string, "onField" | "onBatch"]>([["a query", "onField"], ["a batch", "onBatch"]])(
    "interrupts %s, and releases the services of its request",
    ([, place]) =>
      Effect.gen(function*() {
        const { ended, started, wait } = yield* stuck
        let waits = true
        const once = Effect.suspend(() => {
          const isFirst = waits
          waits = false
          return isFirst ? wait : Effect.void
        })
        const { activity, route } = secrets({ [place]: once })
        yield* Effect.gen(function*() {
          const query = `{ secret(key: "a") }`
          const { disconnect } = yield* open(written({ query }, ["X-User: ada"]))
          yield* started
          expect(activity).toMatchObject({ built: 1, released: 0 })
          yield* disconnect

          expect(yield* ended).toBe("interrupted")
          expect(yield* send({ query }, as("bob"))).toMatchObject({ status: 200, body: { data: { secret: "a of bob" } } })
          expect(activity).toMatchObject({ built: 2, released: 2 })
        }).pipe(withServer(route))
      })
  )

  it.effect("interrupts a mutation, whose next write does not start", () =>
    Effect.gen(function*() {
      const { ended, started, wait } = yield* stuck
      const writes: Array<string> = []
      const schema = Gql.schema({
        query: { health: Gql.field({ output: Gql.String, resolve: () => Effect.succeed("ok") }) },
        mutation: {
          write: Gql.field({
            args: { name: Gql.nonNull(Gql.String) },
            output: Gql.String,
            resolve: (_, { name }) => Effect.suspend(() => {
              writes.push(name)
              return name === "b" ? wait : Effect.succeed(name)
            })
          })
        }
      })
      yield* Effect.gen(function*() {
        const { disconnect } = yield* open(written({ query: `mutation { a: write(name: "a") b: write(name: "b") c: write(name: "c") }` }))
        yield* started
        yield* disconnect

        expect(yield* ended).toBe("interrupted")
        expect(yield* send({ query: "{ health }" })).toMatchObject({ status: 200, body: { data: { health: "ok" } } })
        expect(writes).toEqual(["a", "b"])
      }).pipe(withServer(GqlHttp.route(schema, { path: "/graphql" })))
    }))
})

describe("the application", () => {
  it.effect("can put middleware around a route, next to another one", () => {
    const { route } = secrets()
    const { schema } = counting()
    const cached = HttpRouter.middleware((handled) => Effect.map(handled, HttpServerResponse.setHeader("cache-control", "max-age=60")))
    const routes = Layer.mergeAll(route, GqlHttp.route(schema, { path: "/public" }).pipe(Layer.provide(cached.layer)))
    return Effect.gen(function*() {
      const shared = yield* send({ query: greeting }, { url: "/public" })
      const closed = yield* send({ query: "{ me }" }, as("ada"))

      expect([shared.body, shared.headers["cache-control"]]).toEqual([greeted, "max-age=60"])
      expect([closed.body, closed.headers["cache-control"]]).toEqual([{ data: { me: "ada" } }, "no-store"])
    }).pipe(withServer(routes))
  })

  it.effect("can refuse a request in a middleware before anything reads its document", () => {
    const { schema } = counting()
    const signedIn = HttpRouter.middleware((handled) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, ({ headers, method }) =>
        method === "OPTIONS" || headers["x-user"] !== undefined
          ? handled
          : Effect.succeed(HttpServerResponse.empty({ status: 401, headers: { connection: "close" } }))))
    const route = GqlHttp.route(schema, { path: "/graphql", allowedOrigins: ["https://app.example.com"] }).pipe(Layer.provide(signedIn.layer))
    return Effect.gen(function*() {
      const unknown = yield* send({ query: "{ nothing }" }, { headers: { ...json, origin: "https://app.example.com" } })
      const known = yield* send({ query: "{ nothing }" }, as("ada"))
      const preflight = yield* send(undefined, { method: "OPTIONS", headers: { origin: "https://app.example.com", "access-control-request-method": "POST" } })

      expect([unknown.status, unknown.body, unknown.headers["access-control-allow-origin"]]).toEqual([401, "", undefined])
      expect(unknown.headers["connection"]).toBe("close")
      expect([known.status, known.body]).toMatchObject([422, { errors: [{ message: expect.stringContaining("nothing") }] }])
      expect([preflight.status, preflight.headers["access-control-allow-origin"]]).toEqual([204, "https://app.example.com"])
    }).pipe(withServer(route))
  })

  describe.each(["/GRAPHQL", "/graphql/", "/%67raphql", "//graphql", "/graphql;a=b"])("that also gets requests for %s", (url) => {
    it.effect("reaches the route by default", () => {
      const { server } = endpoint()
      return Effect.gen(function*() {
        const { body, status } = yield* send({ query: greeting }, { url })
        expect([status, body]).toEqual([200, greeted])
      }).pipe(server)
    })

    it.effect("does not reach it with the strict configuration of the router", () => {
      const { calls, server } = strictEndpoint()
      return Effect.gen(function*() {
        const { status } = yield* send({ query: greeting }, { url })
        expect([status, calls]).toEqual([404, []])
        const { body } = yield* send({ query: greeting })
        expect(body).toEqual(greeted)
      }).pipe(server)
    })
  })

  // `fetch` cannot send these. The README says that they get through, so that nobody trusts the strict configuration too much.
  it.effect.each(["*graphql", "/graphql#a"])("still gets requests for %s with the strict configuration", (target) => {
    const { server } = strictEndpoint()
    return Effect.gen(function*() {
      const { response } = yield* open(written({ query: greeting }).replace("/graphql", target))
      expect(yield* response).toMatch(/^HTTP\/1\.1 200 [^]*{"data":{"greeting":"hello"}}$/)
    }).pipe(Effect.scoped, server)
  })
})
