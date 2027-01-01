---
"@nkootstra/effect-graphql": minor
---

- `compile` and the HTTP `route` have an option `introspection`. With `false`, a document that asks for `__schema` or `__type` is not valid, and the error is at that field. `__typename` stays. Introspection is on by default, as before. Turning it off makes the schema harder to read and protects no data: names can be guessed, and other errors still name types, arguments and fields.
- The operation that `prepare` returns has the `name` that the document gives it. It is absent for an operation without a name. The client chooses it, so do not use it as proof of anything.
