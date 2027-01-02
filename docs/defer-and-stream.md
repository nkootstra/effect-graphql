# `@defer` and `@stream`

**These are experimental, and exist after 0.1.0-beta.0.** They come from [a proposal](https://github.com/graphql/graphql-spec/pull/1110) that is not in the GraphQL specification yet. They can change in a minor version when the proposal does.

With them, a client says which fields of a fragment or items of a list may come later than the rest. So a page can show what is there, and add what is slow.

- [Turn them on](#turn-them-on)
- [Parts in your own process](#parts-in-your-own-process)
- [What to know about parts](#what-to-know-about-parts)
- [Documents that are not valid](#documents-that-are-not-valid)
- [Parts over HTTP](#parts-over-http)

## Turn them on

They are off until your schema lists them, and it can list one without the other. `schema.ts` is the one of the [package README](../packages/graphql/README.md#run-a-query):

```ts
// parts.ts
import * as Gql from "@nkootstra/effect-graphql"
import { user } from "./schema.ts"

export const api = Gql.schema({ query: { user }, directives: [Gql.defer, Gql.stream] })
```

**Listing them is the only switch in your server.** Clients can then also ask for [parts over HTTP](#parts-over-http), and a proxy in front of it has to pass these on. Leave a directive out of the list to turn its parts off. That also refuses every document that uses it, because such a document is then not valid. Introspection and `toSDL` have the directives that you list. No directive of your own can have the name `defer` or `stream`.

## Parts in your own process

`Gql.executeIncrementally` gives the parts in your own process, as a `Stream`. Here `users` is the layer from the package README:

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

## What to know about parts

- **Give the services of the request as the option `services`.** They live until the last part. `Stream.provide` can share them with another request, when your application has built the same layer. Each run of the stream is a new execution, and ending it early interrupts the parts that still run.
- **An error in a part stays in that part.** A field that may not be `null` and fails takes only its part with it: `completed` then has the `errors`, and what the client already has stays. A list keeps the items before one that fails in this way, and the rest of it does not come.
- **What the library does not postpone.** A directive only *allows* it. A list with `@stream` comes whole when it can belong to an object that the client already has without it, because some clients lose its items there. In a document that would take too much reading to divide, above the limit `selections`, the uses after that are ignored.
- **`@stream` postpones the work below the items.** The resolver of the list still returns all of them at once, so a slow query for the list itself does not get faster.
- **A part reads the objects that your resolvers returned when it runs,** which is after the client has the first result. If your application changes such an object before that, the part has the new values. The library copies a list with `@stream`, but not the objects in it.
- **Parts of a mutation run after all its root fields,** so they can see what later ones wrote.
- **A null `if` or `initialCount`, or a negative `initialCount`,** is an error of its field when the response can come in parts. `execute` does not read these and gives no error.
- **The limits are those of the whole request.** All parts share its permits and its [work](security.md#work), and each announced part counts as work too. When that is too much, each part that did not arrive gets the error.
- **A slow client holds up the parts.** Nothing new starts while a result waits to be taken. After the `timeout` the execution ends, and its services are released, also when nobody reads. Whoever reads on then gets the result that waited and a last one with the error.
- **Items come in the order of the list.** Those that are ready wait in memory behind a slow one, as they do for a response at once. Only `limits.work` bounds how many.

## Documents that are not valid

- A document is not valid when it uses one at the root of a mutation or a subscription, `@stream` on a field that is not a list, a label twice, or a variable as a label. Neither is one that selects a field with `@stream` and another one with the same key.
- A subscription can only have them with an argument `if` that is `false`, because each event has one response. With a variable that is something else, the subscription does not start, also when no event would reach the directive. What `@skip` or `@include` leaves out does not count.

## Parts over HTTP

The [HTTP route](http.md) sends parts to a client that asks for version 0.2 of [the format](https://specs.apollo.dev/incremental/v0.2/). Every other client gets one complete JSON response for the same document. To try it, import `api` from `./parts.ts` in the `server.ts` of the README, and `users` from `./schema.ts`:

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
- **The status is 200 for every response in parts,** because it is sent before the parts have run. So look for errors in the response, or at [the outcome of the operation](observability.md#metrics), and not at the status.
- **`timeout` is for all parts together,** and also holds while the client does not read. What did not arrive gets an error. The connection of a client that does not read stays open until your server closes it, [as for every response](http.md#deadlines).
- **A response that is cut off** has no `-----` at its end.

The library has no test with a proxy. This is what one has to do for a body that comes in parts:

| The route sends | The proxy has to |
|---|---|
| Each part when it is ready, and `x-accel-buffering: no` | Pass it on at once. Nginx does that because of this header, unless `proxy_ignore_headers` names it. Turn off buffering yourself in a proxy that does not know the header, because the client otherwise gets all parts at the end |
| `content-type: multipart/mixed` without compression | Not compress this type, or send what it has after each part |
| Nothing between two parts, which can take as long as `timeout` | Wait longer than that for the next bytes. In Nginx that is `proxy_read_timeout` |

It also has to close its connection to your server when the client leaves. Otherwise the parts run on, until the `timeout` at the latest.
