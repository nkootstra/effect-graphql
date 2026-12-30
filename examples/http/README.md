# GraphQL over HTTP: an example

An HTTP server with one GraphQL route, built with `effect/http` and `@nkootstra/effect-graphql`. It reuses the services of an existing application, gives each request its own services, reads users in batches, and stops the work of a client that disconnects.

**This is an example and not a supported adapter. Do not use it in production.** The library itself has no HTTP support yet. [What is missing](#what-is-missing) lists what a real server needs.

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
| `src/route.ts` | The route: it reads a request, runs it with `prepare` and `execute`, and chooses the status |
| `src/app.ts` | The route with this schema, and the layers of a request: the viewer from a header, and the loader |
| `src/main.ts` | The host: it provides the layers and a Node server, and is the only file that starts a runtime |

- **Services of the application** are built once, when the server starts.
- **Services of a request** come from the `request` layer. The route builds it in the scope of the request, so its finalizers run when the request ends. The loader is one of these services, because it remembers what it read.
- **A client that disconnects** interrupts the fiber of its request. That interrupts the resolvers, and runs their finalizers and those of the request layer.
- **A body** may have 256 KiB. The server counts the bytes while they arrive, whatever `Content-Length` says, and parses nothing of a body that is larger.

| Request | Status |
|---|---|
| Every field succeeded | 200 |
| A field failed, also when that leaves no data, or the operation was stopped because it needs too much work | 294 |
| The body is not JSON in UTF-8, or the document has a syntax error or exceeds the size, token or depth limit of the library | 400 |
| Another method than `POST` | 405 |
| The body is too large | 413 |
| Another `Content-Type` than `application/json`, with or without `charset=utf-8` | 415 |
| The body has the wrong shape, the document, the operation name or the variables are not valid, or the operation can need too much work | 422 |

Every response in this table has the type `application/graphql-response+json`. Only the first two kinds of request run resolvers.

## What is missing

- **Authentication.** The server believes the `X-User-Id` header.
- **Content negotiation.** The route ignores `Accept`, also for a client that only knows `application/json`.
- **GET requests.**
- **CORS, and protection against cross-site requests** beyond the `Content-Type` it requires.
- **Limits** on the time a request may take, and on the number of requests.
- **Metrics and traces** of GraphQL operations.
