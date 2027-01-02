# The schema for other tools

Tools for GraphQL read a schema as text, or ask a server for it with [introspection](security.md#introspection). These examples use `schema.ts` of the [package README](../packages/graphql/README.md#run-a-query).

- [Schema text](#schema-text)
- [Find changes that break clients, in CI](#find-changes-that-break-clients-in-ci)
- [Schema coordinates](#schema-coordinates)

## Schema text

`toSDL` writes a compiled schema in the GraphQL language, for tools that read a file:

```ts
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { api } from "./schema.ts"

const compiled = await Effect.runPromise(Gql.compile(api))
console.log(Gql.toSDL(compiled))
```

This prints:

```graphql
type Query {
  user(id: ID!): User
}

type User {
  id: ID!
  name: String!
}
```

The text has what introspection has about your own types and directives, and also the directives that you apply. It leaves out what every service has. The same declaration always gives the same text, so you can commit it and [compare it](#find-changes-that-break-clients-in-ci).

When you deprecate a directive or apply one to a directive, the text has that too, as in `directive @traced @deprecated(reason: "Use span") on FIELD`. The September 2026 edition allows it, but some tools have an older parser, which stops there with a syntax error. Try your tools before you do either.

A tool reads a default as it is written in the text. So a default has to fit in the GraphQL language, in at most 1,000,000 characters. `compile` checks that.

## Find changes that break clients, in CI

Commit the text of the schema. A review then shows what a change means for clients. This program writes it:

```ts
// write-schema.ts
import { writeFileSync } from "node:fs"
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { api } from "./schema.ts"

const compiled = await Effect.runPromise(Gql.compile(api))
writeFileSync("schema.graphql", Gql.toSDL(compiled))
```

Run it in CI too, and fail when the committed text is not the one of the code:

```sh
node write-schema.ts
git diff --exit-code schema.graphql
```

That does not say which changes break clients. [The `graphql` package](https://www.npmjs.com/package/graphql) can compare two texts. Your server does not need it, so install it for development only. This program needs version 17:

```sh
npm install --save-dev graphql@^17.2.0
```

```ts
// compare-schemas.ts
import { readFileSync } from "node:fs"
import { BreakingChangeType, buildSchema, findSchemaChanges } from "graphql"

const [before = "", after = ""] = process.argv.slice(2).map((file) => readFileSync(file, "utf8"))
const breaking = findSchemaChanges(buildSchema(before), buildSchema(after)).filter(({ type }) => type in BreakingChangeType)
for (const { description } of breaking) console.error(description)
if (breaking.length > 0) process.exitCode = 1
```

Compare the text on your main branch with the new one:

```sh
git show origin/main:schema.graphql > before.graphql
node compare-schemas.ts before.graphql schema.graphql
```

A field that is gone, a type that changed and an argument that became required all end this with status 1 and a line for each. CI has to fetch the main branch for it. Some changes can surprise a client and do not count here, such as a new value of an enum: `findSchemaChanges` gives these with a `type` of `DangerousChangeType`.

## Schema coordinates

A [schema coordinate](https://spec.graphql.org/September2026/#sec-Schema-Coordinates) is a short text that names one part of a schema, for tools that report about it. After 0.1.0-beta.0, `resolveCoordinate` finds the part in a compiled schema:

```ts
import { Effect, Option } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { api } from "./schema.ts"

const program = Effect.gen(function*() {
  const compiled = yield* Gql.compile(api)
  return yield* Gql.resolveCoordinate(compiled, "Query.user(id:)")
})

const element = await Effect.runPromise(program)
console.log(JSON.stringify(Option.getOrNull(element)))
```

This prints:

```json
{"kind":"FieldArgument","type":"Query","field":"user","argument":"id"}
```

| Coordinate | `kind` |
|---|---|
| `User` | `Type` |
| `User.name` | `Field`, or `InputField` for an input object |
| `Role.ADMIN` | `EnumValue` |
| `Query.user(id:)` | `FieldArgument` |
| `@owner` | `Directive` |
| `@owner(team:)` | `DirectiveArgument` |

The element also has the `description` and the reason in `deprecated`, when the schema gives them. `type` is always the type that the coordinate starts with.

The result is `None` when the schema lacks only the last name, such as `User.nope`. Anything else that cannot be found is an `InvalidCoordinateError`. Its `phase` is `resolve` when something before the last name is missing or cannot have such a part, as in `Nope.name`, and `parse` when the text is not a coordinate. A coordinate has no spaces. Introspection is no part of your schema here, so `__Type` and `User.__typename` are not found.
