# Support

This page says what works today. It is checked against the conformance results in CI.

## GraphQL

The library targets the September 2026 editions of the [GraphQL specification](https://spec.graphql.org/September2026/) and [GraphQL over HTTP](https://http-spec.graphql.org/September2026/).

| Capability | Status | Planned for |
|---|---|---|
| Field execution, lists and null propagation | Supported | writes and batching |
| Response format and serialization | Supported | query coverage |
| Parsing | Supported | query coverage |
| Operation selection and input coercion | Supported | query coverage |
| Document validation | Supported | query coverage |
| Schema definition and validation | Supported | query coverage |
| Introspection and SDL printing | Supported | query coverage |
| Schema coordinates | Not implemented | not planned |
| Mutations | Supported | writes and batching |
| GraphQL over HTTP | Supported | first beta |
| Subscriptions | Not implemented | after the first beta |

Passing tests do not prove full compliance with the specification. A capability is "Partly supported" when the library passes some of its cases, and becomes "Supported" when every section it covers has a passing case.

What works today is a query or a mutation over objects, interfaces, unions, lists, enums, the five built-in scalars and custom ones, with aliases, arguments, input objects, variables, defaults, fragments, directives, introspection and more than one operation in a document. `toSDL` prints the schema. The library does not support subscriptions yet. A schema cannot declare them, so a document that has one is not valid, and nothing in it runs. The [package README](packages/graphql/README.md#what-a-document-can-use) has the full list.

GraphQL over HTTP has an import of its own, `@nkootstra/effect-graphql/http`, for servers that use the `HttpRouter` of Effect. CI sends every HTTP case to it over a real connection. The [package README](packages/graphql/README.md#what-a-client-gets) says for each kind of request whether the specification or the library decides about the response. It refuses requests from the pages of other websites unless you allow these, and has a deadline and limits for each request. It does not limit how many requests a client may send, and it has no metrics yet. The statuses 414 and 431 depend on the server that you choose.

The table has one exception, which is part of document validation. The library does not check the values that variables have at runtime in the arguments of a directive that the application declares, because it never reads them. So a variable that is `null` for an argument that cannot be null is no error there, although section 5.8.5 asks for one.

SDL import, federation, persisted operations, file uploads and a GraphQL client are not planned for the first release.

## Runtime

| Dependency | Tested versions |
|---|---|
| Node | 22.18.0, 22.24.0, 24.11.0, 24.24.0, 26.0.0, 26.15.1 |
| Effect | 4.2.2, the lowest supported version, and 4.2.3, the newest one that is tested |
| TypeScript | 5.9.3, 6.0.3, 7.1.2 |

The package is ESM only. CI installs the packed library in a new project for each of these Node, Effect and TypeScript versions. Effect marks its HTTP modules as unstable, so a minor release of Effect can change what `@nkootstra/effect-graphql/http` builds on. The main import does not use them. The tests over HTTP need Node 22.19 for the server of `@effect/platform-node`, and the import itself does not. The test suites of the library run with 4.2.3. One more job repeats them with 4.2.2, on Node 22.19.0 and 26.15.1.
