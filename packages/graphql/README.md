# @nkootstra/effect-graphql

A type-safe GraphQL server engine built natively on [Effect](https://effect.website) v4. You declare a schema in code, and every resolver is an Effect: its services come from layers, its errors have types, and a request that is interrupted stops its resolvers.

**This package is a beta, and its API can still change.** It runs queries and mutations over your schema, in your own process or over HTTP, and after 0.1.0-beta.0 also subscriptions. [SUPPORT.md](https://github.com/nkootstra/effect-graphql/blob/main/SUPPORT.md) has the tested versions, and what is missing.

It is not a GraphQL client. To call a GraphQL API from Effect, use the module `effect/graphql` of Effect itself.

## Install

The betas have the npm tag `beta`:

```sh
npm install --save-exact @nkootstra/effect-graphql@beta effect@^4.2.2
```

When npm finds no beta, [install it from the repository](https://github.com/nkootstra/effect-graphql/blob/main/README.md#install-from-this-repository).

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

- `User` is the shape of a user in your application. Clients only see the fields of `UserType`, so they never see `email` or `internalNote`.
- `Users` is a service. Any resolver can use it, and the type of the schema says that the schema needs it. [The other pages](https://github.com/nkootstra/effect-graphql/blob/main/docs/README.md) use `findMany` and `rename`.
- `find` can fail with `NotAllowed`. TypeScript then asks for `errors`, which says what a client may know about it.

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

Run it with `node main.ts`. Node removes the types itself, and does not check them. `npx tsc` does that.

## Serve it over HTTP

`@nkootstra/effect-graphql/http` adds an endpoint to the `HttpRouter` of Effect. Install the server of Effect for Node too. The command names `effect` again, so that both get the same version. It needs Node 22.19 or later in the 22 line:

```sh
npm install --save-exact @effect/platform-node@^4.2.2 effect@^4.2.2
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

[Serve it over HTTP](https://github.com/nkootstra/effect-graphql/blob/main/docs/http.md) has the options of `route`, who may use the endpoint, and what a client gets for each kind of request.

## Limits

One request can cost a server very much, so each has limits. These are the defaults that you are most likely to meet:

| What | Default |
|---|---|
| The size of a document | 128 KiB |
| The size of a body over HTTP | 256 KiB |
| The time of an operation over HTTP | 30 seconds |
| The fields and the items of lists in a response | 100,000 |
| The resolvers of one request that run at the same time | 16 |

[Security and limits](https://github.com/nkootstra/effect-graphql/blob/main/docs/security.md#limits) has all of them, with the message of each and when to raise it. The library does not limit how many requests a client sends, and it does not know who your users are. That page says where your own checks belong.

## Documentation

| Page | What it has |
|---|---|
| [Declare a schema](https://github.com/nkootstra/effect-graphql/blob/main/docs/schema.md) | Types, arguments, enums, scalars of your own, interfaces, unions, input objects and directives |
| [Resolvers and services](https://github.com/nkootstra/effect-graphql/blob/main/docs/resolvers.md) | Run documents, mutations, and work that goes on after the response |
| [Errors](https://github.com/nkootstra/effect-graphql/blob/main/docs/errors.md) | What clients see of an error, and what their libraries do with it |
| [Loaders](https://github.com/nkootstra/effect-graphql/blob/main/docs/loaders.md) | Read many objects together |
| [Serve it over HTTP](https://github.com/nkootstra/effect-graphql/blob/main/docs/http.md) | Options, services of a request, authentication, browsers and statuses |
| [Subscriptions](https://github.com/nkootstra/effect-graphql/blob/main/docs/subscriptions.md) | Events in your own process and over HTTP. After 0.1.0-beta.0 |
| [`@defer` and `@stream`](https://github.com/nkootstra/effect-graphql/blob/main/docs/defer-and-stream.md) | A response in parts. Experimental, and after 0.1.0-beta.0 |
| [Security and limits](https://github.com/nkootstra/effect-graphql/blob/main/docs/security.md) | Authorization, limits and introspection |
| [Observe requests](https://github.com/nkootstra/effect-graphql/blob/main/docs/observability.md) | Spans, metrics and logs |
| [Test a schema](https://github.com/nkootstra/effect-graphql/blob/main/docs/testing.md) | Tests with replaced layers, and tests over HTTP |
| [The schema for other tools](https://github.com/nkootstra/effect-graphql/blob/main/docs/tools.md) | The schema as text, and a check in CI for changes that break clients |
| [Upgrade](https://github.com/nkootstra/effect-graphql/blob/main/docs/upgrading.md) | What an upgrade can change, and what changes after 0.1.0-beta.0 |

The repository also has [examples that you can run](https://github.com/nkootstra/effect-graphql/tree/main/examples), with a database, authentication and subscriptions.
