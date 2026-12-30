---
"@nkootstra/effect-graphql": minor
---

Add the limit `work`: how many fields and items of lists one request may ask for, 100,000 by default. Before, a small query on lists inside lists could keep a server busy for seconds.

An operation is refused before any resolver runs when it would need more with `listSize` items in each list, 10 by default. One that really needs more is stopped: its resolvers are interrupted, and the response has `data: null` and an error. A mutation keeps the writes that ended before that, and its error says so. Long keys, long texts, the values in your own scalars and errors count too.

If a query that you need now fails with "needs more work than the limit" or "can need more work than the limit", raise `limits.work`, or lower `limits.listSize` when your lists are short. `Number.MAX_SAFE_INTEGER` turns the limit off.
