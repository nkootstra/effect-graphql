# @nkootstra/effect-graphql

A type-safe GraphQL server engine built natively on [Effect](https://effect.website) v4.

**This package is under development and has no npm release. You can declare and check a schema, but you cannot run queries yet.** Follow progress in the [repository](https://github.com/nkootstra/effect-graphql).

## Declare a schema

```ts
import { Context, Effect, Schema } from "effect"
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

// Effect<CompiledSchema<Users>, InvalidSchemaError>
const compiled = Gql.compile(api)
```

- Clients see only declared fields. `internalNote` is not one of them.
- The scalars are `Int`, `Float`, `String`, `Boolean` and `ID`, and `list` makes a list of any type.
- A type accepts `null` unless you wrap it in `nonNull`. An argument without `nonNull` is optional.
- An argument with a default always has a value: `first: Gql.withDefault(Gql.nonNull(Gql.Int), 10)`. A client that sends `null` does not get the default.
- A resolver that can fail needs `errors`: a function that returns what clients may see, or `Gql.mask` to tell them nothing. Defects are always masked. The cause of a masked error goes to the log.
- The services that resolvers need stay in the type of the schema, `Users` in this example. They come from the type of the record of fields, so do not give that record a type with fewer fields than it has.
- For types that refer to each other, pass the fields as a function and annotate the constant: `const Person: Gql.ObjectType<Domain, Services> = Gql.object("Person", Domain, () => ({ ... }))`.
- These checks need `strict` in your `tsconfig.json`.
