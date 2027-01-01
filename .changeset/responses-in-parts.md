---
"@nkootstra/effect-graphql": minor
---

A schema that lists `@defer` or `@stream` can send a response in parts. This is experimental, as the directives are, and can change in a minor version.

- **In your own process,** the new function `executeIncrementally` gives a `Stream` with a first result and then the parts, when they are ready. It takes the services of the request and a `timeout` for the whole response as options.
- **Over HTTP,** the route sends the parts as `multipart/mixed` to a client whose `Accept` header has `multipart/mixed;incrementalSpec=v0.2`, such as Apollo Client with its `GraphQL17Alpha9Handler`. Every other client gets one complete response. Listing the directives is the only switch, and a proxy in front of the route has to pass on each part at once.

In a response that can come in parts, a null `if` or `initialCount` and a negative `initialCount` are errors of the field. `execute` still does not read these.
