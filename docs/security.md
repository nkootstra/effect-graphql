# Security and limits

The library checks each document and limits what one request can cost. Who your users are, and what they may see, is up to your own code.

| | Who takes care of it |
|---|---|
| The size, the depth and the work of a request | The library, with [limits](#limits) that you can change |
| The time of a request | The HTTP route, with [`timeout`](http.md#deadlines). Without HTTP, use `Effect.timeout` |
| Requests from the pages of other websites | The HTTP route [refuses them](http.md#requests-from-browsers) until you allow an origin |
| Who sent a request | You, in [the services of a request](http.md#services-of-a-request) |
| What that user may see | You, [in the resolvers](#authorization) |
| How many requests or open subscriptions a client may have | You, in front of the route |
| What your resolvers do | You. The limits do not cover it |

- [Authorization](#authorization)
- [Limits](#limits)
- [Work](#work)
- [Turns and deadlines](#turns-and-deadlines)
- [Introspection](#introspection)

Report a vulnerability in the library [in private](../SECURITY.md).

## Authorization

The library has no rules of its own for who may see what. A resolver asks a service of the request, and fails when the answer is no. `Viewer` is in [Services of a request](http.md#services-of-a-request), and `schema.ts` in the [package README](../packages/graphql/README.md#run-a-query):

```ts
import { Effect } from "effect"
import * as Gql from "@nkootstra/effect-graphql"
import { NotAllowed, type User } from "./schema.ts"
import { Viewer } from "./viewer.ts"

const onlyFor = (id: string) =>
  Viewer.use((viewer) => viewer.id === id ? Effect.void : Effect.fail(new NotAllowed()))

// A field of the type `User`.
const email = Gql.field({
  output: Gql.String,
  resolve: (user: User) => Effect.as(onlyFor(user.id), user.email),
  errors: () => ({ message: "Users can only see their own email address" })
})
```

A denied field is an ordinary error of that field: it has the message of `errors` and its own path, and the other fields keep their data. `Viewer` is part of the type of the schema, so the effect of `execute` needs it, and TypeScript refuses to run that before you provide it. The HTTP route takes it from its option `services`. Without HTTP, put `Effect.provideService(Viewer, { id: "1" })` around `execute`.

- **Put the check before the work.** What comes after it in the resolver does not run for a field that is denied. A write that is denied writes nothing.
- **Make the field nullable.** Without that, one denied field [makes the object around it null](errors.md#what-an-error-does-to-the-response), and maybe more.
- **Choose what the message gives away.** An error says that there is something to see. Return null, as for something that does not exist, when that is already too much.
- **Check each field that needs it.** A check on a root field does not hold for another field that returns the same object, and `Gql.property` has no check at all. Introspection shows all fields to everyone, unless you [turn it off](#introspection), and even then their names can be guessed.
- **With a loader, check before you ask it.** It answers from memory, so a check behind it does not run again. [What may be in one batch](loaders.md#what-may-be-in-one-batch) has the details.

[The authentication example](../examples/authentication/README.md) does all of this. A subscription [checks again for each event](subscriptions.md#authorization-of-a-subscription).

## Limits

These are options of `compile` and of the HTTP `route`. The values here are the defaults:

```ts
import * as Gql from "@nkootstra/effect-graphql"
import { api } from "./schema.ts"

const compile = Gql.compile(api, {
  concurrency: 16,
  limits: {
    bytes: 131_072,
    tokens: 10_000,
    depth: 64,
    selections: 10_000,
    inputs: 1_000_000,
    work: 100_000,
    listSize: 10,
    errors: 100
  }
})
```

The message of an error says which limit it was. Raise that one when a real request of your own clients needs more:

| Option | What it limits | The message when it is too much |
|---|---|---|
| `bytes` | The document, in UTF-8 | "The document has more than 131072 bytes" |
| `tokens` | The words, numbers and signs of the document | "The document has more than 10000 tokens" |
| `depth` | How deep selections, lists and input objects are inside each other, in the document and in each variable. It can be at most 256 | "The document is nested more than 64 levels deep", or the same for the operation "with its fragments in place" |
| `selections` | The fields and fragments that a document selects. Those of a fragment count for each place that uses it | "The document has more than 10000 selections, with its fragments in place" |
| `inputs` | The [values in the arguments](#values-in-the-arguments) | "is over the limit of input values for one request" |
| `work` | The fields and the items of lists in the response. See [Work](#work) | "The operation can need more work than the limit of 100000, if each list has 10 items", or "The operation was stopped, because it needs more work than the limit of 100000" |
| `listSize` | Nothing by itself. It is how many items a list usually has at most, for the estimate of `work` | |
| `errors` | The errors about the document or its variables in one response | "The document has more than 100 errors" |
| `concurrency` | The resolvers of one request that run at the same time | None. The others wait |

Over HTTP there are also `maxBodySize` and `timeout`, in the [options of the route](http.md#options). Without HTTP, limit the size of a request yourself before you read it: the library cannot limit the variables before `execute` gets them.

### More about selections and depth

- `selections` counts all operations of the document. It also limits the fragments and variables that these use: "The operations use more than 10000 fragments and variables, with fragments in place".
- Fields with the same key are compared for each object type that they can be on. A document may need ten times `selections` of these comparisons: "The fields with the same key on different types need more than 100000 comparisons". A valid one can go over that when it has fragments on many types, together with very many selections of the interface or with more such fragments inside each other.
- `depth` does not count what [your own scalars](schema.md#scalars-of-your-own) contain in a variable.

### Values in the arguments

A short query can write a long list for a field of very many objects. `inputs` limits that.

- **A value counts again for each object** that its field is read from, because each resolver gets arguments of its own.
- **A variable that is the whole argument counts as one** for each object, because it is read once. So send a long value as a variable.
- **Defaults count too:** the default of a variable, each copy of the defaults inside one, and the brackets of a list that a variable leaves out.
- **A long text, number or name counts once more** for each 1,000 characters.

Variables that need more than the limit are an error of the request, before any resolver runs. After that, an argument for which the request has too few values left is an error of its field, and its resolver does not run. Fields run at the same time, so the order in which resolvers finish can decide which fields fail. The message names the limit and not the value.

The library reads each value of the document once more when it checks the document. That does not count.

## Work

A small query can ask for very much, because lists inside lists multiply. `work` limits that.

- Each field of an object counts as one, and each item of a list as one.
- Both count once more for each 100 characters of the key or the text.

So `{ users { name } }` with 10 users counts as 21: `users`, 10 items and 10 names.

**How to choose the numbers.** Set `listSize` to what your lists usually have at most, and `work` to what your largest real query needs. To turn the limit off for clients that you trust, use `Number.MAX_SAFE_INTEGER` for `work`.

**A query of less than 1,000 characters can start almost 100,000 resolvers.** A field with a resolver costs as much `work` as a property, so 98 aliases of one such field below a list of 1,000 objects fit in the default. Set `listSize` to what your lists really have, which refuses such a query before it runs, and read from your backend with a [loader](loaders.md), which asks once for each key.

**Tools that read the schema** need much of it. The query that tools such as GraphiQL send has an estimate of about 56,000. It really needs about 12 for each field of your schema, 10 more for each argument, and up to 5 more for each list or `nonNull` around a type. Raise `work` for a schema with more than a few thousand fields.

### When it is checked

**Before anything runs, by an estimate.** It takes `listSize` items for each list, after the variables decide what `@skip` and `@include` leave out. A request over the limit gives `errors` without `data`, and no resolver has run. The estimate can be too high: fields that merge and fragments for different types all count. A fragment, and a selection that is left out, count as one.

**While it runs, by what resolvers return.** A request that goes over the limit is stopped. The resolvers that still run are interrupted, and the client gets `data: null` and an error that says so. This also counts what the estimate cannot know:

- The values inside your own scalars, where a text counts once more for each 1,000 characters.
- An error, with its path, the places of its field and its code.
- A long text.
- For the first object of each type in a place, the selections that the library reads there, if these are more than the fields.

A response without errors, long texts, and objects or lists inside your own scalars, and with lists of at most `listSize` items, never needs more than the estimate.

**A mutation that is stopped has done the writes that ended before that,** and nothing undoes them. Its error says that too. The write that runs is interrupted, unless it uses `Effect.uninterruptible`.

## Turns and deadlines

A request lets others run in between, and stops at an interruption, so a deadline with `Effect.timeout` works. That happens between two fields, and not:

- inside a resolver that is synchronous,
- while the arguments of one field are read, with [the codecs of your scalars](schema.md#scalars-of-your-own). So limit the work of a codec.

Lists of an interface or a union cost the most, when the document has selections for some of its types only. To limit its memory, a request keeps at most 50,000 of these selections prepared for its types, or one that is larger, and prepares them again when it needs them. Objects that are not finished use this room too, and others wait until there is some. So such a query can run fewer resolvers at once than `concurrency` allows.

## Introspection

By default, every client can read the schema with `__schema` and `__type`, as tools such as GraphiQL do. It has what you declare: names, types, descriptions, defaults and deprecations. It does not have:

- other fields of your domain, such as `internalNote` of a user,
- what your code uses for the values of an enum,
- the directives that you apply.

After 0.1.0-beta.0, you can turn it off with `Gql.compile(api, { introspection: false })`, or with the same option of the HTTP `route`. A document that asks for `__schema` or `__type` is then not valid, and nothing in it runs. The specification expects a service to have introspection, and tools such as GraphiQL need it. For your own tools, [`toSDL`](tools.md#schema-text) still writes the schema.

**This only makes the schema harder to read. It protects no data.** Protect data [in the resolver](#authorization).

- **Names can be guessed.** The error for a field, an argument, a type or a directive that does not exist is another one than for one that does.
- **Other errors still name parts of the schema,** so that the developers of your clients can find their mistakes. For example, they name the type around a field, the type of a field or a value, and an argument or a field of an input object that is required. So whoever guesses the name of a field can learn its type. Errors about fragments also show which types belong to an interface or a union, and errors about operations show whether there are mutations or subscriptions.
- **`__typename` stays,** because clients need it. It gives the name of the type of each object that a client can read.

A query for the schema has limits too:

- It can select at most two lists inside each other, such as the arguments of the fields of a type. `types` and `directives` do not count. The usual tools need no more. Above that, the message is "selects more than 2 lists inside each other, so its result could be very large".
- Two lists, such as the fields of the type of each field, can still give as many values as the square of the number of fields, and aliases and fragments multiply that. `limits.work` bounds this, as for other responses.
- Each `includeDeprecated` counts as one value for `inputs`, also when a query leaves it out, so a low limit can make tools fail on a large schema.

What is deprecated is left out unless a query asks for it with `includeDeprecated: true`, as the specification says. That also holds for directives in `__schema`, which many tools do not ask for. Such a tool does not know a directive that you deprecate, and can say that a document which uses it is not valid.
