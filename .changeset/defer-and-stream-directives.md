---
"@nkootstra/effect-graphql": minor
---

A schema can list the directives `@defer` and `@stream`, as in `Gql.schema({ query, directives: [Gql.defer, Gql.stream] })`. They are experimental: they come from [a proposal](https://github.com/graphql/graphql-spec/pull/1110) that is not in the GraphQL specification yet, and can change in a minor version. The library checks how a document uses them. It does not send a response in parts yet, and gives one complete result, which the proposal allows. Without this, a schema does not have them, and a document that uses them is refused as before.

**The names `defer` and `stream` are now reserved.** A schema with a directive of your own that has one of these names no longer compiles. Give it another name, also in the documents of your clients, or use `Gql.defer` or `Gql.stream` when you meant the directive of the proposal.
