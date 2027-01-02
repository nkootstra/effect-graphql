# @nkootstra/effect-graphql

A type-safe GraphQL server engine built natively on [Effect](https://effect.website) v4.

**This package is a beta, and its API can still change.** It runs text queries and mutations over a schema that you declare in code. Follow progress in the [repository](https://github.com/nkootstra/effect-graphql).

## Install

The betas have the npm tag `beta`:

```sh
npm install --save-exact @nkootstra/effect-graphql@beta effect@^4.2.2
```

- **Node** 22.18 or later in the 22 line, 24.11 or later in the 24 line, or 26.
- **ES modules only.** Set `"type": "module"` in your `package.json`. There is no CommonJS build.
- **TypeScript** 5.9 or later, with `strict` and a `module` such as `NodeNext`.
- **One copy of `effect`.** It is a peer dependency, so your application and the library share it.

To check types, also install the compiler and the types of Node:

```sh
npm install --save-dev typescript @types/node
```

With this `tsconfig.json`, `npx tsc` checks the examples below, and a file can import another one as `./schema.ts`. The last two options before `noEmit` refuse what Node cannot run without a build:

```json
{
  "compilerOptions": {
    "module": "NodeNext",
    "target": "ES2023",
    "types": ["node"],
    "strict": true,
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "noEmit": true
  }
}
```

[SUPPORT.md](https://github.com/nkootstra/effect-graphql/blob/main/SUPPORT.md) has the tested versions, what is missing, and what an upgrade can change.

## Run a query

Put this in `schema.ts`:

```ts
// schema.ts
import { Context, Effect, Layer, Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"

export const User = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  email: Schema.String,
  internalNote: Schema.String
})
export type User = typeof User.Type

export class NotAllowed extends Schema.TaggedError<NotAllowed>()("NotAllowed", {}) {}

export class Unavailable extends Schema.TaggedError<Unavailable>()("Unavailable", {}) {}

export class Users extends Context.Service<Users, {
  readonly find: (id: string) => Effect.Effect<User | null, NotAllowed>
  /** The users that exist, in any order. */
  readonly findMany: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<User>, Unavailable>
  readonly rename: (id: string, name: string) => Effect.Effect<User | null, NotAllowed>
}>()("app/Users") {}

export const UserType = Gql.object("User", User, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  name: Gql.property("name", Gql.nonNull(Gql.String))
})

export const user = Gql.field({
  args: { id: Gql.nonNull(Gql.ID) },
  output: UserType,
  resolve: (_, { id }) => Users.use((users) => users.find(id)),
  errors: () => ({ message: "You cannot see this user" })
})

export const api = Gql.schema({ query: { user } })

const stored = new Map<string, User>([
  ["1", { id: "1", name: "Ada", email: "ada@example.com", internalNote: "Prefers email" }]
])

export const users = Layer.succeed(Users, {
  find: (id) => Effect.sync(() => stored.get(id) ?? null),
  findMany: (ids) => Effect.sync(() => ids.flatMap((id) => stored.get(id) ?? [])),
  rename: (id, name) =>
    Effect.sync(() => {
      const user = stored.get(id)
      if (user === undefined) return null
      const renamed = { ...user, name }
      stored.set(id, renamed)
      return renamed
    })
})
```

The query below only uses `find`. Later examples use the other methods of `Users`.

Put this in `main.ts`, next to it:

```ts
// main.ts
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { api, users } from "./schema.ts"

const program = Effect.gen(function*() {
  // Compile once, when the application starts.
  const compiled = yield* Gql.compile(api)
  return yield* Gql.execute(compiled, {
    document: "query ($id: ID!) { user(id: $id) { name } }",
    variables: { id: "1" }
  })
})

const result = await Effect.runPromise(program.pipe(Effect.provide(users)))
console.log(JSON.stringify(result))
```

This prints:

```json
{"data":{"user":{"name":"Ada"}}}
```

Run it with `node main.ts`. Node removes the types itself, and does not check them.

Each example on this page is a file of its own. One that others import has its name in the first line, such as `// schema.ts` above. An example imports everything that it uses. A function that you have to write yourself is only declared, with `declare const`, unless the example runs.

`execute` never fails. A document that is not valid, an operation that does not exist or a variable that does not fit gives a result with `errors` and without `data`, and then no resolver runs. An error in a resolver gives `errors` next to the `data` of the other fields. Interrupting `execute` interrupts its resolvers.

A fiber that a resolver starts with `Effect.forkChild` and does not wait for is interrupted, and has ended when `execute` returns or a subscription gives the result of the event. To let work go on after the response, [start it in a scope of your application](#work-that-goes-on-after-the-response).

To answer requests of clients, [serve it over HTTP](#serve-it-over-http). The repository has [an example](https://github.com/nkootstra/effect-graphql/tree/main/examples/http) of a server that you can run.

## What a document can use

| Supported | Not supported yet |
|---|---|
| Queries and mutations with names, more than one operation in a document, aliases | Subscriptions over WebSocket |
| [Subscriptions](#subscriptions), after 0.1.0-beta.0, in your own process or as server-sent events | |
| Arguments with literals, lists, input objects and variables, and defaults of all of these | |
| Objects, interfaces, unions, lists, enums, the five built-in scalars and your own | |
| Merging of fields with the same response key, fragments, and `__typename` | |
| `@skip`, `@include`, and directives of your own | |
| [`@defer` and `@stream`](#defer-and-stream), with a response in parts, experimental and after 0.1.0-beta.0 | |
| Introspection with `__schema` and `__type` | |

The whole document is checked before anything runs.

To check a document early or run it more than once, use `prepare`. It fails with an `InvalidRequestError`, which has the errors for the client and the `phase` that found them:

```ts
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { api } from "./schema.ts"

const program = Effect.gen(function*() {
  const compiled = yield* Gql.compile(api)
  const operation = yield* Gql.prepare(compiled, { document: "query ($id: ID!) { user(id: $id) { name } }" })
  return yield* Gql.execute(compiled, { operation, variables: { id: "1" } })
})
```

In 0.1.0-beta.0 the document is the second argument itself, and the name of the operation the third. After that version, `prepare` takes an object with `document` and `operationName`.

After 0.1.0-beta.0, `operation.type` says whether it is a `"query"`, a `"mutation"` or a `"subscription"`. The first two are for `execute`, and the last one is for [`subscribe`](#subscriptions). `operation.name` is its name, and is absent when it has none. The client chooses that name, so it proves nothing about what the operation does or who sends it.

## Limits

`compile` takes options for what one request may cost. These are the defaults:

```ts
import * as Gql from "@nkootstra/effect-graphql"
import { api } from "./schema.ts"

const compile = Gql.compile(api, {
  concurrency: 16, // resolvers of one request that run at the same time
  limits: {
    bytes: 131_072, // of the document, in UTF-8
    tokens: 10_000,
    depth: 64, // of selection sets, lists and input objects inside each other with fragments in place, and inside each variable without what your own scalars contain; at most 256
    selections: 10_000, // of all operations, and of the fragments and variables that these use, counting those of a fragment again for each place in the document that uses it
    inputs: 1_000_000, // values in the arguments of a request, counted again for each object that a field is read from, and for each copy of a default
    work: 100_000, // fields and items of lists in the response, see below
    listSize: 10, // items that a list is expected to have before the request runs
    errors: 100 // that a response reports about the document or its variables, before it says that there are more
  }
})
```

Inside `__schema` and `__type`, a query can select at most two lists inside each other, such as the arguments of the fields of a type. `types` and `directives` do not count. The usual tools need no more, and the types refer to each other in circles, so each list more could multiply the response.

A field reads its arguments again for each object, so that a resolver that changes them changes nothing else. A short query can write a long list for a field of very many objects, and `inputs` limits that. The default of a variable, the defaults inside a variable and the brackets that it leaves out count too. Variables that need more than the limit allows are an error of the request, before any resolver runs. After that, an argument for which the request has too few values left is an error of its field. The values that the query writes are counted before any resolver receives them, and a default is counted before it is copied. Validation reads each value of the document once before that, which does not count. A text, a number or a name counts once more for each 1,000 characters. A variable that is the whole argument is read once and then counts as one for each object, so send a long value as a variable. The message names the limit and not the value. Fields run at the same time, so the order in which resolvers finish can decide which fields fail.

Fields with the same key are compared again for each object type that they can be on. A document may need ten times `selections` of these comparisons. A valid one can go over that when it has fragments on many types, together with very many selections of the interface or with more such fragments inside each other.

### Work

A small query can ask for very much, because lists inside lists multiply. `work` limits that. Each field of an object counts as one and each item of a list as one, and both count once more for each 100 characters of the key or the text. The library checks it twice:

- **Before anything runs, by an estimate.** It takes `listSize` items for each list, after the variables decide what `@skip` and `@include` leave out. So `{ users { name } }` counts as 21: `users`, 10 items and 10 names. Fields that merge and fragments for different types all count, so the estimate can be too high for these. A fragment, and a selection that is left out, count as one. A request over the limit gives `errors` without `data`, and no resolver has run.
- **While it runs, by what resolvers return.** This also counts the values inside your own scalars, where a text counts once more for each 1,000 characters, and an error with its path, the places of its field and its code. For the first object of each type in a place, it counts the selections that the library reads there, if these are more than the fields. The estimate knows nothing of errors, long texts and objects or lists inside your own scalars. A response without these, and with lists of at most `listSize` items, never needs more than the estimate. A request that goes over the limit is stopped. The resolvers that still run are interrupted, and the client gets `data: null` and an error that says so.

A mutation that is stopped has done the writes that ended before that, and nothing undoes them. Its error says that too. The write that runs is interrupted, unless it uses `Effect.uninterruptible`.

Set `listSize` to what your lists usually have at most, and `work` to what your largest real query needs. The query that tools such as GraphiQL send to read the schema has an estimate of about 56,000, and really needs about 12 for each field of your schema, 10 more for each argument, and up to 5 more for each list or `nonNull` around a type. Raise `work` for a schema with more than a few thousand fields. To turn the limit off for clients that you trust, use `Number.MAX_SAFE_INTEGER`.

**A query of less than 1,000 characters can start almost 100,000 resolvers.** A field with a resolver costs as much `work` as a property, so 98 aliases of one such field below a list of 1,000 objects fit in the default. Set `listSize` to what your lists really have, which refuses such a query before it runs, and read from your backend with a [loader](#batching), which asks once for each key.

The limits do not cover what your resolvers do, or the size of the variables before `execute` gets them. Limit the size of a request before you read it.

**Do not change a variable: copy it first.** All fields that use the same variable get the same value, so its arrays and plain objects are frozen. A resolver that changes one fails with a `TypeError`, which the client sees as a masked error. The `literal` function of a scalar also gets frozen variables. Code that is not in strict mode gets no error when it sets a property, and nothing changes then. Use `ids.toSorted()` instead of `ids.sort()`, and `{ ...filter, ids }` instead of a new value for `filter.ids`. An instance of a class that a codec made is not frozen, so do not change it. In 0.1.0-beta.0 nothing of a variable is frozen, and a change reaches the other fields.

A request gives others a turn while it runs, and stops at an interruption, so a deadline with `Effect.timeout` works. That happens between two fields: not inside a resolver that is synchronous, and not while the arguments of one field are read, with the [codecs](#enums-and-your-own-scalars) of your scalars. A large request is therefore not synchronous, also when all its resolvers are: `Effect.runSync` works for small ones only. Lists of an interface or a union cost the most, because selections for one of the types make the library plan again for each combination of types. A request keeps at most 50,000 selections of these plans, or one that is larger, drops the oldest and plans them again when it needs them. The objects that are not finished use at most as many at each depth. Others wait, so such a query can run fewer resolvers at once than `concurrency` allows.

## Serve it over HTTP

`@nkootstra/effect-graphql/http` adds an endpoint to the `HttpRouter` of Effect. It follows the September 2026 edition of [GraphQL over HTTP](https://http-spec.graphql.org/September2026/). You choose the server and the runtime. The main import loads nothing for HTTP.

To serve [the first example](#run-a-query), install the server of Effect for Node, in the version of your `effect`. It needs Node 22.19 or later in the 22 line:

```sh
npm install --save-exact @effect/platform-node@^4.2.2
```

Put this in `server.ts`, next to `schema.ts`:

```ts
// server.ts
import * as GqlHttp from "@nkootstra/effect-graphql/http"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { createServer } from "node:http"
import { api, users } from "./schema.ts"

const server = GqlHttp.route(api, { path: "/graphql" }).pipe(
  HttpRouter.provideRequest(users),
  (route) => HttpRouter.serve(route),
  Layer.provide(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 4000 }))
)

NodeRuntime.runMain(Layer.launch(server))
```

Start the server with `node server.ts`, and send it a query from another terminal:

```sh
curl http://127.0.0.1:4000/graphql -H 'Content-Type: application/json' -d '{"query":"{ user(id: 1) { name } }"}'
```

```json
{"data":{"user":{"name":"Ada"}}}
```

`route` takes the options of `compile`, with the same defaults, and these:

| Option | Default | What it does |
|---|---|---|
| `path` | | The path of the endpoint |
| `services` | None | A layer with the services of one request, such as the viewer and the loaders. Its name is `request` in 0.1.0-beta.0 |
| `maxBodySize` | 256 KiB | The largest body. The bytes are counted while they arrive, whatever `Content-Length` says, and nothing of a larger body is parsed |
| `timeout` | 30 seconds | How long the body may take to arrive, and then how long the operation may run, with [all its parts](#parts-over-http) |
| `keepAlive` | 15 seconds | How often [a subscription](#subscriptions-over-http) sends a line that says nothing, so that no proxy closes the connection. After 0.1.0-beta.0 |
| `maxSubscriptionDuration` | None | How long a subscription may stay open. After 0.1.0-beta.0 |
| `allowedOrigins` | None | The [other websites](#requests-from-browsers) that may use the endpoint, or `"*"` for all of them |
| `allowCredentials` | `false` | Whether these websites may send the cookies of the user |
| `partialSuccessStatus` | 294 | The status of a response with `data` and `errors`. The other choice is 200 |

### Services of a request

The `services` layer is built for each operation, after everything that can refuse it and just before the first resolver. It is released when the request ends. It can use the `HttpServerRequest`. Here `loader.ts` is the one from [Batching](#batching), and `mutations.ts` the one from [Mutations](#mutations):

```ts
// route.ts
import { Context, Effect, Layer } from "effect"
import { HttpServerRequest } from "effect/http"
import * as GqlHttp from "@nkootstra/effect-graphql/http"
import { UserLoader } from "./loader.ts"
import { api } from "./mutations.ts"
import type { NotAllowed } from "./schema.ts"

export class Viewer extends Context.Service<Viewer, { readonly id: string }>()("app/Viewer") {}

// A function of your own.
declare const authenticate: (authorization: string | undefined) => Effect.Effect<{ readonly id: string }, NotAllowed>

export const viewer = Layer.effect(Viewer, Effect.gen(function*() {
  const { headers } = yield* HttpServerRequest.HttpServerRequest
  return yield* authenticate(headers["authorization"])
}))

export const route = GqlHttp.route(api, { path: "/graphql", services: Layer.merge(viewer, UserLoader.layer) })
```

- Each request has services of its own, also when the rest of the application is built from the same layer. So nothing that a loader remembers reaches another user. Services that all requests share, such as a pool of connections, belong in `HttpRouter.provideRequest`. That builds them once, when the server starts, although its name says otherwise.
- An error of the layer becomes the response, as an error of any route of Effect does. Give it a `HttpServerRespondable` to choose the status, such as 401. A request that is refused earlier never gets there, so someone who is not signed in can still learn from the errors which fields the schema has. If that may not happen, [authenticate in a middleware](#authenticate-before-anything-else) around the route. A defect gives an empty response with status 500.
- When a client disconnects, its resolvers are interrupted, and the finalizers of the resolvers and of this layer run. A write that has started is interrupted too, unless it uses `Effect.uninterruptible`.

### Authenticate before anything else

A middleware of the router runs before the route reads the body or the document. Here `route` is the one from the block above:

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

- Keep the `services` layer for the viewer. The middleware runs once for each request, and that layer also runs [for each event](#services-of-an-event) of a subscription.
- Let `OPTIONS` through. A browser asks with it whether [another website](#requests-from-browsers) may send the request, and it never sends the `Authorization` header along.
- Only the route adds the headers for other websites, and this 401 comes before it. So a page of one of these cannot read the 401, and only sees that the request failed.
- `connection: close` is there because nobody read [the body](#deadlines).

A limit on the number of requests of a client can be in such a middleware too. The library has none.

### Other spellings of the path

The router of Effect matches more than the exact path. By default `/GRAPHQL`, `/graphql/`, `//graphql`, `/%67raphql`, `/graphql;a=b` and combinations of these reach the route of `/graphql` too. A proxy that protects `/graphql` has to protect all of these. It is safer to let the proxy refuse every path that it does not know, or to do the check in the `services` layer or a middleware around the route, which runs for each spelling.

`FindMyWay.strictConfig` makes the router refuse the ones above, for all of its routes:

```ts
import { FindMyWay, HttpRouter } from "effect/http"
import { route } from "./route.ts"

const server = HttpRouter.serve(route, { routerConfig: FindMyWay.strictConfig })
```

It is no replacement for a check behind the router. A client that writes its own request can still reach the route with `*graphql`, which does not start with a slash, or with `/graphql#a`. A parameter in the path, as in `/:tenant/graphql`, still accepts other spellings of its value.

### Requests from browsers

A page on any website can make the browser of your user send requests to your server, with the cookies of that user. The endpoint refuses these by default:

- A request for a page of another origin gets status 403 before it is read. The browser says where the page is from in `Sec-Fetch-Site` and `Origin`, and a page cannot change that. A subdomain is another origin too.
- A body has to be `application/json`, which a page cannot send to another origin before the browser has asked the server for permission. A `GET` never runs a mutation. So a mutation does not run either when an old browser sends neither header. It can then send a `GET` that runs a query, but the page cannot read the response.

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

The route then also answers the question of the browser with the headers of CORS, so do not put `HttpRouter.cors` around it. Write an origin as the browser does: the scheme, the host and a port that is not the usual one, without a path or a slash at the end. The server does not start when an origin is written in another way. Use `"*"` only for data that everyone may read. Cookies are never allowed with it, whatever `allowCredentials` says.

This does not say who the user is. Do that in the `services` layer, and [check in the resolver](#authorization) what the user may see. A schema that a client cannot read is [not a protection](#introspection) either, because names can be guessed.

### Deadlines

The operation, with the services of its request, may take 30 seconds. After that its resolvers and batches are interrupted, their finalizers run, and the client gets `data: null` and an error that says so. The response waits for these finalizers, and for a write that uses `Effect.uninterruptible`. A mutation keeps what it wrote before, and its error says that too. For a shorter deadline of one resolver, use `Effect.timeout` in it.

A body that does not arrive within that time gets status 408, and the connection closes. It also closes when the route answers a request before it read the body, so a slow client cannot keep it. A middleware of your own that answers first has to send `connection: close` itself. The time for the headers of a request is up to the server. Node has `headersTimeout` for that, 60 seconds by default. Sending the response is up to the server too: a client that stops reading keeps its connection and the rest of the response in memory, until a `timeout` of the Node server closes it. There is none by default.

### What a client gets

The last column says who decides that: the specification with a *must* or a *should*, or this library where the specification leaves it open.

| Request | Response | Decided by |
|---|---|---|
| `POST` with a query or a mutation as `application/json` | Runs it. 200 without errors | Must, and should for the status |
| The same, and a field fails or the operation is stopped by a limit or the deadline | 294, also when `data` is `null` | Should. 200 is an option for clients or proxies that do not know 294 |
| `GET` with a query in the parameters of the URL | As for `POST` | Library: `GET` is optional |
| A query or a mutation with an active `@defer` or `@stream`, whose `Accept` has `multipart/mixed;incrementalSpec=v0.2`, after 0.1.0-beta.0 | 200 with [the parts](#parts-over-http), also when some have errors. Without that in `Accept`, one complete response | Library: the specification has no responses in parts |
| `HEAD` | As for `GET`, without the body. It runs the query, and nothing after the first result when that comes in parts | HTTP |
| `GET` or `HEAD` with a mutation | 405 with `Allow: POST` | Must not run. Should for the status |
| A subscription, in a schema that has these, after 0.1.0-beta.0 | 200 with [server-sent events](#subscriptions-over-http). 406 when `Accept` does not allow `text/event-stream`, and 405 for `HEAD` | Library: the specification has no subscriptions |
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

### Errors in clients

A client decides itself what your code gets when a response has errors. These did the same with the status 294 as with 200:

| Client | `data` and `errors`, 294 | A refused request, 422 |
|---|---|---|
| Apollo Client 4.3.12, `errorPolicy: "none"`, its default | Rejects. The data is in `error.data` | Rejects with the errors |
| The same, `"all"` | Gives both | Gives the errors |
| The same, `"ignore"` | Gives the data and hides the errors | Gives neither data nor an error |
| `@urql/core` 6.0.4 | Gives both | Gives the errors |
| `graphql-request` 7.4.0, `errorPolicy: "none"`, its default | Throws. The data is in `error.response.data` | Throws |
| The same, `"all"` | `rawRequest` gives both | Throws |
| The same, `"ignore"` | Gives the data and hides the errors | Throws |

- **To show partial data,** choose `"all"` in Apollo Client and `graphql-request`. The path of each error says which null it explains.
- **`partialSuccessStatus: 200`** is for other clients and for proxies that treat 294 as a failure. It changes nothing for these three.
- **`@urql/core` sends queries with `GET`** by default, so their variables are in the URL. Set `preferGetMethod: false` to keep them out of it. [Hiding them](#observe-requests) is only for your traces, and not for the logs of a proxy.

These are results of `client.query` in the first two, and of `request` and `rawRequest` in the last one, with the `fetch` of Node 22. The hook `useQuery` of Apollo Client gives the error in its result instead.

## Observe requests

The library uses the spans, metrics and logs of Effect. Your application chooses the exporter, for example `OtlpTracer` and `OtlpMetrics` of `effect/observability`. Without one, nothing leaves the process.

| Span | What it covers |
|---|---|
| `GraphQL.compile` | Compiling a schema |
| `GraphQL.prepare` | Parsing and checking a document |
| `GraphQL.operation` | Running an operation, also with [all its parts](#defer-and-stream), with the attributes `graphql.operation.type`, `graphql.operation.outcome` and, if the client gave one, `graphql.operation.name` |
| `GraphQL.execute` | All of `Gql.execute`, around the two before |
| `GraphQL.subscribe` | Starting a subscription. It ends when the stream is there, and each event then has a `GraphQL.operation`. After 0.1.0-beta.0 |

A field has no span of its own, because a response can have thousands of them. Give your services spans with `Effect.fn`, and these show up below the operation.

| Metric | Labels | What it says |
|---|---|---|
| `graphql_operation_duration` | `type`, `outcome` | How long operations took, in milliseconds, and how many ran |
| `graphql_requests_refused` | `reason` | Documents and variables that the library refused before a resolver ran. `Gql.prepare` counts too, when you call it yourself |
| `graphql_batch_size` | | How many requests a loader gave to its resolver together |
| `graphql_subscriptions_open` | | How many subscriptions are open now, as a gauge. After 0.1.0-beta.0 |
| `graphql_subscription_duration` | `outcome` | How long subscriptions were open, in milliseconds, and how many ended. After 0.1.0-beta.0 |

- `type` is `query`, `mutation` or, after 0.1.0-beta.0, `subscription`. An operation of the last one is one event.
- `outcome` of an operation is `success`, `partial` (data with errors), `failed` (no data left), `stopped` (by `limits.work`), `interrupted` (by a client that left, or a deadline) or `defect`.
- **An operation with parts** is counted once, with the outcome of all parts together: `partial` when one of them has an error, `stopped` when `limits.work` ended it, and `interrupted` when the `timeout` did. Its span and its duration last until the last part is ready. They include the time in which the client has not taken an earlier result, because nothing new starts then. So a slow client makes them longer, up to the `timeout`. The time for the last part, and for a response without parts, is not in them. For `HEAD` only the first result runs, so the outcome is that of the first result.
- `outcome` of a subscription is `complete` (its source ended), `failed` (its source or its services failed), `interrupted` (its client left or did not read, or its longest duration was over) or `defect` (the services of an event died). A source that dies is `failed`, because its stream then fails with a `SubscriptionError`. When you run the stream yourself, how you end it counts too: `interrupted` when you take no more results, and `failed` or `defect` when what you do with a result fails or dies. The operations of the events have their own outcomes.
- `reason` is `parse`, `validate`, `select`, `variables`, `work` or, after 0.1.0-beta.0, `operation` for one of a type that does not run there: a subscription for `execute`, and a query or a mutation for `subscribe`. What the HTTP route refuses for another reason, such as the origin or the method, is not in it. The span of the request has its status.

No label has a text of the client, not even the name of an operation. A metric keeps every combination of its labels, so a client could fill the memory with those. Spans do have such text: the name of the operation, and in a `GraphQL.prepare` that failed the errors for the client, which name parts of its document.

When a resolver fails with something that the client may not see, the log has its cause and the annotation `graphql.field`, such as `User.name`. A cause can have personal data in it, so protect the log as you protect the data. Each field that fails has its own entry, so when a service is away, one short query on a long list can write megabytes. Limit that in your logger, or where the log goes.

**Over HTTP, GET requests have the document and the variables in their URL.** The span that Effect makes for each request records that URL, and so do most proxies. Hide these parameters around the server:

```ts
import { Layer } from "effect"
import { HttpRouter, UrlParams } from "effect/http"
import { route } from "./route.ts"

const redacted = Layer.succeed(UrlParams.CurrentRedactedNames, ["query", "variables", "extensions"])

const server = HttpRouter.serve(route).pipe(Layer.provide(redacted))
```

This replaces the default list of Effect, which has the signatures of a few cloud services. Add these names again if your URLs have them.

## Mutations

A mutation is a field like any other, below `mutation`. This one adds to [the first example](#run-a-query):

```ts
// mutations.ts
import * as Gql from "@nkootstra/effect-graphql"
import { user, Users, UserType } from "./schema.ts"

export const renameUser = Gql.field({
  args: { id: Gql.nonNull(Gql.ID), name: Gql.nonNull(Gql.String) },
  output: UserType,
  resolve: (_, { id, name }) => Users.use((users) => users.rename(id, name)),
  errors: () => ({ message: "You cannot rename this user" })
})

export const api = Gql.schema({ query: { user }, mutation: { renameUser } })
```

The root fields of a mutation run one after the other, in the order of the document. A root field is complete when everything that the client selects below it is, and only then the next one starts. The fields below it run at the same time, like those of a query, so write in the root fields only.

- A root field that fails where null is allowed gives an error, and the next one runs.
- A root field that fails where null is not allowed makes all of `data` null, and the later ones do not start.
- Interrupting `execute` interrupts the root field that runs, and the later ones do not start.

**Nothing undoes the writes of the root fields that ran before.** The library has no transactions: two root fields are two writes, also in one document. When writes belong together, make them one root field, and use a transaction of your database inside its resolver. An interruption, such as a deadline or a client that disconnects, can stop a resolver between two effects. Wrap what has to end in `Effect.uninterruptible`.

A document can have a query and a mutation, and `operationName` picks one. The library runs either of them, so a server of your own that accepts `GET` requests has to refuse mutations there, with the `type` that a [prepared operation](#what-a-document-can-use) has after 0.1.0-beta.0. The [HTTP route](#serve-it-over-http) does that.

### Work that goes on after the response

Work that a resolver starts with `Effect.forkChild`, such as sending a mail, does not outlive the operation. In a mutation it is interrupted at the latest when its root field is complete, before the next one starts. Work that is uninterruptible is waited for.

This is new after 0.1.0-beta.0 for the resolvers of the root fields of a mutation. In that version such work went on until the fiber that called `execute` ended, which in the [HTTP route](#serve-it-over-http) was the end of the operation. A change that such a resolver makes with `Effect.updateServiceScoped` or `Effect.annotateLogsScoped` also no longer reaches the root fields after it.

Wait for the work in the resolver when the client has to know that it is done. Otherwise start it with `Effect.forkIn`, in a scope that lives as long as your application. A service can take the scope of its layer:

```ts
import { Context, Effect, Layer } from "effect"

class Mailer extends Context.Service<Mailer, {
  readonly send: (to: string) => Effect.Effect<void>
}>()("app/Mailer") {}

// A function of your own.
declare const deliver: (to: string) => Effect.Effect<void>

const MailerLive = Layer.effect(Mailer, Effect.gen(function*() {
  const scope = yield* Effect.scope
  return { send: (to: string) => Effect.asVoid(Effect.forkIn(deliver(to), scope)) }
}))
```

Provide this layer to the application, and not as the layer of a request or an event: the scope of that one closes with the operation, which interrupts the work too. Nobody sees a failure of such work, so log it there.

## Batching

A list of posts that each load their author asks the backend once for each post. With a loader, the fields ask together. It is a `Cache` of Effect in front of a `RequestResolver` of Effect. It uses `findMany` of the `Users` in [the first example](#run-a-query):

```ts
// loader.ts
import { Cache, Context, Effect, Exit, Layer, Request, RequestResolver, Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { type Unavailable, type User, Users, UserType } from "./schema.ts"

export class GetUser extends Request.TaggedClass("GetUser")<{ readonly id: string }, User | null, Unavailable> {}

const makeUserLoader = Effect.gen(function*() {
  const users = yield* Users
  return yield* Gql.loader(RequestResolver.make<GetUser>((entries) =>
    Effect.gen(function*() {
      const rows = yield* users.findMany(entries.map(({ request }) => request.id))
      const byId = new Map(rows.map((row) => [row.id, row]))
      for (const entry of entries) entry.completeUnsafe(Exit.succeed(byId.get(entry.request.id) ?? null))
    })
  ))
})

export class UserLoader extends Context.Service<UserLoader, Cache.Cache<GetUser, User | null, Unavailable>>()("app/UserLoader") {
  static readonly layer = Layer.effect(UserLoader, makeUserLoader)
}

const Post = Schema.Struct({ title: Schema.String, authorId: Schema.String })

export const PostType = Gql.object("Post", Post, {
  title: Gql.property("title", Gql.nonNull(Gql.String)),
  author: Gql.field({
    output: UserType,
    resolve: (post) => UserLoader.use((loader) => Cache.get(loader, new GetUser({ id: post.authorId }))),
    errors: () => ({ message: "The author is not available" })
  })
})

/** Runs each operation with a loader of its own. */
export const withLoader = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
  Effect.provideServiceEffect(operation, UserLoader, makeUserLoader)
```

Complete each request by its key, as above, and not by its position: a backend can return rows in another order, or leave some out. `Exit.fail` gives one request an error, and the others keep their result. When the whole resolver fails, all requests that have no result yet get that error. Each field has its own error, with its own path.

**Make a loader for each operation.** It answers from memory without asking who wants to know, so one that two users share gives the data of one to the other. `Effect.provideServiceEffect` around `execute`, as in `withLoader`, makes a new one each time, and so does the [`services` layer](#services-of-a-request) of the HTTP route. `Layer` does not when an outer layer has built the same one before, so do not put a loader in the layer of your application. Neither does `Effect.cached(makeUserLoader)`, which makes one loader and gives it to all operations. The `RequestResolver` can be shared, because each loader keeps its own batches. One that remembers results itself, such as that of `RequestResolver.withCache`, also shares those between all operations.

### When a batch forms

Fields that run at the same time and ask for a key before the resolver starts are in one batch. That is the next turn of the scheduler, and no timer is involved. The parts of a batch do not have to be in one list, or at one level of the query.

- **`concurrency` limits how many fields wait together.** A field counts as running while it waits for its batch, so with the default of 16 a list of 50 posts that each need one key takes four reads, of 16, 16, 16 and 2 keys. With a `concurrency` of 1, each of these reads has one key. Raise it to get larger batches, but remember that it also limits all other resolvers. There is no value for "no limit"; use a large number.
- **A key is read once.** Fields that ask for a key that the loader has, or is reading, get the same result. That holds for a failure too.
- **A resolver can ask for more than one key,** for example with `Effect.forEach` and its option `concurrency: "unbounded"`. All of them are in the batch, whatever the `concurrency` of the schema is.
- **A resolver that does something else first comes later,** and is then in another batch.
- **Large requests take turns.** After about 1,000 objects and selections a request lets others run, and what comes after that is in another batch. With one field below each item of a list and a very high `concurrency`, a batch has at most 500 keys. The values in the arguments of a field also count, except for the first 10, so long lists in them make the batches below smaller. Those 10 may not be free after a value for a scalar whose codec waits for something. With two lists of 3 numbers after such a value, or as defaults, 150 keys came in two batches instead of one. Send the whole argument as a variable to avoid this, because a variable is decoded once.

None of these is a maximum that a backend can rely on. `RequestResolver.batchN` sets one. `RequestResolver.makeGrouped` splits them by a key.

When nothing waits for a batch any more, because its operation is interrupted or a failure made its fields useless, the loader interrupts it. That is what it adds to `RequestResolver.asCache`, where the batch goes on. `RequestResolver.withCache` is not a replacement: it remembers for all operations together, and cannot forget one key after a write. The interrupted operation ends after the batch has cleaned up, so a read that is `Effect.uninterruptible` holds it up.

That can also end the work that a resolver does after its answers, such as a write to a cache of its own. When one of the fields has left the batch, the batch is interrupted as soon as it has answered the others, because the library cannot know whether the rest is for the field that left. Do such work before the last `completeUnsafe`, or wrap it with the answers in `Effect.uninterruptible`.

There is one exception. When a second lookup, mostly of another operation, has waited for a read of the first one, through a resolver that both use and that `RequestResolver.withCache` made, Effect lets that read go on until the backend answers, also when nothing waits for it any more. Such an operation does not wait for the read when it is interrupted. Give the backend a deadline of its own there, with `Effect.timeout` inside the resolver, and turn its error into one of the request. `withCache` remembers failures too, so later operations also get that error, until the key is dropped for others.

### After a write

A loader keeps what it has read until the operation ends. The root fields of a mutation share it, so a field that writes has to say what changed:

```ts
import { Cache, Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { GetUser, UserLoader } from "./loader.ts"
import { Users, UserType } from "./schema.ts"

const renameUser = Gql.field({
  args: { id: Gql.nonNull(Gql.ID), name: Gql.nonNull(Gql.String) },
  output: UserType,
  resolve: (_, { id, name }) =>
    Effect.gen(function*() {
      yield* Users.use((users) => users.rename(id, name))
      const loader = yield* UserLoader
      yield* Cache.invalidate(loader, new GetUser({ id }))
      return yield* Cache.get(loader, new GetUser({ id }))
    }),
  errors: () => ({ message: "You cannot rename this user" })
})
```

The next field that asks for the user reads it again, and the other users stay in memory. `Cache.refresh` reads it at once, and `Cache.invalidateAll` forgets everything. Do this for each loader that has something of the row, also one that finds it by another key or that keeps a list of them.

## Authorization

The library has no rules of its own for who may see what. A resolver asks a service of the request, and fails when the answer is no. This `Viewer` is the one from [Services of a request](#services-of-a-request):

```ts
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { Viewer } from "./route.ts"
import { NotAllowed, type User } from "./schema.ts"

const onlyFor = (id: string) =>
  Viewer.use((viewer) => viewer.id === id ? Effect.void : Effect.fail(new NotAllowed()))

// A field of the type `User`.
const email = Gql.field({
  output: Gql.String,
  resolve: (user: User) => Effect.as(onlyFor(user.id), user.email),
  errors: () => ({ message: "Users can only see their own email address" })
})
```

A denied field is an ordinary error of that field: it has the message of `errors` and its own path, and the other fields keep their data. `Viewer` is part of the type of the schema, so the effect of `execute` needs it, and TypeScript refuses to run that before you provide it. The HTTP route takes it from [the `services` layer](#services-of-a-request). Without HTTP, put `Effect.provideService(Viewer, { id: "1" })` around `execute`.

- **Put the check before the work.** What comes after it in the resolver does not run for a field that is denied. A write that is denied writes nothing.
- **Make the field nullable.** Without that, one denied field makes the object that it is in null, and also what that is in, up to the first place where null is allowed.
- **Choose what the message gives away.** An error says that there is something to see. Return null, as for something that does not exist, when that is already too much.
- **Check each field that needs it.** A check on a root field does not hold for another field that returns the same object, and `Gql.property` has no check at all. Introspection shows all fields to everyone, unless you [turn it off](#introspection), and even then their names can be guessed.

### What may be in one batch

A loader answers a field from memory, so a check inside its resolver does not run again for the next field. Check in the field, before `Cache.get`, or put everything that the answer depends on in the request. Two requests are the same only when all their fields are equal:

```ts
import { type Effect, Request, RequestResolver } from "effect"
import type { NotAllowed } from "./schema.ts"

interface Invoice {
  readonly id: string
  readonly total: number
}

class GetInvoice extends Request.TaggedClass("GetInvoice")<{
  readonly tenant: string
  readonly viewer: string
  readonly columns: string
  readonly id: string
}, Invoice | null, NotAllowed> {}

// A function of your own, which completes each entry.
declare const readInvoices: (
  entries: ReadonlyArray<Request.Entry<GetInvoice>>,
  shared: { readonly tenant: string; readonly viewer: string; readonly columns: string }
) => Effect.Effect<void>

const invoices = RequestResolver.makeGrouped({
  key: ({ request: { columns, tenant, viewer } }: Request.Entry<GetInvoice>) => ({ columns, tenant, viewer }),
  resolver: (entries, { columns, tenant, viewer }) => readInvoices(entries, { columns, tenant, viewer })
})
```

`makeGrouped` starts one batch for each key, so a read never mixes tenants, viewers or sets of columns. A resolver can deny one request of a batch with `Exit.fail(new NotAllowed())`, and the others keep their result.

With a loader for each operation and a resolver that remembers nothing, operations share no batch and no result, whatever is in the request. The fields above are then only for one operation that reads for more than one tenant, viewer or set of columns. They are necessary when something behind the loader is shared and remembers results, such as `RequestResolver.withCache` or a cache of your own.

## Subscriptions

These exist in the version after 0.1.0-beta.0. A root field of a subscription is made with `Gql.subscription`. Its `subscribe` returns a `Stream` of Effect with the events, and its `resolve` runs for each event:

```ts
// subscription.ts
import { Context, Effect, PubSub, Result, Schema, Stream } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { user } from "./schema.ts"

const Message = Schema.Struct({ room: Schema.String, text: Schema.String })
const MessageType = Gql.object("Message", Message, { text: Gql.property("text", Gql.nonNull(Gql.String)) })

export class Messages extends Context.Service<Messages, PubSub.PubSub<typeof Message.Type>>()("app/Messages") {}

export const api = Gql.schema({
  query: { user },
  subscription: {
    messageAdded: Gql.subscription({
      args: { room: Gql.nonNull(Gql.ID) },
      output: MessageType,
      subscribe: (args) =>
        Effect.gen(function*() {
          const events = yield* PubSub.subscribe(yield* Messages)
          return Stream.fromSubscription(events).pipe(Stream.filter(({ room }) => room === args.room))
        }),
      resolve: (message) => Effect.succeed(message)
    })
  }
})

export const program = Effect.gen(function*() {
  const compiled = yield* Gql.compile(api)
  const started = yield* Gql.subscribe(compiled, { document: `subscription { messageAdded(room: "1") { text } }` })
  if (Result.isFailure(started)) return yield* Effect.log(started.failure)
  yield* Stream.runForEach(started.success, (result) => Effect.log(result))
}).pipe(Effect.scoped)
```

`subscribe` needs a `Scope`, and its success is a `Result`:

- **A failure** is the response for a client whose subscription does not start: the document is not valid, a variable does not fit, or the source cannot be created.
- **A success** is a stream with one result for each event. Nothing of the source is missed in between, because it exists before `subscribe` returns.

Each event runs as an operation of its own, with its own limits, errors and services. The variables are decoded once, when the subscription starts. All events share them, so [copy one before you change it](#work). An error in a resolver is in the result of that event, with `data` as for a query, and the next event still comes.

| How it ends | What the stream does | What clients may learn |
|---|---|---|
| The source ends | It ends | |
| The source fails | It fails with a `SubscriptionError`, after the results that came before | `errors` of that error, which your policy or `mask` made |
| You take no more results, or interrupt it | It stops, and so does the event that runs | |
| The scope closes | It is interrupted, and so is the event that runs | |

In each case the source is released once, after the event that runs. The stream runs once, and only while the scope is open. Closing the scope waits for the event that runs, so a resolver or a layer of the event may not close it and wait for that: the two would wait for each other forever. To end the subscription from there, let the layer in `services` fail. To subscribe again, call `subscribe` again.

**A slow consumer slows down the source.** The library asks for the next event when you take the next result, and keeps none in between. Some sources cannot wait, such as a `PubSub.unbounded`, whose events then stay in memory for each slow subscriber. Bound them where you make them, with `PubSub.sliding` or `PubSub.dropping`, or on the stream, with `Stream.buffer({ capacity: 16, strategy: "sliding" })`.

### Services of an event

`execute` runs once, and a subscription for as long as its client stays. So give the services that belong to one operation, such as a viewer and loaders, as a layer:

```ts
import { Effect, Layer } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { UserLoader } from "./loader.ts"
import { Viewer } from "./route.ts"
import { api } from "./subscription.ts"

const viewer = Layer.succeed(Viewer, { id: "1" })

const program = Effect.gen(function*() {
  const compiled = yield* Gql.compile(api)
  return yield* Gql.subscribe(compiled, { document: `subscription { messageAdded(room: "1") { text } }` }, {
    services: Layer.merge(viewer, UserLoader.layer),
    timeout: "10 seconds"
  })
})
```

The layer is built once for the source, which has it until the subscription ends, and again for each event. So a loader remembers nothing of an earlier event. `timeout` limits how long the source takes to start, and then the operation of each event. It does not limit the time between events. There is no limit without it, and one that is not longer than zero is a defect.

`execute` does not ask for the services that only `subscribe` and `resolve` of a subscription use, so a program that runs queries needs no source of events. `subscribe` and the HTTP route ask for all services of the schema. When you write the type of a schema yourself, `Gql.CompiledSchema<Users | Messages>` says that a query can need both, and `Gql.CompiledSchema<Users | Messages, Users>` that it only needs `Users`. TypeScript refuses the second one when a query needs more.

Services that you provide around `subscribe` are the same for all events. Do not provide a loader that way: it would answer the second event with what it read for the first.

### Authorization of a subscription

A viewer can lose access while the subscription is open. Check at the start, and again for each event:

- **At the start,** fail in `subscribe` of the field. There is no source then, and the client gets the error.
- **For each event,** fail in `resolve` or in a field below it, with a check that reads the present state. The client gets the error for that event only.
- **To end the subscription,** fail in the `services` layer, for example because a session has expired. It is built before each event, so that event does not run. The stream then fails with the error of your layer.

A layer that only reads what the client sent at the start, such as the name in a token, does not notice that access is lost. Let it ask the store of your sessions, or compare the time at which the token expires.

A subscription that is open and has no events is not checked. If it has to end then too, end the stream of your source, for example with `Stream.interruptWhen`.

### Subscriptions over HTTP

The [HTTP route](#serve-it-over-http) of a schema with subscriptions sends them as server-sent events. There is nothing to turn on, and a schema without subscriptions behaves as before. The format is the *distinct connections mode* of the [GraphQL over Server-Sent Events Protocol](https://github.com/enisdenjo/graphql-sse/blob/master/PROTOCOL.md): one request for each subscription, a `next` event for each result and a `complete` event at the end.

```sh
curl -N http://127.0.0.1:4000/graphql -H 'Content-Type: application/json' -H 'Accept: text/event-stream' \
  -d '{"query":"subscription { messageAdded(room: \"1\") { text } }"}'
```

```text
:

event: next
data: {"data":{"messageAdded":{"text":"Hello"}}}
```

The line with only a colon is a comment, which clients ignore. It comes at the start and then once in each `keepAlive`.

A client that knows this protocol is for example [graphql-sse](https://github.com/enisdenjo/graphql-sse), with which CI tests the route. The `EventSource` of a browser works too, [with some care](#eventsource). Everything that protects a query also protects a subscription: the origins, the size and the type of the body, and the limits. The `services` layer is that of [`subscribe`](#services-of-an-event), so it is built when the client subscribes and again for each event.

| What happens | What the client gets |
|---|---|
| The source ends | `complete` |
| The source fails | `next` with only `errors`, and `complete` |
| The document is not valid, or the source cannot be created | The same, with status 200. A client that also accepts JSON gets a JSON response with status 400 or 422 |
| The `services` layer fails when the client subscribes | Its response, such as 401 |
| It fails for a later event, or `maxSubscriptionDuration` is over | The response ends without `complete`. A client then subscribes again, and gets for example the 401 |

A client that accepts only `text/event-stream` gets a query or a mutation in this format too, when the schema has subscriptions.

- **A client that disconnects** interrupts the event that runs, and the source is released. A connection that breaks without a sign is noticed when something is sent, and `keepAlive` sees to that.
- **A client that stays and does not read** slows down the source, as [every slow consumer](#subscriptions) does. That begins when the buffers of the connection are full, which the operating system has on both sides and which can take tens of megabytes. When an event then waits for the time of `timeout`, the source is released and the response ends. A client that does not read a subscription with few events fills no buffer and keeps it open, so set `maxSubscriptionDuration` if that matters. The connection itself stays until the server closes it. Node does that with `server.timeout`, which is off by default. Set it to more than `keepAlive`.
- **A server that stops** waits for open responses, and a subscription has no end of its own. The Node server of Effect interrupts them after `gracefulShutdownTimeout`, 20 seconds by default, and their sources are released then.
- **How many subscriptions** a client can have open is not limited. Each has a connection and what your source holds, so put a limit in front of the route.
- **Set `maxSubscriptionDuration`** if a subscription without events may not outlive a session. A client that subscribes again can miss the events in between, so let it ask for the present state too.

#### Behind a proxy

The library has no test with a proxy. This is what the route sends, and which settings of a proxy matter for it:

| The route sends | The proxy has to |
|---|---|
| Each event when it happens, and `x-accel-buffering: no` | Pass on what it gets at once. Nginx does that because of this header, unless `proxy_ignore_headers` names it. Turn off buffering yourself in a proxy that does not know the header |
| `content-type: text/event-stream` without compression | Not compress this type, or send what it has after each event |
| A comment at the start, and one after each `keepAlive` | Wait longer than `keepAlive` for the next bytes. In Nginx that is `proxy_read_timeout` |
| A response that can stay open | Have no limit on the time of a whole response, or a longer one than `maxSubscriptionDuration` |

A proxy also has to close its connection to your server when the client leaves. Otherwise the source stays open until the subscription ends.

Browsers open at most six connections to a server over HTTP/1.1, for all tabs together, and each subscription is one of them. Put a proxy with HTTP/2 in front of the server. The single connection mode of the protocol and WebSocket are not supported.

#### EventSource

The `EventSource` of a browser does not know this protocol. A few seconds after a stream of events ends, it sends its request again, also when `complete` was the last event or the document is not valid. So close it at `complete`:

```ts
const parameters = new URLSearchParams({
  query: "subscription ($room: ID!) { messageAdded(room: $room) { text } }",
  variables: JSON.stringify({ room: "1" })
})
const events = new EventSource(`/graphql?${parameters}`)
events.addEventListener("next", ({ data }) => console.log(JSON.parse(data)))
events.addEventListener("complete", () => events.close())
```

- **It subscribes again by itself** when the response ends without `complete`, such as after `maxSubscriptionDuration`. The events in between are lost, so ask for the present state at each `open` event after the first.
- **Another status than 200, such as 401, ends it for good.** The page gets an `error` event that does not say why, and `events.readyState` is then `EventSource.CLOSED`.
- **It cannot send headers of your own,** such as `Authorization`, so the session has to be in a cookie. A page of [another origin](#requests-from-browsers) also needs `new EventSource(url, { withCredentials: true })`, and `allowedOrigins` and `allowCredentials` in the route.
- **It only sends a `GET`.** The document and its variables are [in the URL](#observe-requests), which cannot be longer than the server allows.

graphql-sse sends a `POST` with the headers that you give it, and stops at `complete`.

## Declare a schema

- Clients see only declared fields. `internalNote` is not one of them.
- The built-in scalars are `Int`, `Float`, `String`, `Boolean` and `ID`, and `list` makes a list of any type.
- A type accepts `null` unless you wrap it in `nonNull`. An argument without `nonNull` is optional.
- An argument with a default always has a value: `first: Gql.withDefault(Gql.nonNull(Gql.Int), 10)`. A client that sends `null` does not get the default. `compile` refuses a default that is written with more than 100,000 parts or 10,000 levels. Each value, list and input object is one part. What a custom scalar contains, and the defaults of fields that it leaves out, do not count.
- A resolver that can fail needs `errors`: a function that returns [what clients may see](#what-clients-see-of-an-error), or `Gql.mask` to tell them nothing. Defects are always masked. The cause of a masked error goes to the log.
- The services that resolvers need stay in the type of the schema, `Users` in this example.
- For types that refer to each other, pass the fields as a function and annotate the constant: `const Person: Gql.ObjectType<Domain, Services> = Gql.object("Person", Domain, () => ({ ... }))`. When the type belongs to an interface or a union, add its name and those of its interfaces: `Gql.ObjectType<Domain, Services, "Person" | "Node">`.
- These checks need `strict` in your `tsconfig.json`.

### What clients see of an error

The function in `errors` returns a `message` for people and, after 0.1.0-beta.0, a `code` for programs:

```ts
import { Effect, Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { NotAllowed, type User, user, users, UserType } from "./schema.ts"

class AlreadyInvited extends Schema.TaggedError<AlreadyInvited>()("AlreadyInvited", {}) {}

// Your own code. Here nobody may invite people.
const inviteUser = (_email: string): Effect.Effect<User, AlreadyInvited | NotAllowed> => Effect.fail(new NotAllowed())

const invite = Gql.field({
  args: { email: Gql.nonNull(Gql.String) },
  output: UserType,
  resolve: (_, { email }) => inviteUser(email),
  errors: (error) => error._tag === "AlreadyInvited"
    ? { message: "This person has an invitation already", code: "ALREADY_INVITED" }
    : { message: "You cannot invite people", code: "NOT_ALLOWED" }
})

const program = Effect.gen(function*() {
  const compiled = yield* Gql.compile(Gql.schema({ query: { user }, mutation: { invite } }))
  return yield* Gql.execute(compiled, { document: `mutation { invite(email: "grace@example.com") { name } }` })
})

const { errors } = await Effect.runPromise(program.pipe(Effect.provide(users)))
console.log(JSON.stringify(errors))
```

This prints:

```json
[{"message":"You cannot invite people","path":["invite"],"locations":[{"line":1,"column":12}],"extensions":{"code":"NOT_ALLOWED"}}]
```

- **A code is public,** like the message. Everyone who can send the request can read it, so do not put an ID or the code of a database error in it.
- **The response has these two and nothing else.** TypeScript refuses `extensions` in what the function returns, but no other key that you add, and the library leaves those out. When the function returns the error itself, the `message` of that error is public, and so is a `code` that is a string.
- **Only an error that you declare can have a code.** A defect, a masked error and an error of the library itself, such as a document that is not valid, have none. So an error without a code is one that you gave none. Over HTTP, [the status](#what-a-client-gets) says whether the request ran.
- Clients depend on your codes, so treat a change of one like a change of the schema.

### Write records in the call

Fields, arguments, enum values and the fields of input objects are declared in a record, and the library takes their types from the type of that record. TypeScript lets a record have more entries than its type says, for example after a spread of a `Record<string, ...>`, or when a constant has a narrower type:

```ts
import * as Gql from "@nkootstra/effect-graphql"

const more: Record<string, typeof Gql.ID> = { email: Gql.ID }
const By = Gql.oneOf("By", { id: Gql.ID, ...more }) // the type only has `id`, and clients can also send `email`
```

Clients can use such an entry, and its values are checked like all others. The types do not know it, so:

- A resolver can receive an argument or a field that its type does not have. For a `oneOf`, the fields that its type does have are then all absent. Code that relies on one of them throws, which is a masked error of that field.
- A resolver can receive the value of an enum name that its type does not have.
- The services that such a field needs are not in the type of the schema. When they are missing, the field gives a masked error.

The same holds for an object type that you annotate with only the names of its interfaces, such as `ObjectType<User, never, "Node">`. TypeScript then cannot tell it from the other objects with that interface, so a union of it accepts those too. A resolver that returns one of them gives a masked error. Add its own name to the annotation, or leave the annotation out.

The members of a union and the interfaces of an object type have to be a list that is written in the call. A list that `map` or `filter` made can lack any of its types, so TypeScript then accepts no value for them.

Write the record in the call, without a spread of a record whose keys TypeScript does not know, and none of this can happen.

### Divide a schema over files

Fields are plain values, so a file can export records of them, and one file puts these together:

```ts
// user-fields.ts
import { renameUser } from "./mutations.ts"
import { user } from "./schema.ts"

export const userFields = { query: { user }, mutation: { renameUser } }
```

```ts
// post-fields.ts
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { PostType } from "./loader.ts"

const posts = Gql.field({
  output: Gql.list(PostType),
  resolve: () => Effect.succeed([{ title: "Notes", authorId: "1" }])
})

export const postFields = { query: { posts }, mutation: {} }
```

```ts
import * as Gql from "@nkootstra/effect-graphql"
import { postFields } from "./post-fields.ts"
import { userFields } from "./user-fields.ts"

const api = Gql.schema({
  query: { ...userFields.query, ...postFields.query },
  mutation: { ...userFields.mutation, ...postFields.mutation }
})
```

TypeScript knows the keys of these records, and the schema needs the services of all of them. It does not warn you when two of these fields have the same name: the last one wins, as in every spread.

### Enums and your own scalars

```ts
import { type DateTime, type Effect, Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"

const Role = Gql.enum("Role", { ADMIN: "admin", GUEST: "guest" })
const Time = Gql.scalar("DateTime", { codec: Schema.DateTimeUtcFromString })

// A function of your own.
declare const findJoined: (
  role: "admin" | "guest",
  since: DateTime.Utc | null | undefined
) => Effect.Effect<ReadonlyArray<DateTime.Utc>>

const joined = Gql.field({
  args: { role: Gql.withDefault(Gql.nonNull(Role), "guest"), since: Time },
  output: Gql.list(Time),
  resolve: (_, { role, since }) => findJoined(role, since)
})
```

- Clients see the names of an enum, such as `ADMIN`. Resolvers return and receive the values, such as `"admin"`. TypeScript widens a literal inside `Effect.succeed` to `string`, so write `Effect.succeed("admin" as const)` there.
- The codec of a scalar decodes what a client sends and encodes what a resolver returns. It cannot need services. A value that it refuses is an error of the request when it comes from the client, and a masked error of the field when it comes from a resolver. A literal with a variable inside, such as `{ from: $day }`, is only complete when the operation runs, so refusing that is an error of the field. Without a `literal` function, it is still an error of the request when it has a part that no JSON looks like, such as an enum value.
- A value that is written in the document reaches the codec as the JSON that it looks like. For another reading, such as an integer that is too large for a JavaScript number, pass `literal`, as `Big` does below. Introspection writes a default as a literal that this function reads as the same value, and `compile` refuses a default for which it finds none.
- **A codec has to limit its own work.** It runs for each object that a field is read from, and nothing can interrupt it while it does. So give a text or a number a maximum length before you do something with it that takes long. Reading an integer of 125,000 digits takes milliseconds, and a query can ask for that 1,000 times:

```ts
import { Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"

const Digits = Schema.String.check(Schema.isMaxLength(1_000))

const Big = Gql.scalar("Big", {
  codec: Digits.pipe(Schema.decodeTo(Schema.BigIntFromString)),
  literal: (value) => value.kind === "Int" ? value.text : undefined
})
```

### Interfaces and unions

```ts
import { Effect, Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"

const BookRow = Schema.Struct({ id: Schema.String, title: Schema.String })
const AuthorRow = Schema.Struct({ id: Schema.String, name: Schema.String })

// A function of your own.
declare const findBooks: (text: string) => Effect.Effect<ReadonlyArray<typeof BookRow.Type>>

const Node = Gql.interface("Node", { id: Gql.signature({ output: Gql.nonNull(Gql.ID) }) })

const Book = Gql.object("Book", BookRow, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  title: Gql.property("title", Gql.String)
}, { implements: [Node] })

const Author = Gql.object("Author", AuthorRow, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  name: Gql.property("name", Gql.String)
}, { implements: [Node] })

const SearchResult = Gql.union("SearchResult", [Book, Author])

const search = Gql.field({
  args: { text: Gql.nonNull(Gql.String) },
  output: Gql.list(SearchResult),
  resolve: (_, { text }) => Effect.map(findBooks(text), (books) => books.map((book) => Gql.as(Book, book)))
})
```

- A resolver says which object type a value has with `Gql.as(Book, book)`. An object type that is not a member, or that does not implement the interface, does not typecheck. If it still happens, the client gets an error for that field, and the log has the name of the type.
- TypeScript checks that the fields of an object type fit its interfaces, and names those that do not. It compares scalars by the values that resolvers use, so only `compile` tells `ID` from `String`.
- A field that you annotate with `Gql.Field<Parent, Services>` does not say what its type is, so only `compile` checks it against the interface.
- `implements` needs every interface, also those that another interface implements.
- An object type that no field refers to, because only an interface leads to it, has to be listed: `Gql.schema({ query, types: [Book] })`.

### Input objects

```ts
import type { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { type User, UserType } from "./schema.ts"

// Functions of your own.
declare const findById: (id: string, size: number) => Effect.Effect<ReadonlyArray<User>>
declare const findByEmail: (email: string, size: number, after: string | null | undefined) => Effect.Effect<ReadonlyArray<User>>

const By = Gql.oneOf("UserBy", { id: Gql.ID, email: Gql.String })
const Page = Gql.input("Page", { size: Gql.withDefault(Gql.nonNull(Gql.Int), 10), after: Gql.ID })

const find = Gql.field({
  args: { by: Gql.nonNull(By), page: Gql.nonNull(Page) },
  output: Gql.list(UserType),
  resolve: (_, { by, page }) =>
    by.id !== undefined
      ? findById(by.id, page.size) // the other field, by.email, is not there
      : findByEmail(by.email, page.size, page.after) // page.after is string | null | undefined
})
```

- The fields of an input object work like arguments: optional without `nonNull`, and always present with a default.
- A client gives exactly one field of a `oneOf`, and it cannot be `null`. Its fields have no `nonNull` and no default.
- An input object can refer to itself. Pass the fields as a function and annotate the constant with `Gql.InputObjectType<Value>`. `compile` refuses types without a finite value and defaults that contain themselves.
- A resolver should not change its arguments: equal parts of one default can be the same object, and [variables are frozen](#work).

### Descriptions, deprecation and directives

```ts
import * as Gql from "@nkootstra/effect-graphql"
import { Users, UserType } from "./schema.ts"

const Owner = Gql.directive("owner", {
  args: { team: Gql.nonNull(Gql.String) },
  locations: ["OBJECT", "FIELD_DEFINITION"]
})

const user = Gql.field({
  description: "Finds a user by ID.",
  deprecated: "Use users",
  appliedDirectives: [Gql.apply(Owner, { team: "accounts" })],
  args: { id: Gql.annotate(Gql.nonNull(Gql.ID), { description: "From the URL of the profile." }) },
  output: UserType,
  resolve: (_, { id }) => Users.use((users) => users.find(id)),
  errors: () => ({ message: "You cannot see this user" })
})
```

- Every part of a schema that you declare takes `description` and `appliedDirectives`. The types `Query` and `Mutation`, which `schema` makes for you, do not, and they cannot implement an interface. Fields, arguments, fields of input objects, values of enums and directives take `deprecated` too.
- An argument or a field of an input object is only a type, so `Gql.annotate` adds these to it. Put it around `withDefault`. For the values of an enum, pass `values`: `Gql.enum("Role", { ADMIN: "admin" }, { values: { ADMIN: { deprecated: "Use OWNER" } } })`.
- A scalar takes `specifiedBy`, the URL of its specification.
- A client can use a directive of your own at the locations of a query that it is for, such as `FIELD`, when a type uses it or when you list it: `Gql.schema({ query, directives: [Traced] })`. The library checks where you and your clients use it and with which arguments, but it does not run it.
- A variable can be `null` where a default lets it stand for an argument that does not accept that, and only your codec knows whether a variable fits inside the literal of a scalar of your own. So the library checks such arguments in each request, once for each place in the document, and they count for `inputs`. For a subscription it also does that for each event, as for the arguments of a field. An argument that is wrong is an error in the result. The specification asks for an error, but does not say where it belongs, so this is our own choice:
  - On a field, it is the error of that field, whose resolver does not run. The other fields go on.
  - On a fragment or its definition, it is the error of each object that the fragment is read for, which becomes `null`. Every use of a fragment counts, also a second one in the same object.
  - On an operation, all of `data` is `null`, and no resolver runs.
  - On a subscription or its root field, the subscription does not start.
  - What `@skip` or `@include` leaves out is not checked.
- A directive that you apply to a part of your schema is only a note for people and tools. `@owner` above stops nobody, and neither would an `@auth`. [Check in the resolver](#authorization) what a user may see.

### `@defer` and `@stream`

**These are experimental, and exist after 0.1.0-beta.0.** They come from [a proposal](https://github.com/graphql/graphql-spec/pull/1110) that is not in the GraphQL specification yet. They can change in a minor version when the proposal does.

With them, a client says which fields of a fragment or items of a list may come later than the rest. So a page can show what is there, and add what is slow.

They are off until your schema lists them, and it can list one without the other:

```ts
// parts.ts
import * as Gql from "@nkootstra/effect-graphql"
import { user } from "./schema.ts"

export const api = Gql.schema({ query: { user }, directives: [Gql.defer, Gql.stream] })
```

**Listing them is the only switch in your server.** Clients can then also ask for [parts over HTTP](#parts-over-http), and a proxy in front of it has to pass these on. Leave a directive out of the list to turn its parts off. That also refuses every document that uses it, because such a document is then not valid. Introspection and `toSDL` have the directives that you list. No directive of your own can have the name `defer` or `stream`.

`Gql.executeIncrementally` gives the parts in your own process, as a `Stream`. Here `users` is the layer from [the first example](#run-a-query):

```ts
import { Console, Effect, Stream } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { api } from "./parts.ts"
import { users } from "./schema.ts"

const document = `{ user(id: "1") { id ... @defer { name } } }`

const program = Effect.gen(function*() {
  const compiled = yield* Gql.compile(api)
  yield* Gql.executeIncrementally(compiled, { document }, { services: users, timeout: "30 seconds" }).pipe(
    Stream.runForEach((result) => Console.log(JSON.stringify(result)))
  )
})

await Effect.runPromise(program)
```

This prints:

```json
{"data":{"user":{"id":"1"}},"pending":[{"id":"0","path":["user"]}],"hasNext":true}
{"incremental":[{"id":"0","data":{"name":"Ada"}}],"completed":[{"id":"0"}],"hasNext":false}
```

The first result has the fields that do not wait, and `pending` says which parts will come. Each later result has fields or items in `incremental`, and `completed` says for which parts that was all. When nothing comes later, or the request cannot run, there is one result without `hasNext`. `Gql.execute` never divides a response: it gives the same document one complete result, which the proposal allows.

- **Give the services of the request as the option `services`.** They live until the last part. `Stream.provide` can share them with another request, when your application has built the same layer. Each run of the stream is a new execution, and ending it early interrupts the parts that still run.
- **An error in a part stays in that part.** A field that may not be `null` and fails takes only its part with it: `completed` then has the `errors`, and what the client already has stays. A list keeps the items before one that fails in this way, and the rest of it does not come.
- **What the library does not postpone.** A directive only *allows* it. A list with `@stream` comes whole when it can belong to an object that the client already has without it, because some clients lose its items there. In a document that would take too much reading to divide, above the limit `selections`, the uses after that are ignored.
- **`@stream` postpones the work below the items.** The resolver of the list still returns all of them at once, so a slow query for the list itself does not get faster.
- **A part reads the objects that your resolvers returned when it runs,** which is after the client has the first result. If your application changes such an object before that, the part has the new values. The library copies a list with `@stream`, but not the objects in it.
- **Parts of a mutation run after all its root fields,** so they can see what later ones wrote.
- **A null `if` or `initialCount`, or a negative `initialCount`,** is an error of its field when the response can come in parts. `execute` does not read these and gives no error.
- **The limits are those of the whole request.** All parts share its permits and its [work](#work), and each announced part counts as work too. When that is too much, each part that did not arrive gets the error.
- **A slow client holds up the parts.** Nothing new starts while a result waits to be taken. After the `timeout` the execution ends, and its services are released, also when nobody reads. Whoever reads on then gets the result that waited and a last one with the error.
- **Items come in the order of the list.** Those that are ready wait in memory behind a slow one, as they do for a response at once. Only `limits.work` bounds how many.

- A document is also not valid when it uses one at the root of a mutation or a subscription, `@stream` on a field that is not a list, a label twice, or a variable as a label. Neither is one that selects a field with `@stream` and another one with the same key.
- A subscription can only have them with an argument `if` that is `false`, because each event has one response. With a variable that is something else, the subscription does not start, also when no event would reach the directive. What `@skip` or `@include` leaves out does not count.

#### Parts over HTTP

The [HTTP route](#serve-it-over-http) sends parts to a client that asks for version 0.2 of [the format](https://specs.apollo.dev/incremental/v0.2/). Every other client gets one complete JSON response for the same document:

```sh
curl -N http://127.0.0.1:4000/graphql -H 'Content-Type: application/json' \
  -H 'Accept: multipart/mixed;incrementalSpec=v0.2, application/json' \
  -d '{"query":"{ user(id: 1) { id ... @defer { name } } }"}'
```

```text

---
content-type: application/json; charset=utf-8

{"data":{"user":{"id":"1"}},"pending":[{"id":"0","path":["user"]}],"hasNext":true}
---
content-type: application/json; charset=utf-8

{"incremental":[{"id":"0","data":{"name":"Ada"}}],"completed":[{"id":"0"}],"hasNext":false}
-----
```

These clients were tried with it:

| Client | What it gets |
|---|---|
| Apollo Client 4.3.12 with `incrementalHandler: new GraphQL17Alpha9Handler()` from `@apollo/client/incremental` | Parts. When a part fails, `dataState` stays `"streaming"` after the last one, so look at `error` and `networkStatus` |
| The same with `Defer20220824Handler` | One complete response |
| `@urql/core` 6.0.4 | One complete response, because its `Accept` has no version |

- **The client also has to accept JSON,** and not prefer it. A response without parts is JSON, so a client that accepts only `multipart/mixed` gets 406. In a schema with subscriptions, it can accept `text/event-stream` in the place of JSON.
- **The status is 200 for every response in parts,** because it is sent before the parts have run. So look for errors in the response, or at [the outcome of the operation](#observe-requests), and not at the status.
- **`timeout` is for all parts together,** and also holds while the client does not read. What did not arrive gets an error. The connection of a client that does not read stays open until your server closes it, [as for every response](#deadlines).
- **A response that is cut off** has no `-----` at its end.

The library has no test with a proxy. This is what one has to do for a body that comes in parts:

| The route sends | The proxy has to |
|---|---|
| Each part when it is ready, and `x-accel-buffering: no` | Pass it on at once. Nginx does that because of this header, unless `proxy_ignore_headers` names it. Turn off buffering yourself in a proxy that does not know the header, because the client otherwise gets all parts at the end |
| `content-type: multipart/mixed` without compression | Not compress this type, or send what it has after each part |
| Nothing between two parts, which can take as long as `timeout` | Wait longer than that for the next bytes. In Nginx that is `proxy_read_timeout` |

It also has to close its connection to your server when the client leaves. Otherwise the parts run on, until the `timeout` at the latest.

### Introspection

By default, every client can read the schema with `__schema` and `__type`, as tools such as GraphiQL do. It has what you declare: names, types, descriptions, defaults and deprecations. It has the names of the values of an enum, but not what your code uses for them. It has no other fields of your domain, and no directives that you apply. It is not a place to hide a field: protect data in the resolver.

After 0.1.0-beta.0, you can turn it off with `Gql.compile(api, { introspection: false })`, or with the same option of the HTTP `route`. A document that asks for `__schema` or `__type` is then not valid, and nothing in it runs. The specification expects a service to have introspection, and tools such as GraphiQL need it. For your own tools, `toSDL` still writes the schema.

This only makes the schema harder to read. It protects no data:

- **Names can be guessed.** The error for a field, an argument, a type or a directive that does not exist is another one than for one that does.
- **Other errors still name parts of the schema,** so that the developers of your clients can find their mistakes. For example, they name the type around a field, the type of a field or a value, and an argument or a field of an input object that is required. So whoever guesses the name of a field can learn its type. Errors about fragments also show which types belong to an interface or a union, and errors about operations show whether there are mutations or subscriptions.
- **`__typename` stays,** because clients need it. It gives the name of the type of each object that a client can read.

A query can nest two lists of the schema, such as the fields of the type of each field. A short query can so ask for as many values as the square of the number of fields, and aliases and fragments multiply that. `limits.work` bounds this, as for other responses. Each `includeDeprecated` counts as one value for `inputs`, also when a query leaves it out, so a low limit can make tools fail on a large schema.

Introspection leaves out what is deprecated unless a query asks for it with `includeDeprecated: true`, as the specification says. That also holds for directives in `__schema`, which many tools do not ask for. Such a tool does not know a directive that you deprecate, and can say that a document which uses it is not valid.

A default has to fit in the GraphQL language, in at most 1,000,000 characters. When a scalar of your own has a `literal` function, that has to read the default as the same value. `compile` checks both.

### Schema text

`toSDL` writes a compiled schema in the GraphQL language, for tools that read a file:

```ts
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { api } from "./schema.ts"

const compiled = await Effect.runPromise(Gql.compile(api))
console.log(Gql.toSDL(compiled))
```

This prints:

```graphql
type Query {
  user(id: ID!): User
}

type User {
  id: ID!
  name: String!
}
```

The text has what introspection has about your own types and directives, and also the directives that you apply. It leaves out what every service has. The same declaration always gives the same text, so you can commit it and see in a review what a change means for clients.

When you deprecate a directive or apply one to a directive, the text has that too, as in `directive @traced @deprecated(reason: "Use span") on FIELD`. The September 2026 edition allows it, but some tools have an older parser, which stops there with a syntax error. Try your tools before you do either.

### Schema coordinates

A [schema coordinate](https://spec.graphql.org/September2026/#sec-Schema-Coordinates) is a short text that names one part of a schema, for tools that report about it. After 0.1.0-beta.0, `resolveCoordinate` finds the part in a compiled schema:

```ts
import { Effect, Option } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { api } from "./schema.ts"

const program = Effect.gen(function*() {
  const compiled = yield* Gql.compile(api)
  return yield* Gql.resolveCoordinate(compiled, "Query.user(id:)")
})

const element = await Effect.runPromise(program)
console.log(JSON.stringify(Option.getOrNull(element)))
```

This prints:

```json
{"kind":"FieldArgument","type":"Query","field":"user","argument":"id"}
```

| Coordinate | `kind` |
|---|---|
| `User` | `Type` |
| `User.name` | `Field`, or `InputField` for an input object |
| `Role.ADMIN` | `EnumValue` |
| `Query.user(id:)` | `FieldArgument` |
| `@owner` | `Directive` |
| `@owner(team:)` | `DirectiveArgument` |

The element also has the `description` and the reason in `deprecated`, when the schema gives them. `type` is always the type that the coordinate starts with.

The result is `None` when the schema lacks only the last name, such as `User.nope`. Anything else that cannot be found is an `InvalidCoordinateError`. Its `phase` is `resolve` when something before the last name is missing or cannot have such a part, as in `Nope.name`, and `parse` when the text is not a coordinate. A coordinate has no spaces. Introspection is no part of your schema here, so `__Type` and `User.__typename` are not found.
