---
"@nkootstra/effect-graphql": minor
---

The operation that `prepare` returns has a `type`, which is `"query"`, `"mutation"` or `"subscription"`. So a program can choose between `execute` and `subscribe`, or refuse a mutation, before it runs anything.
