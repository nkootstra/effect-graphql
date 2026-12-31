---
"@nkootstra/effect-graphql": patch
---

A field that declares no arguments no longer goes through the decoder of arguments. Its resolver still gets an empty object of its own for each call. An operation on a list whose objects have resolvers without arguments needs about 14% fewer instructions and allocates about 20% fewer bytes than before, on one machine (Apple M1 Pro, Node 24).
