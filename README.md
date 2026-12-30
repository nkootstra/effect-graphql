# effect-graphql

A type-safe GraphQL server engine built natively on [Effect](https://effect.website) v4.

**This project is under development. There is no release on npm.** The [package README](packages/graphql/README.md) has a first query that you can run from a checkout.

The goal is a server library in which every resolver is an Effect: dependencies come from layers, failures are typed, and interrupting a request releases what it acquired. It parses, validates and executes GraphQL itself, with `effect` as its only runtime dependency.

It is not a GraphQL client. To call an existing GraphQL API from Effect, use the `effect/graphql` module that ships with Effect.

[SUPPORT.md](SUPPORT.md) lists what works today, and the tested versions.

## Repository

| Path | Contents |
|---|---|
| `packages/graphql` | The library, `@nkootstra/effect-graphql` |
| `examples/http` | An HTTP server with one GraphQL route, to run and to read. It is not part of the library |
| `scripts` | Repository checks and the pull request command |
| `test/conformance` | GraphQL cases, and the list of specification sections they cover |
| `test/tooling` | Tests that prove those checks can fail |

## Development

To work on this repository you need Node 22.18 or later in the 22 line, or Node 24.11 or later in the 24 line, and [pnpm](https://pnpm.io). The pnpm version is pinned in `package.json`.

```sh
pnpm install
pnpm run setup:hooks
pnpm run check
```

`check` lints, typechecks, tests, runs the native Effect check, compares the conformance cases with the specification and uses the packed library from a new project. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to propose a change.

## Security

Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
