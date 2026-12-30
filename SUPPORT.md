# Support

This page says what works today. It is checked against the conformance results in CI.

## GraphQL

The library targets the September 2026 editions of the [GraphQL specification](https://spec.graphql.org/September2026/) and [GraphQL over HTTP](https://http-spec.graphql.org/September2026/).

| Capability | Status | Planned for |
|---|---|---|
| Field execution, lists and null propagation | Partly supported | query coverage |
| Response format and serialization | Partly supported | query coverage |
| Parsing | Partly supported | query coverage |
| Operation selection and input coercion | Partly supported | query coverage |
| Document validation | Partly supported | query coverage |
| Schema definition and validation | Partly supported | query coverage |
| Introspection and SDL printing | Not implemented | query coverage |
| Schema coordinates | Not implemented | not planned |
| Mutations | Not implemented | writes and batching |
| GraphQL over HTTP | Not implemented | first beta |
| Subscriptions | Not implemented | after the first beta |

Passing tests do not prove full compliance with the specification. A capability is "Partly supported" when the library passes some of its cases, and becomes "Supported" when every section it covers has a passing case.

What works today is a query over objects, lists and the five built-in scalars, with aliases, arguments, variables, defaults and more than one operation in a document. The library does not support fragments, directives, `__typename` or other introspection, input objects, enums, interfaces, unions and custom scalars yet. A document that uses one of them is refused, and nothing in it runs. The error names the feature, except for an enum value or an input object that is given to an argument of another type: that is an ordinary validation error. The [package README](packages/graphql/README.md#what-a-query-can-use) has the full list.

The library has no HTTP support. [`examples/http`](examples/http/README.md) shows how an application can serve one route for `POST` requests itself. That code is not part of the package, and its documentation lists what it lacks. CI runs the HTTP cases with it that need no missing feature. They say nothing about the library, so its row above stays "Not implemented".

SDL import, federation, persisted operations, file uploads and a GraphQL client are not planned for the first release.

## Runtime

| Dependency | Tested versions |
|---|---|
| Node | 22.18.0, 22.24.0, 24.11.0, 24.24.0, 26.0.0, 26.15.1 |
| Effect | 4.2.2, which is both the lowest supported and the newest release |
| TypeScript | 5.9.3, 6.0.3, 7.1.2 |

The package is ESM only. CI installs the packed library in a new project for each of these Node, Effect and TypeScript versions.
