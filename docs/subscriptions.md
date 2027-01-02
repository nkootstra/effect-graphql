# Subscriptions

These exist in the version after 0.1.0-beta.0. A subscription sends a result to the client for each event, until the client leaves or the events end.

- [Declare a subscription](#declare-a-subscription)
- [Run it in your own process](#run-it-in-your-own-process)
- [Slow consumers](#slow-consumers)
- [Services of an event](#services-of-an-event)
- [Authorization of a subscription](#authorization-of-a-subscription)
- [Subscriptions over HTTP](#subscriptions-over-http)
- [Behind a proxy](#behind-a-proxy)
- [EventSource](#eventsource)

## Declare a subscription

Make a root field with `Gql.subscription`. Its `subscribe` returns a `Stream` of Effect with the events, and its `resolve` runs for each event. This schema has messages in rooms, and a mutation that sends one. `schema.ts` is the one of the [package README](../packages/graphql/README.md#run-a-query):

```ts
// subscription.ts
import { Context, Effect, Layer, PubSub, Schema, Stream } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { user } from "./schema.ts"

const Message = Schema.Struct({ room: Schema.String, text: Schema.String })
const MessageType = Gql.object("Message", Message, { text: Gql.property("text", Gql.nonNull(Gql.String)) })

export class Messages extends Context.Service<Messages, PubSub.PubSub<typeof Message.Type>>()("app/Messages") {}

/** Keeps the last 100 messages for each subscriber that is slow. */
export const messages = Layer.effect(Messages, PubSub.sliding<typeof Message.Type>(100))

export const api = Gql.schema({
  query: { user },
  mutation: {
    sendMessage: Gql.field({
      args: { room: Gql.nonNull(Gql.ID), text: Gql.nonNull(Gql.String) },
      output: MessageType,
      resolve: (_, message) => Effect.as(Messages.use((events) => PubSub.publish(events, message)), message)
    })
  },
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
```

A `PubSub` is in the memory of one process. When you run more than one, get the events from a broker or your database.

## Run it in your own process

`Gql.subscribe` starts a subscription. Here a mutation then sends a message:

```ts
import { Console, Effect, Layer, Result, Stream } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { users } from "./schema.ts"
import { api, messages } from "./subscription.ts"

const program = Effect.gen(function*() {
  const compiled = yield* Gql.compile(api)
  const started = yield* Gql.subscribe(compiled, { document: `subscription { messageAdded(room: "1") { text } }` })
  if (Result.isFailure(started)) return yield* Console.log(started.failure)
  yield* Gql.execute(compiled, { document: `mutation { sendMessage(room: "1", text: "Hello") { text } }` })
  yield* started.success.pipe(
    Stream.take(1),
    Stream.runForEach((result) => Console.log(JSON.stringify(result)))
  )
}).pipe(Effect.scoped)

await Effect.runPromise(program.pipe(Effect.provide(Layer.merge(users, messages))))
```

This prints:

```json
{"data":{"messageAdded":{"text":"Hello"}}}
```

`subscribe` needs a `Scope`, and its success is a `Result`:

- **A failure** is the response for a client whose subscription does not start: the document is not valid, a variable does not fit, or the source cannot be created.
- **A success** is a stream with one result for each event. Nothing of the source is missed in between, because it exists before `subscribe` returns.

Each event runs as an operation of its own, with its own limits, errors and services. The variables are decoded once, when the subscription starts. All events share them, so [copy one before you change it](resolvers.md#do-not-change-the-arguments). An error in a resolver is in the result of that event, with `data` as for a query, and the next event still comes.

| How it ends | What the stream does | What clients may learn |
|---|---|---|
| The source ends | It ends | |
| The source fails | It fails with a `SubscriptionError`, after the results that came before | `errors` of that error, which your policy or `mask` made |
| You take no more results, or interrupt it | It stops, and so does the event that runs | |
| The scope closes | It is interrupted, and so is the event that runs | |

In each case the source is released once, after the event that runs. The stream runs once, and only while the scope is open. Closing the scope waits for the event that runs, so a resolver or a layer of the event may not close it and wait for that: the two would wait for each other forever. To end the subscription from there, let the layer in `services` fail. To subscribe again, call `subscribe` again.

## Slow consumers

**A slow consumer slows down the source.** The library asks for the next event when you take the next result, and keeps none in between. Some sources cannot wait, such as a `PubSub.unbounded`, whose events then stay in memory for each slow subscriber. Bound them where you make them, with `PubSub.sliding` or `PubSub.dropping`, or on the stream, with `Stream.buffer({ capacity: 16, strategy: "sliding" })`.

## Services of an event

`execute` runs once, and a subscription for as long as its client stays. So give the services that belong to one operation, such as [a viewer](http.md#services-of-a-request) and [loaders](loaders.md), as a layer:

```ts
import { Effect, Layer } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { UserLoader } from "./loader.ts"
import { Viewer } from "./viewer.ts"
import { api } from "./subscription.ts"

// The viewer of this subscription. The HTTP route reads it from the request.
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

## Authorization of a subscription

A viewer can lose access while the subscription is open. Check at the start, and again for each event:

- **At the start,** fail in `subscribe` of the field. There is no source then, and the client gets the error.
- **For each event,** fail in `resolve` or in a field below it, with a check that reads the present state. The client gets the error for that event only.
- **To end the subscription,** fail in the `services` layer, for example because a session has expired. It is built before each event, so that event does not run. The stream then fails with the error of your layer.

A layer that only reads what the client sent at the start, such as the name in a token, does not notice that access is lost. Let it ask the store of your sessions, or compare the time at which the token expires.

A subscription that is open and has no events is not checked. If it has to end then too, end the stream of your source, for example with `Stream.interruptWhen`.

## Subscriptions over HTTP

The [HTTP route](http.md) of a schema with subscriptions sends them as server-sent events. There is nothing to turn on, and a schema without subscriptions behaves as before. This server has the schema from [Declare a subscription](#declare-a-subscription):

```ts
import * as GqlHttp from "@nkootstra/effect-graphql/http"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { createServer } from "node:http"
import { users } from "./schema.ts"
import { api, messages } from "./subscription.ts"

const server = GqlHttp.route(api, { path: "/graphql", maxSubscriptionDuration: "1 hour" }).pipe(
  HttpRouter.provideRequest(Layer.merge(users, messages)),
  (route) => HttpRouter.serve(route),
  Layer.provide(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 4000 }))
)

NodeRuntime.runMain(Layer.launch(server))
```

Subscribe in one terminal. The command keeps running:

```sh
curl -N http://127.0.0.1:4000/graphql -H 'Content-Type: application/json' -H 'Accept: text/event-stream' \
  -d '{"query":"subscription { messageAdded(room: \"1\") { text } }"}'
```

Send a message from another one:

```sh
curl http://127.0.0.1:4000/graphql -H 'Content-Type: application/json' \
  -d '{"query":"mutation { sendMessage(room: \"1\", text: \"Hello\") { text } }"}'
```

The first terminal then shows:

```text
:

event: next
data: {"data":{"messageAdded":{"text":"Hello"}}}
```

The format is the *distinct connections mode* of the [GraphQL over Server-Sent Events Protocol](https://github.com/enisdenjo/graphql-sse/blob/master/PROTOCOL.md): one request for each subscription, a `next` event for each result and a `complete` event at the end.

The line with only a colon is a comment, which clients ignore. It comes at the start and then once in each `keepAlive`.

A client that knows this protocol is for example [graphql-sse](https://github.com/enisdenjo/graphql-sse), with which CI tests the route. The `EventSource` of a browser works too, [with some care](#eventsource). Everything that protects a query also protects a subscription: the [origins](http.md#requests-from-browsers), the size and the type of the body, and the [limits](security.md#limits). The `services` layer is that of [`subscribe`](#services-of-an-event), so it is built when the client subscribes and again for each event.

| What happens | What the client gets |
|---|---|
| The source ends | `complete` |
| The source fails | `next` with only `errors`, and `complete` |
| The document is not valid, or the source cannot be created | The same, with status 200. A client that also accepts JSON gets a JSON response with status 400 or 422 |
| The `services` layer fails when the client subscribes | Its response, such as 401 |
| It fails for a later event, or `maxSubscriptionDuration` is over | The response ends without `complete`. A client then subscribes again, and gets for example the 401 |

A client that accepts only `text/event-stream` gets a query or a mutation in this format too, when the schema has subscriptions.

- **A client that disconnects** interrupts the event that runs, and the source is released. A connection that breaks without a sign is noticed when something is sent, and `keepAlive` sees to that.
- **A client that stays and does not read** slows down the source, as [every slow consumer](#slow-consumers) does. That begins when the buffers of the connection are full, which the operating system has on both sides and which can take tens of megabytes. When an event then waits for the time of `timeout`, the source is released and the response ends. A client that does not read a subscription with few events fills no buffer and keeps it open, so set `maxSubscriptionDuration` if that matters. The connection itself stays until the server closes it. Node does that with `server.timeout`, which is off by default. Set it to more than `keepAlive`.
- **A server that stops** waits for open responses, and a subscription has no end of its own. The Node server of Effect interrupts them after `gracefulShutdownTimeout`, 20 seconds by default, and their sources are released then.
- **How many subscriptions** a client can have open is not limited. Each has a connection and what your source holds, so put a limit in front of the route.
- **Set `maxSubscriptionDuration`** if a subscription without events may not outlive a session. A client that subscribes again can miss the events in between, so let it ask for the present state too.

## Behind a proxy

The library has no test with a proxy. This is what the route sends, and which settings of a proxy matter for it:

| The route sends | The proxy has to |
|---|---|
| Each event when it happens, and `x-accel-buffering: no` | Pass on what it gets at once. Nginx does that because of this header, unless `proxy_ignore_headers` names it. Turn off buffering yourself in a proxy that does not know the header |
| `content-type: text/event-stream` without compression | Not compress this type, or send what it has after each event |
| A comment at the start, and one after each `keepAlive` | Wait longer than `keepAlive` for the next bytes. In Nginx that is `proxy_read_timeout` |
| A response that can stay open | Have no limit on the time of a whole response, or a longer one than `maxSubscriptionDuration` |

A proxy also has to close its connection to your server when the client leaves. Otherwise the source stays open until the subscription ends.

Browsers open at most six connections to a server over HTTP/1.1, for all tabs together, and each subscription is one of them. Put a proxy with HTTP/2 in front of the server. The single connection mode of the protocol and WebSocket are not supported.

## EventSource

The `EventSource` of a browser does not know this protocol. A few seconds after a stream of events ends, it sends its request again, also when `complete` was the last event or the document is not valid. So close it at `complete`. This code runs in the page:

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
- **It cannot send headers of your own,** such as `Authorization`, so the session has to be in a cookie. A page of [another origin](http.md#requests-from-browsers) also needs `new EventSource(url, { withCredentials: true })`, and `allowedOrigins` and `allowCredentials` in the route.
- **It only sends a `GET`.** The document and its variables are [in the URL](observability.md#hide-the-document-of-a-get), which cannot be longer than the server allows.

graphql-sse sends a `POST` with the headers that you give it, and stops at `complete`.

[The subscriptions example](../examples/subscriptions/README.md) is a whole server with tests.
