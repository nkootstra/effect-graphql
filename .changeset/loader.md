---
"@nkootstra/effect-graphql": minor
---

`Gql.loader(resolver)` makes a cache for one operation in front of a `RequestResolver` of Effect. Fields that run at the same time read their keys in one batch, and each key once. It returns a `Cache`, so `Cache.invalidate` makes a later field of a mutation see what an earlier one wrote.

A loader interrupts a batch when nothing waits for it any more, except a read that operations share through `RequestResolver.withCache`. `RequestResolver.asCache` does not do that. Make a loader for each operation, because it does not know who asks. When each field needs one key, a batch has at most as many keys as `concurrency` allows resolvers, which is 16 by default.
