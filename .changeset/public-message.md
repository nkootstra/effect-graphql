---
---

A fix for the `errors` policy, which is not released yet: a message that is not a string, which only a cast allows, is now a masked error of the field. It could stop the whole operation, or reach the client.
