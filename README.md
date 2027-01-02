# effect-graphql

A type-safe GraphQL server engine built natively on [Effect](https://effect.website) v4.

**This project is in beta, and its API can still change.** Start with the [package README](packages/graphql/README.md): it takes you from an empty directory to a first query and a first server. The [documentation](docs/README.md) has a page for each subject.

The goal is a server library in which every resolver is an Effect: dependencies come from layers, failures are typed, and interrupting a request releases what it acquired. It parses, validates and executes GraphQL itself, with `effect` as its only runtime dependency.

It is not a GraphQL client. To call an existing GraphQL API from Effect, use the `effect/graphql` module that ships with Effect.

[SUPPORT.md](SUPPORT.md) lists what works today, and the tested versions.

## Install from this repository

The first beta is not on npm yet, so `npm install` cannot find it. Until then, make an archive in a checkout of this repository:

```sh
pnpm install
pnpm run check:package pack --out /tmp/library
```

In the commands of the documentation, write the path of that archive instead of `@nkootstra/effect-graphql@beta`, such as `/tmp/library/nkootstra-effect-graphql-0.1.0-beta.0.tgz`. The archive has everything that the documentation marks with "after 0.1.0-beta.0", although that version is in its name.

## Repository

| Path | Contents |
|---|---|
| `packages/graphql` | The library, `@nkootstra/effect-graphql` |
| `docs` | The documentation of the library |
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
