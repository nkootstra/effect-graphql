---
"@nkootstra/effect-graphql": minor
---

Add `Gql.enum` for enums and `Gql.scalar` for custom scalars, for both output and arguments.

An enum maps the names that clients see to the values that resolvers use. A custom scalar takes a `Schema` codec, which decodes what a client sends and encodes what a resolver returns, and an optional `literal` function that reads values written in a document. Literals of custom scalars are checked before anything runs, like all others, except those with a variable inside. Their codec reads them when the field runs. An input object with the same field twice is now reported as such.
