# Observe requests

The library uses the spans, metrics and logs of Effect. Your application chooses the exporter, for example `OtlpTracer` and `OtlpMetrics` of `effect/observability`. Without one, nothing leaves the process.

- [Spans](#spans)
- [Metrics](#metrics)
- [Logs](#logs)
- [Hide the document of a GET](#hide-the-document-of-a-get)

## Spans

| Span | What it covers |
|---|---|
| `GraphQL.compile` | Compiling a schema |
| `GraphQL.prepare` | Parsing and checking a document |
| `GraphQL.operation` | Running an operation, also with [all its parts](defer-and-stream.md), with the attributes `graphql.operation.type`, `graphql.operation.outcome` and, if the client gave one, `graphql.operation.name` |
| `GraphQL.execute` | All of `Gql.execute`, around the two before |
| `GraphQL.subscribe` | Starting a subscription. It ends when the stream is there, and each event then has a `GraphQL.operation`. After 0.1.0-beta.0 |

A field has no span of its own, because a response can have thousands of them. Give your services spans with `Effect.fn`, and these show up below the operation.

A span can have text of the client: the name of the operation, and in a `GraphQL.prepare` that failed the errors for the client, which name parts of its document.

## Metrics

| Metric | Labels | What it says |
|---|---|---|
| `graphql_operation_duration` | `type`, `outcome` | How long operations took, in milliseconds, and how many ran |
| `graphql_requests_refused` | `reason` | Documents and variables that the library refused before a resolver ran. `Gql.prepare` counts too, when you call it yourself |
| `graphql_batch_size` | | How many requests a loader gave to its resolver together |
| `graphql_subscriptions_open` | | How many subscriptions are open now, as a gauge. After 0.1.0-beta.0 |
| `graphql_subscription_duration` | `outcome` | How long subscriptions were open, in milliseconds, and how many ended. After 0.1.0-beta.0 |

- `type` is `query`, `mutation` or, after 0.1.0-beta.0, `subscription`. An operation of the last one is one event.
- `outcome` of an operation is `success`, `partial` (data with errors), `failed` (no data left), `stopped` (by `limits.work`), `interrupted` (by a client that left, or a deadline) or `defect`.
- **An operation with parts** is counted once, with the outcome of all parts together: `partial` when one of them has an error, `stopped` when `limits.work` ended it, and `interrupted` when the `timeout` did. Its span and its duration last until the last part is ready. They include the time in which the client has not taken an earlier result, because nothing new starts then. So a slow client makes them longer, up to the `timeout`. The time for the last part, and for a response without parts, is not in them. For `HEAD` only the first result runs, so the outcome is that of the first result.
- `outcome` of a subscription is `complete` (its source ended), `failed` (its source or its services failed), `interrupted` (its client left or did not read, or its longest duration was over) or `defect` (the services of an event died). A source that dies is `failed`, because its stream then fails with a `SubscriptionError`. When you run the stream yourself, how you end it counts too: `interrupted` when you take no more results, and `failed` or `defect` when what you do with a result fails or dies. The operations of the events have their own outcomes.
- `reason` is `parse`, `validate`, `select`, `variables`, `work` or, after 0.1.0-beta.0, `operation` for one of a type that does not run there: a subscription for `execute`, and a query or a mutation for `subscribe`. What the HTTP route refuses for another reason, such as the origin or the method, is not in it. The span of the request has its status.

No label has a text of the client, not even the name of an operation. A metric keeps every combination of its labels, so a client could fill the memory with those.

## Logs

When a resolver fails with something that the client may not see, the log has its cause and the annotation `graphql.field`, such as `User.name`. A cause can have personal data in it, so protect the log as you protect the data. Each field that fails has its own entry, so when a service is away, one short query on a long list can write megabytes. Limit that in your logger, or where the log goes.

## Hide the document of a GET

**Over HTTP, `GET` requests have the document and the variables in their URL.** The span that Effect makes for each request records that URL, and so do most proxies. Hide these parameters around the server. `route.ts` is in [Services of a request](http.md#services-of-a-request):

```ts
import { Layer } from "effect"
import { HttpRouter, UrlParams } from "effect/http"
import { route } from "./route.ts"

const redacted = Layer.succeed(UrlParams.CurrentRedactedNames, ["query", "variables", "extensions"])

const server = HttpRouter.serve(route).pipe(Layer.provide(redacted))
```

This replaces the default list of Effect, which has the signatures of a few cloud services. Add these names again if your URLs have them.

This is for your traces only. A proxy can have the whole URL in its logs too, so leave it out in the settings of that proxy.
