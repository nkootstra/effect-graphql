---
"@nkootstra/effect-graphql": minor
---

`execute` no longer asks for services that only the source and the resolver of a subscription use. The types `SchemaDefinition`, `CompiledSchema` and `SubscriptionField` have a second parameter for that, with the services that a query or a mutation can need. It has a default, so a type that you wrote with one parameter still works and asks for all services.
