# Serve it over HTTP

`@nkootstra/effect-graphql/http` has one function, `route`, which adds an endpoint to the `HttpRouter` of Effect. You choose the server and the runtime. It follows the September 2026 edition of [GraphQL over HTTP](https://http-spec.graphql.org/September2026/). The main import of the library loads nothing for HTTP.

[The package README](../packages/graphql/README.md#serve-it-over-http) has a first server, and shows `schema.ts`.

- [Options](#options)
- [Services of a request](#services-of-a-request)
- [Authenticate before anything else](#authenticate-before-anything-else)
- [Requests from browsers](#requests-from-browsers)
- [Deadlines](#deadlines)
- [Other spellings of the path](#other-spellings-of-the-path)
- [What a client gets](#what-a-client-gets)

## Options

`route` takes the options of `compile`, which are `concurrency`, [`limits`](security.md#limits) and [`introspection`](security.md#introspection), with the same defaults. It also takes these:

| Option | Default | What it does |
|---|---|---|
| `path` | | The path of the endpoint |
| `services` | None | A layer with [the services of one request](#services-of-a-request), such as the viewer and the loaders. Its name is `request` in 0.1.0-beta.0 |
| `maxBodySize` | 256 KiB | The largest body. The bytes are counted while they arrive, whatever `Content-Length` says, and nothing of a larger body is parsed |
| `timeout` | 30 seconds | How long the body may take to arrive, and then how long the operation may run, with [all its parts](defer-and-stream.md#parts-over-http). See [Deadlines](#deadlines) |
| `keepAlive` | 15 seconds | How often [a subscription](subscriptions.md#subscriptions-over-http) sends a line that says nothing, so that no proxy closes the connection. After 0.1.0-beta.0 |
| `maxSubscriptionDuration` | None | How long a subscription may stay open. After 0.1.0-beta.0 |
| `allowedOrigins` | None | The [other websites](#requests-from-browsers) that may use the endpoint, or `"*"` for all of them |
| `allowCredentials` | `false` | Whether these websites may send the cookies of the user |
| `partialSuccessStatus` | 294 | The status of a response with `data` and `errors`. The other choice is 200 |

## Services of a request

Who sent the request is a service of one request. `viewer.ts` declares that service, and a layer that reads it from the headers:

```ts
// viewer.ts
import { Context, Effect, Layer, Schema } from "effect"
import { HttpServerRequest, HttpServerRespondable, HttpServerResponse } from "effect/http"

/** Your own service for sessions. */
export class Sessions extends Context.Service<Sessions, {
  /** The id of the user with this token, or null when there is no such session. */
  readonly find: (token: string) => Effect.Effect<string | null>
}>()("app/Sessions") {}

export class Viewer extends Context.Service<Viewer, { readonly id: string }>()("app/Viewer") {}

export class NotSignedIn extends Schema.TaggedError<NotSignedIn>()("NotSignedIn", {}) implements HttpServerRespondable.Respondable {
  // The response to a client that is not signed in. Without this, the status is 500.
  [HttpServerRespondable.symbol]() {
    return Effect.succeed(HttpServerResponse.empty({ status: 401, headers: { "www-authenticate": "Bearer" } }))
  }
}

export const viewer = Layer.effect(Viewer, Effect.gen(function*() {
  const { headers } = yield* HttpServerRequest.HttpServerRequest
  const token = /^Bearer (\S+)$/i.exec(headers["authorization"] ?? "")?.[1]
  const id = token === undefined ? null : yield* Sessions.use((sessions) => sessions.find(token))
  return id === null ? yield* new NotSignedIn() : { id }
}))
```

A resolver can then use `Viewer`, and the option `services` gives it to each request:

```ts
// route.ts
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import * as GqlHttp from "@nkootstra/effect-graphql/http"
import { user, Users, UserType } from "./schema.ts"
import { Viewer, viewer } from "./viewer.ts"

const me = Gql.field({
  output: UserType,
  resolve: () =>
    Effect.gen(function*() {
      const { id } = yield* Viewer
      return yield* Users.use((users) => users.find(id))
    }),
  errors: () => ({ message: "You cannot see this user" })
})

const api = Gql.schema({ query: { me, user } })

export const route = GqlHttp.route(api, { path: "/graphql", services: viewer })
```

Serve `route` in the place of `GqlHttp.route(...)` in the `server.ts` of the README, and add a layer for `Sessions` to `HttpRouter.provideRequest`. [Test over HTTP](testing.md#test-over-http) has a test of this route, and [the authentication example](../examples/authentication/README.md) is a whole server with sessions.

- **When it is built:** for each operation, after everything that can refuse it and just before the first resolver. It is released when the request ends.
- **Each request has services of its own,** also when the rest of the application is built from the same layer. So nothing that a [loader](loaders.md) remembers reaches another user. To give more than one service, merge the layers: `Layer.merge(viewer, UserLoader.layer)`.
- **Services that all requests share,** such as a pool of connections, belong in `HttpRouter.provideRequest`. That builds them once, when the server starts, although its name says otherwise.
- **An error of the layer becomes the response,** as an error of any route of Effect does. Implement `HttpServerRespondable.Respondable` to choose the status, as `NotSignedIn` does. Write the `implements`: without it, TypeScript does not see when the method returns a response that is not in an Effect, and the client then waits without an answer. A defect gives an empty response with status 500.
- **A request that is refused earlier never gets there.** So someone who is not signed in can still learn from the errors which fields the schema has. If that may not happen, [authenticate in a middleware](#authenticate-before-anything-else).
- **When a client disconnects,** its resolvers are interrupted, and the finalizers of the resolvers and of this layer run. A write that has started is interrupted too, unless it uses `Effect.uninterruptible`.

## Authenticate before anything else

A middleware of the router runs before the route reads the body or the document. Here `route` is the one from [the section above](#services-of-a-request):

```ts
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { route } from "./route.ts"

// A function of your own.
declare const isSignedIn: (authorization: string | undefined) => Effect.Effect<boolean>

const signedIn = HttpRouter.middleware((handled) => Effect.gen(function*() {
  const { headers, method } = yield* HttpServerRequest.HttpServerRequest
  if (method === "OPTIONS" || (yield* isSignedIn(headers["authorization"]))) return yield* handled
  return HttpServerResponse.empty({ status: 401, headers: { connection: "close" } })
}))

const closed = route.pipe(Layer.provide(signedIn.layer))
```

Serve `closed` in the place of `route`.

- Keep the `services` layer for the viewer. The middleware runs once for each request, and that layer also runs [for each event](subscriptions.md#services-of-an-event) of a subscription.
- Let `OPTIONS` through. A browser asks with it whether [another website](#requests-from-browsers) may send the request, and it never sends the `Authorization` header along.
- Only the route adds the headers for other websites, and this 401 comes before it. So a page of one of these cannot read the 401, and only sees that the request failed.
- `connection: close` is there because nobody read [the body](#deadlines).

A limit on the number of requests of a client can be in such a middleware too. The library has none.

## Requests from browsers

A page on any website can make the browser of your user send requests to your server, with the cookies of that user. The endpoint refuses these by default:

- **A request for a page of another origin gets status 403** before it is read. The browser says where the page is from in `Sec-Fetch-Site` and `Origin`, and a page cannot change that. A subdomain is another origin too.
- **A body has to be `application/json`,** which a page cannot send to another origin before the browser has asked the server for permission. A `GET` never runs a mutation. So a mutation does not run either when an old browser sends neither header. It can then send a `GET` that runs a query, but the page cannot read the response.

Clients that are not a browser do not send these headers, and nothing changes for them. Browsers send `Sec-Fetch-Site` only to HTTPS and to `localhost`. Without it a request is judged by comparing `Origin` with `Host`, so let a proxy in front of the server keep the `Host` that the browser sent.

If your pages are on another origin, name each one:

```ts
import * as GqlHttp from "@nkootstra/effect-graphql/http"
import { api } from "./schema.ts"

const route = GqlHttp.route(api, {
  path: "/graphql",
  allowedOrigins: ["https://app.example.com"],
  allowCredentials: true
})
```

- The route then also answers the question of the browser with the headers of CORS, so do not put `HttpRouter.cors` around it.
- Write an origin as the browser does: the scheme, the host and a port that is not the usual one, without a path or a slash at the end. The server does not start when an origin is written in another way.
- Use `"*"` only for data that everyone may read. Cookies are never allowed with it, whatever `allowCredentials` says.

This does not say who the user is. Do that in [the `services` layer](#services-of-a-request), and [check in the resolver](security.md#authorization) what the user may see. A schema that a client cannot read is [not a protection](security.md#introspection) either, because names can be guessed.

## Deadlines

**An operation may take 30 seconds,** with the services of its request. Change that with `timeout`.

- After that its resolvers and batches are interrupted, their finalizers run, and the client gets `data: null` and an error that says so.
- The response waits for these finalizers, and for a write that uses `Effect.uninterruptible`.
- A mutation keeps what it wrote before, and its error says that too.
- For a shorter deadline of one resolver, use `Effect.timeout` in it.

**A body that does not arrive within that time** gets status 408, and the connection closes. It also closes when the route answers a request before it read the body, so a slow client cannot keep it. A middleware of your own that answers first has to send `connection: close` itself.

**The rest is up to the server:**

- The time for the headers of a request. Node has `headersTimeout` for that, 60 seconds by default.
- Sending the response. A client that stops reading keeps its connection and the rest of the response in memory, until a `timeout` of the Node server closes it. There is none by default.

## Other spellings of the path

The router of Effect matches more than the exact path. By default `/GRAPHQL`, `/graphql/`, `//graphql`, `/%67raphql`, `/graphql;a=b` and combinations of these reach the route of `/graphql` too. A proxy that protects `/graphql` has to protect all of these. It is safer to let the proxy refuse every path that it does not know, or to do the check in the `services` layer or a middleware around the route, which runs for each spelling.

`FindMyWay.strictConfig` makes the router refuse the ones above, for all of its routes:

```ts
import { FindMyWay, HttpRouter } from "effect/http"
import { route } from "./route.ts"

const server = HttpRouter.serve(route, { routerConfig: FindMyWay.strictConfig })
```

It is no replacement for a check behind the router. A client that writes its own request can still reach the route with `*graphql`, which does not start with a slash, or with `/graphql#a`. A parameter in the path, as in `/:tenant/graphql`, still accepts other spellings of its value.

## What a client gets

The last column says who decides that: the specification with a *must* or a *should*, or this library where the specification leaves it open.

| Request | Response | Decided by |
|---|---|---|
| `POST` with a query or a mutation as `application/json` | Runs it. 200 without errors | Must, and should for the status |
| The same, and a field fails or the operation is stopped by a limit or the deadline | 294, also when `data` is `null` | Should. 200 is an option for clients or proxies that do not know 294 |
| `GET` with a query in the parameters of the URL | As for `POST` | Library: `GET` is optional |
| A query or a mutation with an active `@defer` or `@stream`, whose `Accept` has `multipart/mixed;incrementalSpec=v0.2`, after 0.1.0-beta.0 | 200 with [the parts](defer-and-stream.md#parts-over-http), also when some have errors. Without that in `Accept`, one complete response | Library: the specification has no responses in parts |
| `HEAD` | As for `GET`, without the body. It runs the query, and nothing after the first result when that comes in parts | HTTP |
| `GET` or `HEAD` with a mutation | 405 with `Allow: POST` | Must not run. Should for the status |
| A subscription, in a schema that has these, after 0.1.0-beta.0 | 200 with [server-sent events](subscriptions.md#subscriptions-over-http). 406 when `Accept` does not allow `text/event-stream`, and 405 for `HEAD` | Library: the specification has no subscriptions |
| `OPTIONS` | 204 with `Allow`, and the headers of CORS for `allowedOrigins` | Library |
| Another method | 405 with `Allow` | Should |
| A page of another origin that is not in `allowedOrigins` | 403 | Library: a server may refuse any request |
| `Accept` allows neither `application/graphql-response+json` nor `application/json`, and also not the `text/event-stream` of a schema with subscriptions | 406 | Should. Ignoring the header is also allowed |
| No `Accept`, or an empty one | As for `application/graphql-response+json`, and for a subscription as for `text/event-stream` | Library |
| A `Content-Type` that is missing, is not `application/json`, or has another charset than UTF-8 | 415 | Should. The status for a missing one is a choice of the library |
| A body with a `Content-Encoding` | 415 | Library |
| A body over `maxBodySize` | 413 | Should |
| A body that does not arrive in time | 408 | Should |
| A body that is not UTF-8 or not JSON, or a document that has a syntax error or is over a limit for reading it | 400 | Should |
| Parameters of the wrong type, no `query`, a document that is not valid, an operation that does not exist, variables that do not fit, or an estimate over `limits.work` | 422 | Should |
| A list of requests | 422, and none of them runs | Library: the specification has no batches |
| A parameter of the URL more than once | 422 | Library |

- **The type** is `application/graphql-response+json`. A client that accepts only `application/json`, or prefers it, gets that for a response with a 2xx status. Every refusal has the first type, because only that one says that the response comes from GraphQL.
- **Caches** store no result: it has `Cache-Control: no-store`, because a cache cannot see that an answer depends on the viewer. It also has `Vary: Accept`. The response to `OPTIONS` has neither, and your services decide about their own responses. For answers that everyone may have, replace the header in a middleware around the route, and only when the status is 200.
- **Limits of the server** come before the route. Node itself answers 431 when the headers and the URL together are over 16 KiB, so use `POST` for a long query.

[Errors in clients](errors.md#errors-in-clients) says what Apollo Client, `@urql/core` and `graphql-request` do with a response that has errors.
