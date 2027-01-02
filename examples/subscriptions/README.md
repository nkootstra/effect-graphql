# Subscriptions: an example

A GraphQL server that sends each new message of a room to the clients that subscribe to it. It uses a `PubSub` of Effect, and the server-sent events of the library.

## Start it

You need Node 22.19 or later in the 22 line, Node 24.11 or later in the 24 line, or Node 26. In a checkout of the repository, first build the library:

```sh
pnpm install
pnpm run build
```

Then start the server in this directory, `examples/subscriptions`:

```sh
npm start
```

It listens on `http://127.0.0.1:4000/graphql`. Set `PORT` to use another port.

## Subscribe

This request stays open and waits for messages in room 1:

```sh
# Stops with Ctrl-C.
curl -N http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: text/event-stream' \
  -d '{"query":"subscription { messageAdded(room: 1) { text } }"}'
```

Send a message from another terminal. This gives status 200:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -d '{"query":"mutation { sendMessage(room: 1, text: \"Hello\") { text } }"}'
```

```json
{"data":{"sendMessage":{"text":"Hello"}}}
```

The first terminal prints a line with only a colon at the start and every 15 seconds, and now also this event:

```text
event: next
data: {"data":{"messageAdded":{"text":"Hello"}}}
```

A subscription only has what happens after it started. For what came before, send a query, which gives status 200:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -d '{"query":"{ messages(room: 1) { text } }"}'
```

```json
{"data":{"messages":[{"text":"Hello"}]}}
```

## Use it outside the repository

The library has no release on npm yet, so take it from an archive. In the root of the checkout, after the build:

```sh
mkdir ../my-api
cp -R examples/subscriptions/src examples/subscriptions/package.json ../my-api
pnpm --dir packages/graphql pack --out "$(cd ../my-api && pwd)/effect-graphql.tgz"
cd ../my-api
```

Then install that archive in place of the package of the workspace:

```sh
npm pkg delete devDependencies
npm pkg set 'dependencies.@nkootstra/effect-graphql=file:effect-graphql.tgz'
npm install
```

`npm start` and the requests above work there too. CI sends the ones with a status to the example with the packed library. `test/route.test.ts` covers the one that stays open, with its end after an hour.

## How it works

| File | Contents |
|---|---|
| `src/messages.ts` | The application: a `Messages` service with a `PubSub`. It knows nothing about GraphQL or HTTP |
| `src/schema.ts` | The GraphQL schema over that service |
| `src/app.ts` | The route of the library with this schema |
| `src/main.ts` | The host: it provides the layers and a Node server, and is the only file that starts a runtime |

- **`subscribe` of the field runs once** and returns a `Stream` with the events. `resolve` runs for each event.
- **A client that reads slowly** misses messages when it is more than 100 behind, counted over all rooms, because the `PubSub` drops the oldest. Without a limit, such a client could fill the memory.
- **When a client leaves**, its subscription to the `PubSub` is released.
- **After an hour** the response ends without `complete`, and the client has to subscribe again. That is `maxSubscriptionDuration` in `src/app.ts`.
- **When the server stops**, it waits up to 20 seconds for open subscriptions. The option `gracefulShutdownTimeout` of `NodeHttpServer` changes that.

## Test it

`test/schema.test.ts` subscribes in its own process, and `test/route.test.ts` over HTTP. From the root of the repository:

```sh
pnpm exec vitest run --project example subscriptions
```

## What is missing

- **More than one server.** A `PubSub` is in the memory of one process. With more of them, get the events from a broker or your database.
- **A store.** The messages are in memory too, and nothing removes them.
- **Authentication**, and a check of who may read a room. [The authentication example](../authentication/README.md) shows both for a query.
