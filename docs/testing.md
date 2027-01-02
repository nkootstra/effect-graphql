# Test a schema

A schema is a value, and its services come from layers. So a test can run a document against it in its own process, with layers of the test in the place of a database or a session.

- [Install](#install)
- [Test a document with replaced layers](#test-a-document-with-replaced-layers)
- [Test a write that is refused](#test-a-write-that-is-refused)
- [Test over HTTP](#test-over-http)

## Install

These examples use [Vitest](https://vitest.dev) and the helpers of Effect for it. The first command takes the newest `effect`, which the newest helpers need:

```sh
npm install --save-exact effect@^4.2.2
npm install --save-dev vitest@^5.0.0 @effect/vitest@^4.2.2
```

Run the tests with `npx vitest run`.

## Test a document with replaced layers

Compile the schema, execute a document, and compare the whole result. `schema.ts` is the one of the [package README](../packages/graphql/README.md#run-a-query):

```ts
// schema.test.ts
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { api, NotAllowed, Users } from "./schema.ts"

const run = (document: string) =>
  Effect.flatMap(Gql.compile(api), (compiled) => Gql.execute(compiled, { document }))

describe("the field user", () => {
  it.effect("gives the name of the user", () =>
    Effect.gen(function*() {
      expect(yield* run("{ user(id: 1) { name } }")).toEqual({ data: { user: { name: "Grace" } } })
    }).pipe(Effect.provide(Layer.mock(Users, {
      find: (id) => Effect.succeed({ id, name: "Grace", email: "grace@example.com", internalNote: "" })
    }))))

  it.effect("is null with an error for someone who may not see the user", () =>
    Effect.gen(function*() {
      expect(yield* run("{ user(id: 1) { name } }")).toEqual({
        data: { user: null },
        errors: [{ message: "You cannot see this user", path: ["user"], locations: [{ line: 1, column: 3 }] }]
      })
    }).pipe(Effect.provide(Layer.mock(Users, { find: () => Effect.fail(new NotAllowed()) }))))
})
```

- **`Layer.mock` needs only the methods that the test expects.** Another one fails with a defect that names it. The client gets a masked error then, so the result is not the expected one.
- **TypeScript checks the services.** When the schema needs a service that the test does not provide, the test does not typecheck.
- **`execute` never fails.** An error is in the result, so compare the whole result, or `errors` too. A test that only looks at `data.user.name` can miss it.
- **Give a service of one request with `Effect.provideService`,** such as a [viewer](http.md#services-of-a-request). [Make a loader for each operation](loaders.md#a-loader-for-each-operation), as the server does.

## Test a write that is refused

A refused mutation has an error, but that does not prove that nothing was written. So record the writes. `mutations.ts` is the one from [Mutations](resolvers.md#mutations):

```ts
// mutations.test.ts
import { expect, it } from "@effect/vitest"
import { Effect, Layer, Ref } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { api } from "./mutations.ts"
import { Users } from "./schema.ts"

it.effect("writes nothing for a document that is not valid", () =>
  Effect.gen(function*() {
    const written = yield* Ref.make<ReadonlyArray<string>>([])
    const users = Layer.mock(Users, {
      rename: (_, name) => Effect.as(Ref.update(written, (names) => [...names, name]), null)
    })
    const compiled = yield* Gql.compile(api)
    const run = (document: string) => Effect.provide(Gql.execute(compiled, { document }), users)

    yield* run(`mutation { renameUser(id: 1, name: "Grace") { name } }`)
    expect(yield* Ref.get(written)).toEqual(["Grace"])

    const refused = yield* run(`mutation { renameUser(id: 1, name: "Bob") { nope } }`)
    expect(refused.errors).toHaveLength(1)
    expect(yield* Ref.get(written)).toEqual(["Grace"])
  }))
```

The first write proves that the test can see one. Without it, the test would also pass when the service records nothing.

## Test over HTTP

Most tests need no server. Use one for what the route does: the headers, the status and the services of a request. `NodeHttpServer.layerTest` starts a server on a free port, and a client that sends its requests there. `route.ts` and `viewer.ts` are in [Services of a request](http.md#services-of-a-request):

```ts
// route.test.ts
import { NodeHttpServer } from "@effect/platform-node"
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpBody, HttpClient, HttpRouter } from "effect/http"
import { route } from "./route.ts"
import { users } from "./schema.ts"
import { Sessions } from "./viewer.ts"

const sessions = Layer.succeed(Sessions, { find: (token) => Effect.succeed(token === "token-of-ada" ? "1" : null) })

const Server = route.pipe(
  HttpRouter.provideRequest(Layer.merge(users, sessions)),
  (handled) => HttpRouter.serve(handled, { disableLogger: true, disableListenLog: true }),
  Layer.provideMerge(NodeHttpServer.layerTest)
)

const send = (token: string) =>
  HttpClient.post("/graphql", {
    headers: { authorization: `Bearer ${token}` },
    body: HttpBody.jsonUnsafe({ query: "{ me { name } }" })
  })

it.effect("answers the user with this session", () =>
  Effect.gen(function*() {
    const response = yield* send("token-of-ada")

    expect(response.status).toBe(200)
    expect(yield* response.json).toEqual({ data: { me: { name: "Ada" } } })
  }).pipe(Effect.provide(Server)))

it.effect("refuses a token without a session", () =>
  Effect.gen(function*() {
    const response = yield* send("token-of-nobody")

    expect(response.status).toBe(401)
  }).pipe(Effect.provide(Server)))
```

**`it.effect` uses a clock that stands still.** A `timeout` or a `maxSubscriptionDuration` never comes, until the test moves the clock with `TestClock.adjust` of `effect/testing`. To use the real clock, write `it.live`.

More tests to read are in the examples:

- [authentication](../examples/authentication/README.md): a viewer that the test chooses, and status 401,
- [database](../examples/database/README.md): a new database for each test, and a transaction that fails,
- [subscriptions](../examples/subscriptions/README.md): events in the process of the test and over HTTP.
