---
"@nkootstra/effect-graphql": minor
---

The HTTP route sends subscriptions as server-sent events, in the distinct connections mode of the GraphQL over Server-Sent Events Protocol. It does so for each schema that has subscriptions, and nothing changes for others. The new option `keepAlive` says how often it sends a line that keeps the connection open, and `maxSubscriptionDuration` how long a subscription may last. The `services` layer is built when a client subscribes and again for each event. A client that leaves an event waiting for the time of `timeout` loses its subscription.
