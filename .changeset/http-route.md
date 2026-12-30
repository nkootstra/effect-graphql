---
"@nkootstra/effect-graphql": minor
---

Add `@nkootstra/effect-graphql/http`, which serves a schema over HTTP with the `HttpRouter` of Effect. `route` follows the September 2026 edition of GraphQL over HTTP. It answers queries with `GET` and `POST`, and mutations with `POST` only. It builds the services of each request separately and interrupts the operation of a client that disconnects.

A response with both data and errors has the status 294. Set `partialSuccessStatus: 200` for clients or proxies that do not know it.

The defaults are safe for a public server. A page of another website cannot use the endpoint until its origin is in `allowedOrigins`, a body may have 256 KiB, and an operation is interrupted after 30 seconds. Change `timeout` if you have slower queries.
