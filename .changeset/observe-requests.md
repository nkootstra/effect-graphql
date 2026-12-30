---
"@nkootstra/effect-graphql": minor
---

Record what requests do with the spans, metrics and logs of Effect. Each operation has a span `GraphQL.operation`, the metrics `graphql_operation_duration`, `graphql_requests_refused` and `graphql_batch_size` count with labels that a client cannot choose, and the log of a failed resolver names its field.
