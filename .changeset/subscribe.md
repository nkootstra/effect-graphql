---
"@nkootstra/effect-graphql": minor
---

`Gql.subscribe` runs a subscription in your own process. It gives the response for a client whose subscription cannot start, or a `Stream` with one result for each event. Each event runs as an operation of its own, and an error in one leaves the others alone. All events share the variables, which are decoded once and frozen. The option `services` is a layer that is built for the source and again for each event, and `timeout` limits how long each may take. The stream fails with the new `SubscriptionError` when the source fails. The metric `graphql_operation_duration` counts each event with the type `subscription`.
