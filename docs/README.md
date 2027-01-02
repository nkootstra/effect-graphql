# Documentation

Start with the [package README](../packages/graphql/README.md). It takes you from an empty directory to a first query and a first HTTP server.

| I want to | Page |
|---|---|
| Declare types, arguments, enums, interfaces and input objects | [Declare a schema](schema.md) |
| Run a query or a mutation, and use services in a resolver | [Resolvers and services](resolvers.md) |
| Decide what clients see when something fails | [Errors](errors.md) |
| Read many objects with one query to my database | [Loaders](loaders.md) |
| Serve the schema, and know who sent a request | [Serve it over HTTP](http.md) |
| Send events to clients | [Subscriptions](subscriptions.md) |
| Send the slow fields of a response later | [`@defer` and `@stream`](defer-and-stream.md) |
| Decide who may see what, and how much a request may cost | [Security and limits](security.md) |
| See what my server does | [Observe requests](observability.md) |
| Test my schema | [Test a schema](testing.md) |
| Give the schema to another tool, or find changes that break clients | [The schema for other tools](tools.md) |
| Take a newer version | [Upgrade](upgrading.md) |

[SUPPORT.md](../SUPPORT.md) says what works today and with which versions. The [examples](../examples) are servers that you can run.

## Words that these pages use

If you know GraphQL and not Effect:

| Word | What it is |
|---|---|
| Effect | A description of work, with the types of its result, of its errors and of the services that it needs. It does nothing until something runs it |
| Service, layer | A service is what an effect needs, such as a database. A layer makes one, and releases it at the end |
| Typed error, defect | A typed error is one that you expect, and it is in the type of the effect. A defect is a mistake in the program, such as a thrown `TypeError` |
| Fiber, interruption | A fiber is a running effect. To interrupt it is to stop it, after which its finalizers run |
| Scope | The time in which something stays open, such as a connection. At its end, the finalizers release it |

If you know Effect and not GraphQL:

| Word | What it is |
|---|---|
| Document, operation | A document is the text that a client sends. It has operations: a query reads, a mutation writes, and a subscription gets events |
| Selection, fragment | A selection is the fields that the client asks of an object. A fragment is a selection with a name or a type, which a document can use in more places |
| Root field | A field where an operation starts, such as `user` in `{ user(id: "1") { name } }` |
| Resolver | The function that gives the value of a field |
| Introspection | A query that asks for the schema itself |

The viewer is the user who sent a request. [Effect](https://effect.website/docs) and [GraphQL](https://graphql.org/learn/) have introductions of their own.

## The examples on these pages

The pages build on one application. Each block is a file of its own, and imports everything that it uses. A file that other blocks import has its name in the first line:

| File | What it has | Where |
|---|---|---|
| `schema.ts` | `User`, the service `Users`, and the first `api` | [Package README](../packages/graphql/README.md#run-a-query) |
| `mutations.ts` | `renameUser` | [Resolvers and services](resolvers.md#mutations) |
| `viewer.ts` | `Sessions`, and `Viewer`, which is who sent the request | [Serve it over HTTP](http.md#services-of-a-request) |
| `route.ts` | The HTTP route with that viewer | [Serve it over HTTP](http.md#services-of-a-request) |
| `loader.ts` | `UserLoader`, and a type `Post` with an author | [Loaders](loaders.md) |
| `subscription.ts` | Messages in rooms | [Subscriptions](subscriptions.md) |
| `parts.ts` | A schema with `@defer` and `@stream` | [`@defer` and `@stream`](defer-and-stream.md) |

Put them in one directory, with the `tsconfig.json` of the README. A function that you have to write yourself is only declared, with `declare const`. Such a block compiles, and fails when something calls that function.
