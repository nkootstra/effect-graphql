---
"@nkootstra/effect-graphql": minor
---

Add `Gql.input` for input objects and `Gql.oneOf` for input objects of which a client gives exactly one field.

Their fields can have defaults, refer to other input objects and refer to the type itself. A resolver receives them typed like its arguments, and `Gql.oneOf` decodes to a union with one member for each field. Compilation refuses an input object that no finite value fits, a default that contains itself, and a default with more than 100,000 parts or 10,000 levels. The limit `depth` now also applies to the lists and input objects inside each variable, so raise it if your clients send lists that are deeper than 64. What a scalar of your own contains does not count, and neither do brackets that a client leaves out around one item.
