---
"@nkootstra/effect-graphql": minor
---

Run text queries with `execute(compiled, { document, operationName, variables })`. It returns `Effect<ExecutionResult, never, R>`, where `R` has the services that the resolvers of the schema need.

A request that cannot run gives a result with `errors` and without `data`, and none of its resolvers run. `prepare` checks a document and selects its operation without running it, and fails with an `InvalidRequestError`. The operation that it returns can run any number of times with other variables.

A query can use arguments, variables, defaults, aliases and repeated fields, on objects, lists and the five built-in scalars. Fragments, directives, introspection, mutations, subscriptions, input objects and enums are refused with an error.

`compile` takes options: `concurrency` for the resolvers of one request (16 by default), and `limits` for the bytes, tokens, depth and errors of a document. An invalid option is a problem of the `InvalidSchemaError`.
