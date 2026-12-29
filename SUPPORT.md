# Support

This page says what works today. It is checked against the conformance results in CI.

## GraphQL

The library targets the September 2026 editions of the [GraphQL specification](https://spec.graphql.org/September2026/) and [GraphQL over HTTP](https://http-spec.graphql.org/September2026/).

| Capability | Status | Planned for |
|---|---|---|
| Field execution, lists and null propagation | Not implemented | typed kernel |
| Response format and serialization | Not implemented | typed kernel |
| Parsing | Not implemented | text queries |
| Operation selection and input coercion | Not implemented | text queries |
| Document validation | Not implemented | query coverage |
| Schema definition and validation | Not implemented | query coverage |
| Introspection and SDL printing | Not implemented | query coverage |
| Schema coordinates | Not implemented | not planned |
| Mutations | Not implemented | writes and batching |
| GraphQL over HTTP | Not implemented | first beta |
| Subscriptions | Not implemented | after the first beta |

Passing tests do not prove full compliance with the specification. A capability becomes "Supported" when every section it covers has a passing case.

SDL import, federation, persisted operations, file uploads and a GraphQL client are not planned for the first release.

## Runtime

| Dependency | Tested versions |
|---|---|
| Node | 22.18.0, 22.24.0, 24.11.0, 24.24.0, 26.0.0, 26.15.1 |
| Effect | 4.2.2, which is both the lowest supported and the newest release |
| TypeScript | 5.9.3, 6.0.3, 7.1.2 |

The package is ESM only. CI installs the packed library in a new project for each of these Node, Effect and TypeScript versions.
