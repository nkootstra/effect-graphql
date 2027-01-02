# Resolvers and services

A resolver is a function that returns an Effect. It gets the object that its field is on, and the arguments. Everything else comes from services.

- [Services](#services)
- [Run a document](#run-a-document)
- [What a document can use](#what-a-document-can-use)
- [Mutations](#mutations)
- [Work that goes on after the response](#work-that-goes-on-after-the-response)
- [Do not change the arguments](#do-not-change-the-arguments)

These examples use `schema.ts` of the [package README](../packages/graphql/README.md#run-a-query).

## Services

A resolver uses a service of Effect as any other program does. This one reads a user from `Users`:

```ts
import * as Gql from "@nkootstra/effect-graphql"
import { Users, UserType } from "./schema.ts"

const user = Gql.field({
  args: { id: Gql.nonNull(Gql.ID) },
  output: UserType,
  resolve: (_, { id }) => Users.use((users) => users.find(id)),
  errors: () => ({ message: "You cannot see this user" })
})
```

- **The first argument is the parent,** which is the object that the field is on. A root field of a query or a mutation has none. For the root field of a subscription it is [the event](subscriptions.md).
- **The services stay in the type of the schema.** `execute` and the HTTP route need the services of all resolvers, and TypeScript refuses to run them until you provide each one.
- **A property needs no resolver.** `Gql.property("name", ...)` reads it from the parent.
- **A resolver does not see what the client selects below its field.** For data that is costly to read, make a field with a resolver of its own, and read many of them together with a [loader](loaders.md).

There are two places to provide a service:

| The service | Provide it | Example |
|---|---|---|
| Is the same for everyone, such as a pool of connections | Once, when the application starts | `Users` |
| Belongs to one request | For each request, with [the option `services`](http.md#services-of-a-request) of the HTTP route, or around `execute`: `Effect.provideService` for a value, and `Effect.provideServiceEffect` for [a loader](loaders.md), so that each request gets a new one | The viewer, a loader |

## Run a document

`compile` checks your schema. It fails with an `InvalidSchemaError`, whose message names each mistake. Compile once, when the application starts, and give the result to `execute` for each request:

```ts
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { api, users } from "./schema.ts"

const program = Effect.gen(function*() {
  const compiled = yield* Gql.compile(api)
  return yield* Gql.execute(compiled, {
    document: "query Ada { user(id: 1) { name } } query Nobody { user(id: 2) { name } }",
    operationName: "Nobody"
  })
})

console.log(JSON.stringify(await Effect.runPromise(program.pipe(Effect.provide(users)))))
```

This prints:

```json
{"data":{"user":null}}
```

`execute` never fails:

- **A request that cannot run** gives `errors` without `data`, and no resolver runs. That is a document that is not valid, an operation that does not exist, or a variable that does not fit.
- **An error in a resolver** gives `errors` next to the `data` of the other fields. [Errors](errors.md) says what they have.
- **When you interrupt `execute`,** it interrupts its resolvers.

A large request is not synchronous, also when all its resolvers are. So `Effect.runSync` works for small requests only.

### Check a document first

`prepare` checks a document without running it. Use it to run a document more than once, or to look at it before it runs. It fails with an `InvalidRequestError`, which has the errors for the client and the `phase` that found them:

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

The object with `document` and `operationName` is new after 0.1.0-beta.0. In that version [`prepare` takes them one by one](upgrading.md#after-010-beta0).

After 0.1.0-beta.0, the operation also says what it is:

- `operation.type` is `"query"`, `"mutation"` or `"subscription"`. The first two are for `execute`, and the last one is for [`subscribe`](subscriptions.md).
- `operation.name` is the name that the client gave it, and is absent without one. It proves nothing about what the operation does or who sends it.

## What a document can use

| Supported | Not supported yet |
|---|---|
| Queries and mutations with names, more than one operation in a document, aliases | Subscriptions over WebSocket |
| [Subscriptions](subscriptions.md), after 0.1.0-beta.0, in your own process or as server-sent events | |
| Arguments with literals, lists, input objects and variables, and defaults of all of these | |
| Objects, interfaces, unions, lists, enums, the five built-in scalars and your own | |
| Merging of fields with the same response key, fragments, and `__typename` | |
| `@skip`, `@include`, and directives of your own | |
| [`@defer` and `@stream`](defer-and-stream.md), with a response in parts, experimental and after 0.1.0-beta.0 | |
| Introspection with `__schema` and `__type` | |

The whole document is checked before anything runs. [SUPPORT.md](../SUPPORT.md#what-it-leaves-out) has what the library leaves out.

## Mutations

A mutation is a field like any other, below `mutation`:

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
- When you interrupt `execute`, the root field that runs is interrupted, and the later ones do not start.

**Nothing undoes the writes of the root fields that ran before.** The library has no transactions: two root fields are two writes, also in one document. When writes belong together, make them one root field, and use a transaction of your database inside its resolver. [The database example](../examples/database/README.md) does that.

An interruption, such as a deadline or a client that disconnects, can stop a resolver between two effects. Wrap what has to end in `Effect.uninterruptible`.

A document can have a query and a mutation, and `operationName` picks one. The library runs either of them, so a server of your own that accepts `GET` requests has to refuse mutations there, with the `type` of a [prepared operation](#check-a-document-first) after 0.1.0-beta.0. The [HTTP route](http.md) does that.

If a field reads what an earlier root field wrote, and a loader sits in between, tell the loader: see [After a write](loaders.md#after-a-write).

## Work that goes on after the response

Work that a resolver starts with `Effect.forkChild` and does not wait for, such as sending a mail, does not outlive the operation. It is interrupted, and has ended when `execute` returns or a subscription gives the result of the event. In a mutation that is at the latest when its root field is complete, before the next one starts. Work that is uninterruptible is waited for. [In 0.1.0-beta.0](upgrading.md#after-010-beta0) the root fields of a mutation are different.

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

## Do not change the arguments

Copy an array or an object of the arguments before you change it: `ids.toSorted()` instead of `ids.sort()`, and `{ ...filter, ids }` instead of a new value for `filter.ids`.

- **The value of a variable is frozen,** because all fields that use the variable get the same value. A resolver that changes one of its arrays or plain objects fails with a `TypeError`, which the client sees as a [masked error](errors.md). The `literal` function of [a scalar of your own](schema.md#scalars-of-your-own) also gets frozen variables. The events of a subscription share its variables too.
- **Code that is not in strict mode gets no error** when it sets a property, and nothing changes then.
- **An instance of a class that a codec made is not frozen.** A change of it reaches the other fields.
- **Equal parts of one default** can be the same object.

In 0.1.0-beta.0 nothing of a variable is frozen, and a change reaches the other fields.
