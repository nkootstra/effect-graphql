# GraphQL over HTTP: an example

An HTTP server with one GraphQL route, built with `effect/http` and `@nkootstra/effect-graphql/http`. It reuses the services of an existing application, gives each request its own services, reads users in batches, and stops the work of a client that disconnects.

The route is a supported part of the library. **The rest is an example: do not use it in production as it is.** [What is missing](#what-is-missing) lists what a real server needs.

## Start it

You need Node 22.19 or later in the 22 line, Node 24.11 or later in the 24 line, or Node 26. In a checkout of the repository, first build the library:

```sh
pnpm install
pnpm run build
```

Then start the server in this directory, `examples/http`:

```sh
npm start
```

It listens on `http://127.0.0.1:4000/graphql`. Set `PORT` to use another port.

## Query it

This request succeeds, with status 200:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -d '{"query":"query ($id: ID!) { user(id: $id) { name } }","variables":{"id":"1"}}'
```

```json
{"data":{"user":{"name":"Ada"}}}
```

Users can only see their own email address. When Ada asks for that of everyone, she gets the other data and an error, with status 294:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -H 'X-User-Id: 1' \
  -d '{"query":"{ users { name email } }"}'
```

```json
{"errors":[{"message":"Users can only see their own email address","path":["users",1,"email"],"locations":[{"line":1,"column":16}]}],"data":{"users":[{"name":"Ada","email":"ada@example.com"},{"name":"Grace","email":null}]}}
```

The buddies of all users are one read of the application, and not one for each user, with status 200:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -d '{"query":"{ users { name buddy { name } } }"}'
```

```json
{"data":{"users":[{"name":"Ada","buddy":{"name":"Grace"}},{"name":"Grace","buddy":{"name":"Ada"}}]}}
```

Ada can rename herself, and nobody else. The two root fields run one after the other, and the second one sees what the first one wrote. This gives status 200:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -H 'X-User-Id: 1' \
  -d '{"query":"mutation { first: renameUser(id: 1, name: \"Ada L\") { name } second: renameUser(id: 1, name: \"Ada Lovelace\") { name buddy { buddy { name } } } }"}'
```

```json
{"data":{"first":{"name":"Ada L"},"second":{"name":"Ada Lovelace","buddy":{"buddy":{"name":"Ada Lovelace"}}}}}
```

A query for a field that does not exist gets status 422, and runs no resolver:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -d '{"query":"{ users { phone } }"}'
```

```json
{"errors":[{"message":"The type \"User\" has no field \"phone\"","locations":[{"line":1,"column":11}]}]}
```

## Subscribe

This request stays open and waits for users with another name:

```sh
# Stops with Ctrl-C.
curl -N http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: text/event-stream' \
  -d '{"query":"subscription { userRenamed { name } }"}'
```

Rename Ada from another terminal, as above. The first one prints a line with only a colon at the start and every 15 seconds, and now also these events:

```text
event: next
data: {"data":{"userRenamed":{"name":"Ada L"}}}

event: next
data: {"data":{"userRenamed":{"name":"Ada Lovelace"}}}
```

## Use it outside the repository

The library has no release on npm yet, so take it from an archive. In the root of the checkout, after the build:

```sh
mkdir ../my-api
cp -R examples/http/src examples/http/package.json ../my-api
pnpm --dir packages/graphql pack --out "$(cd ../my-api && pwd)/effect-graphql.tgz"
cd ../my-api
```

Then install that archive in place of the package of the workspace:

```sh
npm pkg delete devDependencies
npm pkg set 'dependencies.@nkootstra/effect-graphql=file:effect-graphql.tgz'
npm install
```

`npm start` and the requests above work there too. CI checks that with the packed library.

## How it works

| File | Contents |
|---|---|
| `src/users.ts` | The application: a `Users` service and its layer. It knows nothing about GraphQL or HTTP |
| `src/schema.ts` | The GraphQL schema over that service, and two services of a request: `Viewer` says who sent it, and `UserLoader` reads users in batches |
| `src/app.ts` | The route of the library with this schema, and the layers of a request: the viewer from a header, and the loader |
| `src/main.ts` | The host: it provides the layers and a Node server, and is the only file that starts a runtime |

- **Services of the application** are built once, when the server starts.
- **Services of a request** come from the `services` layer. The route builds it in the scope of the request, so its finalizers run when the request ends. The loader is one of these services, because it remembers what it read.
- **A subscription** gets its events from a `PubSub` in `Users`. The route builds the `services` layer when it starts, and again for each event.
- **A client that disconnects** interrupts the fiber of its request. That interrupts the resolvers, and runs their finalizers and those of the `services` layer.
The [README of the library](../../packages/graphql/README.md#what-a-client-gets) lists the status of each kind of request.

## What is missing

- **Authentication.** The server believes the `X-User-Id` header.
- **A limit on the number of requests and open subscriptions** of each client.
- **A `timeout` of the Node server**, which closes the connection of a client that does not read.
- **An exporter** for the [spans and metrics](../../packages/graphql/README.md#observe-requests) of the library.
