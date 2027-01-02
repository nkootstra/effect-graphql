# effect-graphql

A type-safe GraphQL server engine built natively on [Effect](https://effect.website) v4.

**This project is in beta, and its API can still change.** The [package README](packages/graphql/README.md) says how to install the library, and has a first query and a first server.

The goal is a server library in which every resolver is an Effect: dependencies come from layers, failures are typed, and interrupting a request releases what it acquired. It parses, validates and executes GraphQL itself, with `effect` as its only runtime dependency.

It is not a GraphQL client. To call an existing GraphQL API from Effect, use the `effect/graphql` module that ships with Effect.

[SUPPORT.md](SUPPORT.md) lists what works today, and the tested versions.

## Repository

| Path | Contents |
|---|---|
| `packages/graphql` | The library, `@nkootstra/effect-graphql` |
| `examples/http` | An HTTP server with one GraphQL route, to run and to read. It has a query, a mutation and a subscription |
| `examples/database` | SQL tables with a loader and a transaction |
| `examples/authentication` | A viewer for each request, authorization in the fields, and tests of a schema with replaced layers |
| `examples/subscriptions` | Messages in rooms, sent to the clients that subscribe |
| `scripts` | Repository checks and the pull request command |
| `test/conformance` | GraphQL cases, and the list of specification sections they cover |
| `test/tooling` | Tests that prove those checks can fail |

## Development

To work on this repository you need Node 22.18 or later in the 22 line, 24.11 or later in the 24 line, or 26.15.1 or later in the 26 line, and [pnpm](https://pnpm.io). The pnpm version is pinned in `package.json`.

```sh
pnpm install
pnpm run setup:hooks
pnpm run check
```

`check` lints, typechecks, tests, runs the native Effect check, compares the conformance cases with the specification, compiles the code in the documents and uses the packed library from a new project. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to propose a change.

## Security

Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
