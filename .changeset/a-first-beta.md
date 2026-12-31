---
"@nkootstra/effect-graphql": minor
---

This is the first beta: a GraphQL engine for queries and mutations in which every resolver is an Effect.

- **Schema:** you declare it in code. A resolver gets its parent and its arguments with their types, the type of the schema has the services that its resolvers need, and a resolver that can fail needs a policy for what a client sees.
- **Requests:** `execute` runs text documents with fragments, directives, variables and introspection, as in the September 2026 edition of GraphQL. [SUPPORT.md](https://github.com/nkootstra/effect-graphql/blob/main/SUPPORT.md) has what is missing.
- **HTTP:** `@nkootstra/effect-graphql/http` serves the schema with the `HttpRouter` of Effect.
- **Limits:** the size and the depth of a document and the work of a request are bounded by default. Over HTTP, the size of the body and the time are too.

Subscriptions do not exist yet. The entries below have the details, and there is nothing to migrate.
