---
"@nkootstra/effect-graphql": minor
---

Clients can read the schema with `__schema` and `__type`, with descriptions, defaults, deprecations and directives.

Inside `__schema` and `__type`, a document can select at most two lists inside each other, not counting `types` and `directives`, because types refer to each other in circles.

`compile` now refuses a default, or an argument of an applied directive, that the GraphQL language cannot express. An example is an object with the key `a-b` for a custom scalar. It also refuses one that the `literal` function of the scalar does not read as the same value, and one that takes more than 1,000,000 characters in the GraphQL language, also when it is only a long `String`. A description, a deprecation reason or a URL has to be valid Unicode.
