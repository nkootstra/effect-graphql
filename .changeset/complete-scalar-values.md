---
"@nkootstra/effect-graphql": patch
---

A valid value of a built-in scalar or an enum is completed directly, without handlers for the success and the failure of its codec. What a response has, its errors, and what `limits.work` counts stay the same. On one machine (Apple M1 Pro, Node 24), objects with resolvers and nested objects allocate about 3% less.
