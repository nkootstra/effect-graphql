---
"@nkootstra/effect-graphql": minor
---

The `errors` policy of a field or a subscription can return a `code` next to the `message`. The response has it as `extensions.code`, so the program of a client can tell errors apart without reading their text. Defects, masked errors and the errors of the library itself have no code.

A policy that returns the error itself, as in `errors: (error) => error`, now also sends the `code` of that error when that is a string. Return only the message there if that code is not for clients.

The type `PublicError` now refuses a `code` that is not a string, and `extensions`. Both were always left out of the response, and still are. When TypeScript refuses a policy that returns an error with one of these, or one that returns a `ResponseError`, write `({ message }) => ({ message })`.
