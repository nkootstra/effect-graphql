---
"@nkootstra/effect-graphql": patch
---

The events of a subscription share its variables, which are decoded once and frozen. So large variables do not make each event slower. Copy an array or an object of the arguments before you change it.
