---
"@nkootstra/effect-graphql": minor
---

**A root field of a mutation no longer leaves work running that its resolver started with `Effect.forkChild`.** That work is interrupted when the root field is complete, and has ended before the next root field starts and before `execute` returns. Until now it went on until the fiber that called `execute` ended, so a caller that ran many mutations kept all of it. The HTTP route already ended it with the operation, and now it ends with the root field. Fields below a root field, queries and the events of a subscription already ended it.

This affects you when the resolver of a root field of a mutation forks something and answers without waiting for it, such as sending a mail: it can now be interrupted before it is done. If that work is uninterruptible, the mutation now waits for it. Wait for it in the resolver if the client has to know that it worked. If it has to go on after the response, start it with `Effect.forkIn` in a scope of your application, such as the scope of the layer that makes your mailer. Do not use the scope of a layer that is built for each request. [Resolvers and services](https://github.com/nkootstra/effect-graphql/blob/main/docs/resolvers.md#work-that-goes-on-after-the-response) has an example.

A change that such a resolver makes with `Effect.updateServiceScoped` or `Effect.annotateLogsScoped` no longer reaches the root fields after it. Give them what they need with a service, or make them one root field.
