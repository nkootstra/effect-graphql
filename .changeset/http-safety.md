---
"@nkootstra/effect-graphql": minor
---

The defaults of the HTTP route are for a public server. A page of another website cannot use the endpoint until its origin is in `allowedOrigins`, and an operation is interrupted after 30 seconds. Change `timeout` if you have slower queries.
