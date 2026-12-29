---
"@nkootstra/effect-graphql": minor
---

Declare a schema with `schema`, `object`, `field`, `property`, `list`, `nonNull`, `String` and `ID`, and check it with `compile`.

Types and fields infer from each other. A resolver receives its parent and its decoded arguments, has to return what its output type accepts, and needs an `errors` policy when it can fail: a function, or `mask` to tell clients nothing. The services that resolvers need stay in the type of the schema. `compile` fails with an `InvalidSchemaError` that lists the problems with their places.

This is the first public API, so there is nothing to migrate. The package cannot run queries yet.
