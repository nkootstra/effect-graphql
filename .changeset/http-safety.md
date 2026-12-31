---
"@nkootstra/effect-graphql": minor
---

Make the HTTP route safe for a public server by default. A page of another website cannot use the endpoint until its origin is in `allowedOrigins`, and an operation is interrupted after 30 seconds. Change `timeout` if you have slower queries.
