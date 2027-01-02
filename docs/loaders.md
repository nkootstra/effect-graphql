# Loaders

A list of posts that each load their author asks the backend once for each post. With a loader, the fields ask together, in one read.

- [Make a loader](#make-a-loader)
- [A loader for each operation](#a-loader-for-each-operation)
- [When a batch forms](#when-a-batch-forms)
- [After a write](#after-a-write)
- [What may be in one batch](#what-may-be-in-one-batch)
- [When a request is interrupted](#when-a-request-is-interrupted)

## Make a loader

A loader is a `Cache` of Effect in front of a `RequestResolver` of Effect. This one uses `findMany` of the `Users` in [the package README](../packages/graphql/README.md#run-a-query):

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

- **`GetUser` is one request,** with its key, its result and its error. `RequestResolver.make` gets all requests of a batch.
- **Complete each request by its key,** as above, and not by its position: a backend can return rows in another order, or leave some out.
- **One request can fail alone.** `Exit.fail` gives it an error, and the others keep their result. When the whole resolver fails, all requests that have no result yet get that error. Each field has its own error, with its own path.

## A loader for each operation

**A loader that two users share gives the data of one to the other.** It answers from memory without asking who wants to know. So make a new one for each operation:

- **Over HTTP,** add it to the option `services`, next to [the viewer](http.md#services-of-a-request):

```ts
import { Layer } from "effect"
import * as GqlHttp from "@nkootstra/effect-graphql/http"
import { UserLoader } from "./loader.ts"
import { viewer } from "./viewer.ts"
import { api } from "./schema.ts"

const route = GqlHttp.route(api, { path: "/graphql", services: Layer.merge(viewer, UserLoader.layer) })
```

- **In your own process,** put `withLoader` from `loader.ts` around each `execute`. It uses `Effect.provideServiceEffect`, which makes a new loader each time.

These do not make a new one each time:

- **A loader in the layer of your application.** All requests then share it. `Effect.provide` with `UserLoader.layer` also does not make one when an outer layer has built the same one before.
- **`Effect.cached(makeUserLoader)`,** which makes one loader and gives it to all operations.

The `RequestResolver` can be shared, because each loader keeps its own batches. One that remembers results itself, such as that of `RequestResolver.withCache`, also shares those between all operations.

## When a batch forms

Fields that run at the same time and ask for a key before the resolver starts are in one batch. No timer is involved. The fields of a batch do not have to be in one list, or at one level of the query.

- **`concurrency` limits how many fields wait together.** A field counts as running while it waits for its batch. So with [the default of 16](security.md#limits), a list of 50 posts that each need one key takes four reads, of 16, 16, 16 and 2 keys. With a `concurrency` of 1, each of these reads has one key. Raise it to get larger batches, but remember that it also limits all other resolvers. There is no value for "no limit"; use a large number.
- **A key is read once.** Fields that ask for a key that the loader has, or is reading, get the same result. That holds for a failure too.
- **A resolver can ask for more than one key,** for example with `Effect.forEach` and its option `concurrency: "unbounded"`. All of them are in the batch, whatever the `concurrency` of the schema is.
- **A resolver that does something else first comes later,** and is then in another batch.
- **Large requests take turns.** After about 1,000 objects and selections a request lets others run, and what comes after that is in another batch. With one field below each item of a list and a very high `concurrency`, a batch has at most 500 keys.
- **Long arguments make batches smaller.** The values in the arguments of a field count for a turn too, except for the first 10. Send a long argument as one variable to avoid this, because a variable is decoded once. The first 10 may also count after a value for a [scalar of your own](schema.md#scalars-of-your-own) whose codec waits for something. With two lists of 3 numbers after such a value, or as defaults, 150 keys came in two batches instead of one.

None of these is a maximum that a backend can rely on. `RequestResolver.batchN` sets one. `RequestResolver.makeGrouped` splits a batch by a key.

## After a write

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

## What may be in one batch

A loader answers a field from memory, so a check inside its resolver does not run again for the next field. [Check in the field](security.md#authorization), before `Cache.get`, or put everything that the answer depends on in the request. Two requests are the same only when all their fields are equal:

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

## When a request is interrupted

When nothing waits for a batch any more, because its operation is interrupted or a failure made its fields useless, the loader interrupts it. The operation ends after the batch has cleaned up, so a read that is `Effect.uninterruptible` holds it up.

That is what `Gql.loader` adds to `RequestResolver.asCache`, where the batch goes on. `RequestResolver.withCache` is not a replacement either: it remembers for all operations together, and cannot forget one key after a write.

- **Work after the answers can end too,** such as a write to a cache of your own. When one of the fields has left the batch, the batch is interrupted as soon as it has answered the others, because the library cannot know whether the rest is for the field that left. Do such work before the last `completeUnsafe`, or wrap it with the answers in `Effect.uninterruptible`.
- **A shared read through `RequestResolver.withCache` goes on.** When a second lookup, mostly of another operation, has waited for a read of the first one, Effect lets that read go on until the backend answers, also when nothing waits for it any more. Such an operation does not wait for the read when it is interrupted. Give the backend a deadline of its own there, with `Effect.timeout` inside the resolver, and turn its error into one of the request. `withCache` remembers failures too, so later operations also get that error, until the key is dropped for others.
