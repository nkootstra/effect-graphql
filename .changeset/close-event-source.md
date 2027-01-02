---
"@nkootstra/effect-graphql": patch
---

The documentation says how to use the `EventSource` of a browser with a subscription. It has to be closed after `complete`, because it otherwise sends its request again without end.
