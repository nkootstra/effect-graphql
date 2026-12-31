---
"@nkootstra/effect-graphql": minor
---

This is the first beta: a server for GraphQL queries and mutations in which every resolver is an Effect.

- **Schema:** you declare it in code. Types, services and errors of the resolvers follow from it.
- **Requests:** `execute` runs text documents with fragments, directives, variables and introspection, as in the September 2026 edition of GraphQL.
- **HTTP:** `@nkootstra/effect-graphql/http` serves the schema with the `HttpRouter` of Effect.
- **Limits:** the size, the depth and the work of a request are bounded by default. Over HTTP its time is too.

Subscriptions do not exist yet. The entries below have the details, and there is nothing to migrate.
