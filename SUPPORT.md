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
| Schema coordinates | Supported | after the first beta |
| Mutations | Supported | writes and batching |
| GraphQL over HTTP | Supported | first beta |
| Subscriptions | Supported | after the first beta |

Passing tests do not prove full compliance with the specification. A capability is "Partly supported" when the library passes some of its cases, and becomes "Supported" when every section it covers has a passing case.

What works today is a query or a mutation over objects, interfaces, unions, lists, enums, the five built-in scalars and custom ones, with aliases, arguments, input objects, variables, defaults, fragments, directives, introspection and more than one operation in a document. `toSDL` prints the schema. After 0.1.0-beta.0, `resolveCoordinate` finds what a schema coordinate names. Subscriptions are not in 0.1.0-beta.0: there a schema cannot declare them, so a document that has one is not valid, and nothing in it runs. The next beta runs them in your own process, with `Gql.subscribe`, and over HTTP as [server-sent events](packages/graphql/README.md#subscriptions-over-http). The [package README](packages/graphql/README.md#what-a-document-can-use) has the full list.

GraphQL over HTTP has an import of its own, `@nkootstra/effect-graphql/http`, for servers that use the `HttpRouter` of Effect. CI sends every HTTP case to it over a real connection. The [package README](packages/graphql/README.md#what-a-client-gets) says for each kind of request whether the specification or the library decides about the response. It refuses requests from the pages of other websites unless you allow these, and has a deadline and limits for each request. It does not limit how many requests a client may send. The statuses 414 and 431 depend on the server that you choose.

### What it leaves out

- **A schema from text.** You declare a schema in code, because its types, services and errors come from there. `toSDL` writes the text for other tools.
- **The syntax tree of a document, and validation rules of your own.** The library checks and runs a document without showing its tree, so that the tree can change without breaking your code. Tools can build a schema from the text of `toSDL` with [the `graphql` package](https://www.npmjs.com/package/graphql), to check documents with their own rules or to compare two versions of the schema. That package does not know the limits of this library, so in a server of your own, call `prepare` before you give it a document. The HTTP route has no place for such rules.
- **What a query selects, inside a resolver.** A resolver gets its parent and its arguments, so what it returns does not depend on the fields that a query selects below it. For data that is costly to read, make a field with a resolver of its own, and read many of them at once with a [loader](packages/graphql/README.md#batching).
- **Other keys in the `extensions` of an error.** After 0.1.0-beta.0 an error can have [a code](packages/graphql/README.md#what-clients-see-of-an-error). It has nothing else there, so that nothing becomes public by accident.
- **Arguments of fragments.** They are a proposal, and not in the specification.
- **Federation, persisted operations, file uploads and a GraphQL client.** These are not planned for the first release.

## Runtime

| Dependency | Tested versions |
|---|---|
| Node | 22.18.0, 22.24.0, 24.11.0, 24.24.0, 26.0.0, 26.15.1 |
| Effect | 4.2.2, the lowest supported version, and 4.2.3, the newest one that is tested |
| TypeScript | 5.9.3, 6.0.3, 7.1.2 |

The package is ESM only. CI runs on Linux only. It installs the packed library in a new project for each of these Node, Effect and TypeScript versions. Effect marks its HTTP modules as unstable, so a minor release of Effect can change what `@nkootstra/effect-graphql/http` builds on. The main import does not use them. The tests over HTTP need Node 22.19 for the server of `@effect/platform-node`, and the import itself does not. The test suites of the library run with 4.2.3. One more job repeats them with 4.2.2, on Node 22.19.0 and 26.15.1.

## Upgrades

Until version 1.0, a new minor version can change the API, and so can each beta of `0.1.0`. The [changelog](packages/graphql/CHANGELOG.md) names every such change and what to do. Install with `--save-exact`, as the README does, so that an upgrade is your own decision.

These are the API: what the two imports export with its types, the default of each option, the statuses and headers of HTTP, the names and labels of the metrics, and the names and attributes of the spans. The text of an error message can change in any version, so do not let a program depend on it.

A minor version can add members to a union that you read, such as `phase` of an `InvalidRequestError`, `kind` of a `SchemaElement` or a `Literal`, and `type` of an operation. The same goes for the labels `outcome` and `reason` of the metrics. So give a `switch` over one of these a default.

The lowest supported version of Effect only goes up in a minor version of the library. npm accepts a newer version of Effect than the ones listed above, although nobody has tested it with the library. Run your own tests before you take one.

## Known gaps

- Subscriptions over WebSocket are not supported, and neither is the single connection mode of server-sent events.
- Responses in parts are experimental. After 0.1.0-beta.0, a schema can list [the directives `@defer` and `@stream`](packages/graphql/README.md#defer-and-stream), which come from [a proposal](https://github.com/graphql/graphql-spec/pull/1110) that is not in the specification. `Gql.executeIncrementally` and the HTTP route then send parts, and `Gql.execute` gives one complete response. All of this can change in a minor version, and the table above does not count it. Over HTTP there is one format, `multipart/mixed` with `incrementalSpec=v0.2`. The older format of 2022 and parts as server-sent events are not supported, and neither are parts for the events of a subscription. A resolver cannot return the items of a list one by one.
- There is no limit on the number of requests or open subscriptions of a client. Put one in front of the route.
- The library has no transactions and no authentication. The README shows where yours belong.
- The span that Effect makes for each HTTP request has the whole URL, and so the document and the variables of a `GET`, until you [hide these](packages/graphql/README.md#observe-requests).
- `limits.work` counts an object once that a custom scalar returns in several places of one value, although the response has it in each of them.

## Questions and bugs

[Open an issue](https://github.com/nkootstra/effect-graphql/issues) with the versions of the library, Effect, Node and TypeScript, and the smallest schema and document that show the problem. Report a vulnerability [in private](SECURITY.md).
