---
"@nkootstra/effect-graphql": minor
---

**The variables of a query or a mutation are now frozen,** as those of a subscription are. All fields that use the same variable get the same value, so a resolver that changed it also changed what the others received. Such a resolver now fails with a `TypeError`, which the client sees as a masked error. The `literal` function of a scalar of your own gets frozen variables too.

Copy an array or an object of the arguments before you change it: `ids.toSorted()` instead of `ids.sort()`, and `{ ...filter, ids }` instead of a new value for `filter.ids`. The object with variables that you pass to `execute` is not frozen, and neither is an instance of a class that a codec makes.

The frozen copy has a price, once for each request: a variable with 250 input objects of 4 values takes about 0.15 ms and 190 KB more.
