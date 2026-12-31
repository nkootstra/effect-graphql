---
"@nkootstra/effect-graphql": patch
---

Fields take fewer steps to run: the failure and the value of a resolver are handled in one step instead of two, and so are those of its arguments. You do not have to change anything. On one machine (Apple M1 Pro, Node 24), a list of objects that use a loader needs about 3% fewer instructions and allocates about 3% less. Resolvers with arguments need about 5% fewer instructions, allocate about 6% less and have a median time that is about 7% lower. A mutation allocates about 4% less.
