# Errors

A resolver fails with errors that have a type, as every Effect does. You decide for each field what a client may know about them.

- [What clients see of an error](#what-clients-see-of-an-error)
- [What an error does to the response](#what-an-error-does-to-the-response)
- [Errors in clients](#errors-in-clients)

These examples use `schema.ts` of the [package README](../packages/graphql/README.md#run-a-query).

## What clients see of an error

A resolver that can fail needs the option `errors`, or the field does not typecheck. It is one of these:

- **A function** that returns a `message` for people and, after 0.1.0-beta.0, a `code` for programs.
- **`Gql.mask`,** to tell clients nothing. They get the message "Internal error".

```ts
import { Effect, Schema } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { NotAllowed, type User, user, users, UserType } from "./schema.ts"

class AlreadyInvited extends Schema.TaggedError<AlreadyInvited>()("AlreadyInvited", {}) {}

// Your own code. Here nobody may invite people.
const inviteUser = (_email: string): Effect.Effect<User, AlreadyInvited | NotAllowed> => Effect.fail(new NotAllowed())

const invite = Gql.field({
  args: { email: Gql.nonNull(Gql.String) },
  output: UserType,
  resolve: (_, { email }) => inviteUser(email),
  errors: (error) => error._tag === "AlreadyInvited"
    ? { message: "This person has an invitation already", code: "ALREADY_INVITED" }
    : { message: "You cannot invite people", code: "NOT_ALLOWED" }
})

const program = Effect.gen(function*() {
  const compiled = yield* Gql.compile(Gql.schema({ query: { user }, mutation: { invite } }))
  return yield* Gql.execute(compiled, { document: `mutation { invite(email: "grace@example.com") { name } }` })
})

const { errors } = await Effect.runPromise(program.pipe(Effect.provide(users)))
console.log(JSON.stringify(errors))
```

This prints:

```json
[{"message":"You cannot invite people","path":["invite"],"locations":[{"line":1,"column":12}],"extensions":{"code":"NOT_ALLOWED"}}]
```

- **Defects are always masked,** whatever `errors` says. The cause of a masked error goes to the log, [with the name of its field](observability.md#logs).
- **A code is public,** like the message. Everyone who can send the request can read it, so do not put an ID or the code of a database error in it.
- **The response has these two and nothing else.** TypeScript refuses `extensions` in what the function returns, but no other key that you add, and the library leaves those out. When the function returns the error itself, the `message` of that error is public, and so is a `code` that is a string.
- **Only an error that you declare can have a code.** A defect, a masked error and an error of the library itself, such as a document that is not valid, have none. So an error without a code is one that you gave none. Over HTTP, [the status](http.md#what-a-client-gets) says whether the request ran.
- **Clients depend on your codes,** so treat a change of one like a change of the schema. The messages of the library itself can change in any version.

## What an error does to the response

A field that fails becomes `null`, and the response has an error with the path of that field. The other fields keep their data.

When the field is `nonNull`, null is not allowed there. Then the object around it becomes null, and so on, up to the first place where null is allowed. So make a field nullable when it can fail on its own, such as one that [not everyone may see](security.md#authorization).

## Errors in clients

A client library decides itself what your code gets when a response has errors. These did the same with [the status 294](http.md#what-a-client-gets) as with 200:

| Client | `data` and `errors`, 294 | A refused request, 422 |
|---|---|---|
| Apollo Client 4.3.12, `errorPolicy: "none"`, its default | Rejects. The data is in `error.data` | Rejects with the errors |
| The same, `"all"` | Gives both | Gives the errors |
| The same, `"ignore"` | Gives the data and hides the errors | Gives neither data nor an error |
| `@urql/core` 6.0.4 | Gives both | Gives the errors |
| `graphql-request` 7.4.0, `errorPolicy: "none"`, its default | Throws. The data is in `error.response.data` | Throws |
| The same, `"all"` | `rawRequest` gives both | Throws |
| The same, `"ignore"` | Gives the data and hides the errors | Throws |

- **To show partial data,** choose `"all"` in Apollo Client and `graphql-request`. The path of each error says which null it explains.
- **`partialSuccessStatus: 200`** is for other clients and for proxies that treat 294 as a failure. It changes nothing for these three.
- **`@urql/core` sends queries with `GET`** by default, so their variables are in the URL. Set `preferGetMethod: false` to keep them out of it. [Hiding them](observability.md#hide-the-document-of-a-get) is only for your traces, and not for the logs of a proxy.

These are results of `client.query` in the first two, and of `request` and `rawRequest` in the last one, with the `fetch` of Node 22. The hook `useQuery` of Apollo Client gives the error in its result instead.
