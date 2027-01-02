# Authentication: an example

A GraphQL server that knows who sent a request. Someone without a session gets status 401. Members see their own email address, and administrators see all of them.

## Start it

You need Node 22.19 or later in the 22 line, Node 24.11 or later in the 24 line, or Node 26. In a checkout of the repository, first build the library:

```sh
pnpm install
pnpm run build
```

Then start the server in this directory, `examples/authentication`:

```sh
npm start
```

It listens on `http://127.0.0.1:4000/graphql`. Set `PORT` to use another port.

## Query it

Ada is an administrator, and Grace is a member. Each has a session with a fixed token, to try the example.

A request without a token gets status 401, and no resolver runs:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -d '{"query":"{ viewer { name } }"}'
```

```json
{"errors":[{"message":"Sign in first"}]}
```

Grace sees all names and her own address. The address of Ada is an error of that field only, with status 294:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -H 'Authorization: Bearer token-of-grace' \
  -d '{"query":"{ users { name email } }"}'
```

```json
{"errors":[{"message":"You cannot see this email address","path":["users",0,"email"],"locations":[{"line":1,"column":16}],"extensions":{"code":"NOT_ALLOWED"}}],"data":{"users":[{"name":"Ada","email":null},{"name":"Grace","email":"grace@example.com"}]}}
```

She cannot rename Ada either. Nothing is written, and the error has status 294:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -H 'Authorization: Bearer token-of-grace' \
  -d '{"query":"mutation { renameUser(id: 1, name: \"A\") { name } }"}'
```

```json
{"errors":[{"message":"You cannot rename this user","path":["renameUser"],"locations":[{"line":1,"column":12}],"extensions":{"code":"NOT_ALLOWED"}}],"data":{"renameUser":null}}
```

Ada can rename Grace, with status 200:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -H 'Authorization: Bearer token-of-ada' \
  -d '{"query":"mutation { renameUser(id: 2, name: \"Grace H\") { name } }"}'
```

```json
{"data":{"renameUser":{"name":"Grace H"}}}
```

## Use it outside the repository

The library has no release on npm yet, so take it from an archive. In the root of the checkout, after the build:

```sh
mkdir ../my-api
cp -R examples/authentication/src examples/authentication/package.json ../my-api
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
| `src/users.ts` | The application: a `Users` and a `Sessions` service. It knows nothing about GraphQL or HTTP |
| `src/viewer.ts` | Authentication: `Viewer` says who sent the request, and its layer reads that from the token |
| `src/schema.ts` | The GraphQL schema, with the authorization in the fields that need it |
| `src/app.ts` | The route of the library with this schema and a viewer for each request |
| `src/main.ts` | The host: it provides the layers and a Node server, and is the only file that starts a runtime |

- **Authentication** is the `services` layer of the route. When it fails, its error is the response.
- **Authorization** is a check in each field that needs it. A check on `users` alone would not hold for another field that returns a user.
- **The route builds the viewer after it checked the document.** So someone without a session can learn from the errors which fields exist. [The README of the library](../../packages/graphql/README.md#authenticate-before-anything-else) shows a middleware that refuses the request before that.

## Test it

- `test/schema.test.ts` tests the authorization without a server. Each test provides its own `Viewer`, and a `Users` with only the methods that it expects.
- `test/route.test.ts` tests the authentication, with real requests to a server on a free port.

From the root of the repository:

```sh
pnpm exec vitest run --project example authentication
```

## What is missing

- **HTTPS.** Without it, others on the network can read the tokens.
- **A way to sign in.** A real application makes a random token for each session, lets it expire, and stores only a hash of it.
- **A limit on the number of requests** of each client, so that nobody can guess tokens quickly.
