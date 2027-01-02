# A database: an example

A GraphQL server over SQL tables. It reads the authors of all posts in one query, and moves credits between two users in one transaction. It uses the SQL modules of Effect, and the SQLite that is part of Node, so there is nothing to install or start next to it.

## Start it

You need Node 22.19 or later in the 22 line, Node 24.11 or later in the 24 line, or Node 26. In a checkout of the repository, first build the library:

```sh
pnpm install
pnpm run build
```

Then start the server in this directory, `examples/database`:

```sh
npm start
```

It listens on `http://127.0.0.1:4000/graphql`. Set `PORT` to use another port.

Node can print that its SQLite is experimental. The database is in memory, so it is new each time that the server starts.

## Query it

Two users wrote the three posts. The server reads both users with one SQL query, and this gives status 200:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -d '{"query":"{ posts { title author { name } } }"}'
```

```json
{"data":{"posts":[{"title":"Notes","author":{"name":"Ada"}},{"title":"Compilers","author":{"name":"Grace"}},{"title":"More notes","author":{"name":"Ada"}}]}}
```

Ada gives 3 of her 10 credits to Grace, with status 200:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -d '{"query":"mutation { giveCredits(from: 1, to: 2, credits: 3) { name credits } }"}'
```

```json
{"data":{"giveCredits":{"name":"Ada","credits":7}}}
```

There is no user 9. The credits have left Ada by the time that the server finds out, and the transaction puts them back. The error has status 294:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -d '{"query":"mutation { giveCredits(from: 1, to: 9, credits: 3) { name credits } }"}'
```

```json
{"errors":[{"message":"There is no user 9","path":["giveCredits"],"locations":[{"line":1,"column":12}],"extensions":{"code":"USER_NOT_FOUND"}}],"data":{"giveCredits":null}}
```

So Ada still has 7, with status 200:

```sh
curl http://127.0.0.1:4000/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  -d '{"query":"{ user(id: 1) { name credits } }"}'
```

```json
{"data":{"user":{"name":"Ada","credits":7}}}
```

## Use it outside the repository

The library has no release on npm yet, so take it from an archive. In the root of the checkout, after the build:

```sh
mkdir ../my-api
cp -R examples/database/src examples/database/package.json ../my-api
pnpm --dir packages/graphql pack --out "$(cd ../my-api && pwd)/effect-graphql.tgz"
cd ../my-api
```

Then install that archive in place of the package of the workspace:

```sh
npm pkg delete devDependencies
npm pkg set 'dependencies.@nkootstra/effect-graphql=file:effect-graphql.tgz'
npm install
```

`npm start` and the requests above work there too. CI checks that with the packed library.

## How it works

| File | Contents |
|---|---|
| `src/database.ts` | The tables and their first rows |
| `src/accounts.ts` | The application: an `Accounts` service with its SQL. It knows nothing about GraphQL |
| `src/schema.ts` | The GraphQL schema over that service, and the `UserLoader` |
| `src/main.ts` | The host: it provides the layers and a Node server, and is the only file that starts a runtime |

- **The loader** collects the ids that the fields of one operation ask for, and reads them together. Each operation has its own, because it remembers what it read.
- **The transaction** is around both writes, in the service. Two root fields of a mutation are two transactions.
- **After the write**, the mutation makes the loader forget both users. Without that, a later field of the same mutation would show the old credits.
- **An SQL statement that fails** is a defect here, because no client can do something about it. The client gets "Internal error", and the log has the cause.

## Test it

`test/schema.test.ts` runs the schema with the real SQL and a new database for each test, without a server. From the root of the repository:

```sh
pnpm exec vitest run --project example database
```

## What is missing

- **More connections.** SQLite has one here, so each request waits while a transaction runs, and a statement keeps Node busy until it is ready. The SQL packages of Effect for other databases have a pool.
- **Migrations.** The server creates its tables each time. `effect/sql` has a `Migrator`.
- **Authentication.** Everyone can move the credits of everyone. [The authentication example](../authentication/README.md) shows where the check belongs.
