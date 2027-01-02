# Declare a schema

A schema is made of values in TypeScript. The compiler infers the types of the arguments and results of each resolver from them.

- [Objects and fields](#objects-and-fields)
- [Null, arguments and defaults](#null-arguments-and-defaults)
- [Types that refer to each other](#types-that-refer-to-each-other)
- [Enums](#enums)
- [Scalars of your own](#scalars-of-your-own)
- [Interfaces and unions](#interfaces-and-unions)
- [Input objects](#input-objects)
- [Descriptions, deprecation and directives](#descriptions-deprecation-and-directives)
- [Divide a schema over files](#divide-a-schema-over-files)
- [Write records in the call](#write-records-in-the-call)

These examples use `schema.ts` of the [package README](../packages/graphql/README.md#run-a-query).

## Objects and fields

`Gql.object` takes a name, the `Schema` of your domain, and the fields that clients see:

```ts
import { Effect, Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"

const Product = Schema.Struct({ id: Schema.String, title: Schema.String, cents: Schema.Number, supplier: Schema.String })

const ProductType = Gql.object("Product", Product, {
  // A property of the object, as it is.
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  title: Gql.property("title", Gql.nonNull(Gql.String)),
  // A value that a resolver makes.
  price: Gql.field({
    args: { currency: Gql.withDefault(Gql.nonNull(Gql.String), "EUR") },
    output: Gql.nonNull(Gql.String),
    resolve: (product, { currency }) => Effect.succeed(`${(product.cents / 100).toFixed(2)} ${currency}`)
  })
})
```

- **Clients see only declared fields.** `supplier` is not one of them.
- **The built-in scalars** are `Int`, `Float`, `String`, `Boolean` and `ID`. `list` makes a list of any type.
- **A resolver that can fail** needs `errors`, which says [what clients may see](errors.md#what-clients-see-of-an-error).
- **The services that resolvers need** stay in [the type of the schema](resolvers.md#services).

`Gql.schema({ query, mutation, subscription })` puts the root fields together. `compile` then checks the whole schema, and names each mistake. The checks of TypeScript need `strict` in your `tsconfig.json`.

## Null, arguments and defaults

- **A type accepts `null`** unless you wrap it in `nonNull`. An argument without `nonNull` is optional.
- **An argument with a default always has a value:** `first: Gql.withDefault(Gql.nonNull(Gql.Int), 10)`. A client that sends `null` does not get the default.
- **A default has a largest size.** `compile` refuses one that is written with more than 100,000 parts or 10,000 levels. Each value, list and input object is one part. What a custom scalar contains, and the defaults of fields that it leaves out, do not count.

## Types that refer to each other

Pass the fields as a function, and annotate the constant. TypeScript cannot infer a type from itself:

```ts
import { type Effect, Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"

const Employee = Schema.Struct({ id: Schema.String, managerId: Schema.String })
type Employee = typeof Employee.Type

// A function of your own.
declare const findEmployee: (id: string) => Effect.Effect<Employee | null>

const EmployeeType: Gql.ObjectType<Employee> = Gql.object("Employee", Employee, () => ({
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  manager: Gql.field({ output: EmployeeType, resolve: (employee) => findEmployee(employee.managerId) })
}))
```

When the resolvers need services, name these in the annotation: `Gql.ObjectType<Employee, Users>`. When the type belongs to an interface or a union, add its name and those of its interfaces: `Gql.ObjectType<Employee, Users, "Employee" | "Node">`.

## Enums

```ts
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"

const Role = Gql.enum("Role", { ADMIN: "admin", GUEST: "guest" })

const highest = Gql.field({
  args: { among: Gql.nonNull(Gql.list(Gql.nonNull(Role))) },
  output: Role,
  resolve: (_, { among }) => Effect.succeed(among.includes("admin") ? "admin" as const : "guest" as const)
})
```

Clients see the names of an enum, such as `ADMIN`. Resolvers return and receive the values, such as `"admin"`. TypeScript widens a literal inside `Effect.succeed` to `string`, so write `"admin" as const` there.

## Scalars of your own

A scalar takes a codec, which is a `Schema` between what a client sends and what your code uses:

```ts
import { type DateTime, type Effect, Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"

const Time = Gql.scalar("DateTime", { codec: Schema.DateTimeUtcFromString })

// A function of your own.
declare const findJoined: (since: DateTime.Utc | null | undefined) => Effect.Effect<ReadonlyArray<DateTime.Utc>>

const joined = Gql.field({
  args: { since: Time },
  output: Gql.list(Time),
  resolve: (_, { since }) => findJoined(since)
})
```

- **The codec decodes what a client sends and encodes what a resolver returns.** It cannot need services.
- **A value that it refuses** is an error of the request when it comes from the client, and a masked error of the field when it comes from a resolver.
- **A variable can be inside a literal of the scalar.** Such a literal, as in `{ from: $day }`, is only complete when the operation runs, so refusing that is an error of the field. Without a `literal` function, it is still an error of the request when it has a part that no JSON looks like, such as an enum value.
- **A value that is written in the document** reaches the codec as the JSON that it looks like. For another reading, such as an integer that is too large for a JavaScript number, pass `literal`, as `Big` does below. Introspection writes a default as a literal that this function reads as the same value, and `compile` refuses a default for which it finds none.
- **A codec has to limit its own work.** It runs for each object that a field is read from, and nothing can interrupt it while it does. So give a text or a number a maximum length before you do something with it that takes long. Reading an integer of 125,000 digits takes milliseconds, and a query can ask for that 1,000 times:

```ts
import { Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"

const Digits = Schema.String.check(Schema.isMaxLength(1_000))

const Big = Gql.scalar("Big", {
  codec: Digits.pipe(Schema.decodeTo(Schema.BigIntFromString)),
  literal: (value) => value.kind === "Int" ? value.text : undefined
})
```

## Interfaces and unions

```ts
import { Effect, Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"

const BookRow = Schema.Struct({ id: Schema.String, title: Schema.String })
const AuthorRow = Schema.Struct({ id: Schema.String, name: Schema.String })

// A function of your own.
declare const findBooks: (text: string) => Effect.Effect<ReadonlyArray<typeof BookRow.Type>>

const Node = Gql.interface("Node", { id: Gql.signature({ output: Gql.nonNull(Gql.ID) }) })

const Book = Gql.object("Book", BookRow, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  title: Gql.property("title", Gql.String)
}, { implements: [Node] })

const Author = Gql.object("Author", AuthorRow, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  name: Gql.property("name", Gql.String)
}, { implements: [Node] })

const SearchResult = Gql.union("SearchResult", [Book, Author])

const search = Gql.field({
  args: { text: Gql.nonNull(Gql.String) },
  output: Gql.list(SearchResult),
  resolve: (_, { text }) => Effect.map(findBooks(text), (books) => books.map((book) => Gql.as(Book, book)))
})
```

- A resolver says which object type a value has with `Gql.as(Book, book)`. An object type that is not a member, or that does not implement the interface, does not typecheck. If it still happens, the client gets an error for that field, and the log has the name of the type.
- TypeScript checks that the fields of an object type fit its interfaces, and names those that do not. It compares scalars by the values that resolvers use, so only `compile` tells `ID` from `String`.
- A field that you annotate with `Gql.Field<Parent, Services>` does not say what its type is, so only `compile` checks it against the interface.
- `implements` needs every interface, also those that another interface implements.
- An object type that no field refers to, because only an interface leads to it, has to be listed: `Gql.schema({ query, types: [Book] })`.

## Input objects

```ts
import type { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { type User, UserType } from "./schema.ts"

// Functions of your own.
declare const findById: (id: string, size: number) => Effect.Effect<ReadonlyArray<User>>
declare const findByEmail: (email: string, size: number, after: string | null | undefined) => Effect.Effect<ReadonlyArray<User>>

const By = Gql.oneOf("UserBy", { id: Gql.ID, email: Gql.String })
const Page = Gql.input("Page", { size: Gql.withDefault(Gql.nonNull(Gql.Int), 10), after: Gql.ID })

const find = Gql.field({
  args: { by: Gql.nonNull(By), page: Gql.nonNull(Page) },
  output: Gql.list(UserType),
  resolve: (_, { by, page }) =>
    by.id !== undefined
      ? findById(by.id, page.size) // the other field, by.email, is not there
      : findByEmail(by.email, page.size, page.after) // page.after is string | null | undefined
})
```

- The fields of an input object work like arguments: optional without `nonNull`, and always present with a default.
- A client gives exactly one field of a `oneOf`, and it cannot be `null`. Its fields have no `nonNull` and no default.
- An input object can refer to itself. Pass the fields as a function and annotate the constant with `Gql.InputObjectType<Value>`. `compile` refuses types without a finite value and defaults that contain themselves.
- A resolver should not change its arguments: equal parts of one default can be the same object, and [variables are frozen](resolvers.md#do-not-change-the-arguments).

## Descriptions, deprecation and directives

```ts
import * as Gql from "@nkootstra/effect-graphql"
import { Users, UserType } from "./schema.ts"

const Owner = Gql.directive("owner", {
  args: { team: Gql.nonNull(Gql.String) },
  locations: ["OBJECT", "FIELD_DEFINITION"]
})

const user = Gql.field({
  description: "Finds a user by ID.",
  deprecated: "Use users",
  appliedDirectives: [Gql.apply(Owner, { team: "accounts" })],
  args: { id: Gql.annotate(Gql.nonNull(Gql.ID), { description: "From the URL of the profile." }) },
  output: UserType,
  resolve: (_, { id }) => Users.use((users) => users.find(id)),
  errors: () => ({ message: "You cannot see this user" })
})
```

- Every part of a schema that you declare takes `description` and `appliedDirectives`. The types `Query` and `Mutation`, which `schema` makes for you, do not, and they cannot implement an interface. Fields, arguments, fields of input objects, values of enums and directives take `deprecated` too.
- An argument or a field of an input object is only a type, so `Gql.annotate` adds these to it. Put it around `withDefault`. For the values of an enum, pass `values`: `Gql.enum("Role", { ADMIN: "admin" }, { values: { ADMIN: { deprecated: "Use OWNER" } } })`.
- A scalar takes `specifiedBy`, the URL of its specification.
- A client can use a directive of your own at the locations of a query that it is for, such as `FIELD`, when a type uses it or when you list it: `Gql.schema({ query, directives: [Traced] })`. The library checks where you and your clients use it and with which arguments, but it does not run it.
- A variable can be `null` where a default lets it stand for an argument that does not accept that, and only your codec knows whether a variable fits inside the literal of a scalar of your own. So the library checks such arguments in each request, once for each place in the document, and they count for [`inputs`](security.md#values-in-the-arguments). For a subscription it also does that for each event, as for the arguments of a field. An argument that is wrong is an error in the result. The specification asks for an error, but does not say where it belongs, so this is our own choice:
  - On a field, it is the error of that field, whose resolver does not run. The other fields go on.
  - On a fragment or its definition, it is the error of each object that the fragment is read for, which becomes `null`. Every use of a fragment counts, also a second one in the same object.
  - On an operation, all of `data` is `null`, and no resolver runs.
  - On a subscription or its root field, the subscription does not start.
  - What `@skip` or `@include` leaves out is not checked.
- A directive that you apply to a part of your schema is only a note for people and tools. `@owner` above stops nobody, and neither would an `@auth`. [Check in the resolver](security.md#authorization) what a user may see.

## Divide a schema over files

Fields are plain values, so a file can export records of them, and one file puts these together. `mutations.ts` is the one from [Mutations](resolvers.md#mutations), and `loader.ts` the one from [Loaders](loaders.md#make-a-loader):

```ts
// user-fields.ts
import { renameUser } from "./mutations.ts"
import { user } from "./schema.ts"

export const userFields = { query: { user }, mutation: { renameUser } }
```

```ts
// post-fields.ts
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { PostType } from "./loader.ts"

const posts = Gql.field({
  output: Gql.list(PostType),
  resolve: () => Effect.succeed([{ title: "Notes", authorId: "1" }])
})

export const postFields = { query: { posts }, mutation: {} }
```

```ts
import * as Gql from "@nkootstra/effect-graphql"
import { postFields } from "./post-fields.ts"
import { userFields } from "./user-fields.ts"

const api = Gql.schema({
  query: { ...userFields.query, ...postFields.query },
  mutation: { ...userFields.mutation, ...postFields.mutation }
})
```

TypeScript knows the keys of these records, and the schema needs the services of all of them. It does not warn you when two of these fields have the same name: the last one wins, as in every spread.

## Write records in the call

Fields, arguments, enum values and the fields of input objects are declared in a record, and the library takes their types from the type of that record. TypeScript lets a record have more entries than its type says, for example after a spread of a `Record<string, ...>`, or when a constant has a narrower type:

```ts
import * as Gql from "@nkootstra/effect-graphql"

const more: Record<string, typeof Gql.ID> = { email: Gql.ID }
const By = Gql.oneOf("By", { id: Gql.ID, ...more }) // the type only has `id`, and clients can also send `email`
```

Clients can use such an entry, and its values are checked like all others. The types do not know it, so:

- A resolver can receive an argument or a field that its type does not have. For a `oneOf`, the fields that its type does have are then all absent. Code that relies on one of them throws, which is a masked error of that field.
- A resolver can receive the value of an enum name that its type does not have.
- The services that such a field needs are not in the type of the schema. When they are missing, the field gives a masked error.

The same holds for an object type that you annotate with only the names of its interfaces, such as `ObjectType<User, never, "Node">`. TypeScript then cannot tell it from the other objects with that interface, so a union of it accepts those too. A resolver that returns one of them gives a masked error. Add its own name to the annotation, or leave the annotation out.

The members of a union and the interfaces of an object type have to be a list that is written in the call. A list that `map` or `filter` made can lack any of its types, so TypeScript then accepts no value for them.

Write the record in the call, without a spread of a record whose keys TypeScript does not know, and none of this can happen.
