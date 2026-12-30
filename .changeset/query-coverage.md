---
"@nkootstra/effect-graphql": minor
---

A document with a mutation or a subscription is now an ordinary validation error, because the schema has no type for it. `InvalidRequestError` no longer has `unsupported`, because no query uses a feature that is still missing. Remove checks of `error.unsupported`. An `error.phase` of "validate" now covers these documents.
