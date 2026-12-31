---
"@nkootstra/effect-graphql": patch
---

The object of a response is built from the values of its fields, without a pair of key and value for each of them. An operation on nested objects, or on 1,000 objects with six properties, needs about 6% fewer instructions and allocates 3 to 4% fewer bytes than before, on one machine (Apple M1 Pro, Node 24).
