# @nkootstra/effect-graphql

A type-safe GraphQL server engine built natively on [Effect](https://effect.website) v4.

**This package is under development and has no npm release.** It runs text queries over a schema of objects, lists, enums and scalars. Follow progress in the [repository](https://github.com/nkootstra/effect-graphql).

## Run a query

```ts
import { Context, Effect, Layer, Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"

const User = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  internalNote: Schema.String
})

class NotAllowed extends Schema.TaggedError<NotAllowed>()("NotAllowed", {}) {}

class Users extends Context.Service<Users, {
  readonly find: (id: string) => Effect.Effect<typeof User.Type | null, NotAllowed>
}>()("app/Users") {}

const UserType = Gql.object("User", User, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  name: Gql.property("name", Gql.nonNull(Gql.String))
})

const api = Gql.schema({
  query: {
    user: Gql.field({
      args: { id: Gql.nonNull(Gql.ID) },
      output: UserType,
      resolve: (_, { id }) => Users.use((users) => users.find(id)),
      errors: () => ({ message: "You cannot see this user" })
    })
  }
})

const program = Effect.gen(function*() {
  // Compile once, when the application starts.
  const compiled = yield* Gql.compile(api)
  return yield* Gql.execute(compiled, {
    document: "query ($id: ID!) { user(id: $id) { name } }",
    variables: { id: "1" }
  })
})

const users = Layer.succeed(Users, {
  find: (id) => Effect.succeed(id === "1" ? { id, name: "Ada", internalNote: "Prefers email" } : null)
})

const result = await Effect.runPromise(program.pipe(Effect.provide(users)))
console.log(JSON.stringify(result))
```

This prints:

```json
{"data":{"user":{"name":"Ada"}}}
```

`execute` never fails. A document that is not valid, an operation that does not exist or a variable that does not fit gives a result with `errors` and without `data`, and then no resolver runs. An error in a resolver gives `errors` next to the `data` of the other fields. Interrupting `execute` interrupts its resolvers.

The library has no HTTP support yet. The repository has [an example](https://github.com/nkootstra/effect-graphql/tree/main/examples/http) of a server with one route that you can run. It is not part of this package and not for production.

## What a query can use

| Supported | Refused with an error for now |
|---|---|
| Queries with names, more than one operation in a document, aliases | Mutations and subscriptions |
| Arguments with literals, lists and variables, and defaults of both | Input objects |
| Objects, lists, enums, the five built-in scalars and your own | Interfaces and unions |
| Merging of fields with the same response key | Fragments, directives, and introspection such as `__typename` |

The whole document is checked before anything runs. When a feature that is not supported yet is the reason for a refusal, the error says so. An input object for an argument of another type is an ordinary validation error.

To check a document early or run it more than once, use `prepare`. It fails with an `InvalidRequestError`, which has the errors for the client, the `phase` that found them, and `unsupported`:

```ts
const operation = yield* Gql.prepare(compiled, "query ($id: ID!) { user(id: $id) { name } }")
const result = yield* Gql.execute(compiled, { operation, variables: { id: "1" } })
```

## Limits

`compile` takes options for what one request may cost. These are the defaults:

```ts
Gql.compile(api, {
  concurrency: 16, // resolvers of one request that run at the same time
  limits: {
    bytes: 131_072, // of the document, in UTF-8
    tokens: 10_000,
    depth: 64, // of selection sets, lists and input objects inside each other; at most 256
    errors: 100 // that a response reports about the document or its variables, before it says that there are more
  }
})
```

The limits do not cover the number of resolvers that a valid query runs, or the size of variables and results. A variable inside the literal of a scalar of your own is read by the codec once for each place that uses it, so a small document can make a large variable cost much time. Limit the size of a request before you run it. Resolvers that use the same variable can get the same object, so do not change it.

## Declare a schema

- Clients see only declared fields. `internalNote` is not one of them.
- The built-in scalars are `Int`, `Float`, `String`, `Boolean` and `ID`, and `list` makes a list of any type.
- A type accepts `null` unless you wrap it in `nonNull`. An argument without `nonNull` is optional.
- An argument with a default always has a value: `first: Gql.withDefault(Gql.nonNull(Gql.Int), 10)`. A client that sends `null` does not get the default.
- A resolver that can fail needs `errors`: a function that returns what clients may see, or `Gql.mask` to tell them nothing. Defects are always masked. The cause of a masked error goes to the log.
- The services that resolvers need stay in the type of the schema, `Users` in this example. They come from the type of the record of fields, so do not give that record a type with fewer fields than it has.
- For types that refer to each other, pass the fields as a function and annotate the constant: `const Person: Gql.ObjectType<Domain, Services> = Gql.object("Person", Domain, () => ({ ... }))`.
- These checks need `strict` in your `tsconfig.json`.

### Enums and your own scalars

```ts
const Role = Gql.enum("Role", { ADMIN: "admin", GUEST: "guest" })
const DateTime = Gql.scalar("DateTime", { codec: Schema.DateTimeUtcFromString })

const joined = Gql.field({
  args: { role: Gql.withDefault(Gql.nonNull(Role), "guest"), since: DateTime },
  output: Gql.list(DateTime),
  resolve: (_, { role, since }) => findJoined(role, since) // role is "admin" | "guest", since is DateTime.Utc | null | undefined
})
```

- Clients see the names of an enum, such as `ADMIN`. Resolvers return and receive the values, such as `"admin"`. TypeScript widens a literal inside `Effect.succeed` to `string`, so write `Effect.succeed("admin" as const)` there.
- The codec of a scalar decodes what a client sends and encodes what a resolver returns. It cannot need services. A value that it refuses is an error of the request when it comes from the client, and a masked error of the field when it comes from a resolver. A literal with a variable inside, such as `{ from: $day }`, is only complete when the operation runs, so refusing that is an error of the field. Without a `literal` function, it is still an error of the request when it has a part that no JSON looks like, such as an enum value.
- A value that is written in the document reaches the codec as the JSON that it looks like. For another reading, such as an integer that is too large for a JavaScript number, pass `literal`: `Gql.scalar("Big", { codec: Schema.BigIntFromString, literal: (value) => value.kind === "Int" ? value.text : undefined })`.
