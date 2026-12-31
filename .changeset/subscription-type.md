---
"@nkootstra/effect-graphql": minor
---

A schema can declare subscriptions, with `Gql.subscription` for each field of the new option `subscription` of `Gql.schema`. Such a field has a source, which is a `Stream` of Effect, and a resolver that runs for each event. Introspection and `toSDL` show them, and `prepare` checks a document with the rules for subscriptions. Nothing runs them yet: `execute` and the HTTP route answer with an error.
