---
---

A fix for the `errors` policy, which is not released yet: a message that is not a string, which a cast or `any` can hide from TypeScript, is now a masked error of the field. It could stop the whole operation, or reach the client.
