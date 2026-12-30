---
"@nkootstra/effect-graphql": minor
---

`schema` takes the fields of a mutation: `Gql.schema({ query, mutation: { renameUser } })`. Their services are part of the type of the schema.

Each root field of a mutation is complete, with everything below it, before the next one starts. A root field that makes all of `data` null stops the later ones. Nothing undoes the writes that ran before.

Introspection and `toSDL` have the type of the mutation. An existing schema needs no change.
