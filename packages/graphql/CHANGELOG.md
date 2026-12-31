# @nkootstra/effect-graphql

## 0.1.0-beta.0

### Minor Changes

- e6d1414: This is the first beta: a GraphQL engine for queries and mutations in which every resolver is an Effect.
  
  - **Schema:** you declare it in code. A resolver gets its parent and its arguments with their types, the type of the schema has the services that its resolvers need, and a resolver that can fail needs a policy for what a client sees.
  - **Requests:** `execute` runs text documents with fragments, directives, variables and introspection, as in the September 2026 edition of GraphQL. [SUPPORT.md](https://github.com/nkootstra/effect-graphql/blob/main/SUPPORT.md) has what is missing.
  - **HTTP:** `@nkootstra/effect-graphql/http` serves the schema with the `HttpRouter` of Effect.
  - **Limits:** the size and the depth of a document and the work of a request are bounded by default. Over HTTP, the size of the body and the time are too.
  
  Subscriptions do not exist yet. The entries below have the details, and there is nothing to migrate.
- b489cf1: Add the scalars `Int`, `Float` and `Boolean`, lists as arguments, and `withDefault` for an argument that has a value when a client leaves it out.
  
  An argument with a default is never absent for the resolver, and `compile` reports a default that does not fit its type. `nonNull` and `list` can also return types that work for both output and arguments: `InputOutputType` and `NullableInputOutputType`. `ArgumentType` is what a field accepts for an argument: an `InputType`, or a `DefaultedType` from `withDefault`.
- d467526: Use directives in queries and schemas.
  
  `@skip` and `@include` work on fields and fragments, and every rule for directives is checked before anything runs. The library does not run a directive of your own. It checks where the directive is and how it is written, but not the literal of a scalar of your own that has a variable inside, and not the values that variables have at runtime in its arguments. A condition that is `null`, which a variable with a default can be, is an error of the object that it is in. Declare a directive of your own with `directive`, and use it on a part of the schema with `apply`.
  
  Every part of a schema that you declare, which leaves out the type `Query` itself, takes a `description` and `appliedDirectives`, and where the specification allows it also `deprecated`. `annotate` adds them to an argument or a field of an input object. `scalar` takes `specifiedBy`, `enum` takes options for its values, and `schema` takes `directives` for those that no part of the schema uses.
- 8078da9: Add `Gql.enum` for enums and `Gql.scalar` for custom scalars, for both output and arguments.
  
  An enum maps the names that clients see to the values that resolvers use. A custom scalar takes a `Schema` codec, which decodes what a client sends and encodes what a resolver returns, and an optional `literal` function that reads values written in a document. Literals of custom scalars are checked before anything runs, like all others, except those with a variable inside. The codec reads those when the field runs. An input object with the same field twice is an error too.
- 1aa667c: Run documents with named and inline fragments.
  
  Every rule for fragments is checked before anything runs, and an error of a resolver lists each place that selects its field. The limit `selections` counts the selections of a fragment again for each place in the document that uses it, 10,000 by default, so that fragments cannot multiply each other. The limit `depth` counts a fragment at the depth of that place too. `selections` also bounds the fragments and variables that operations use through fragments, because each operation checks these.
  
  An error about a document cuts off a name after 100 characters. The errors about the values of variables do not.
  
  The limit also holds for documents without fragments. If you raise `limits.tokens` for very large documents, raise `limits.selections` too when a request fails with "The document has more than 10000 selections, with its fragments in place". It adds up all operations of the document.
- 5a49c44: Add `@nkootstra/effect-graphql/http`, which serves a schema over HTTP with the `HttpRouter` of Effect. `route` follows the September 2026 edition of GraphQL over HTTP. It answers queries with `GET` and `POST`, and mutations with `POST` only. It builds the services of each request separately and interrupts the operation of a client that disconnects.
  
  A response with both data and errors has the status 294. Set `partialSuccessStatus: 200` for clients or proxies that do not know it.
- 6d1272b: The defaults of the HTTP route are for a public server. A page of another website cannot use the endpoint until its origin is in `allowedOrigins`, and an operation is interrupted after 30 seconds. Change `timeout` if you have slower queries.
- 2c96e72: Add the limit `inputs`: how many values the arguments of one request may have, 1,000,000 by default. The values of an argument count again for each object that its field is read from, and so does each copy of a default.
  
  Without it, a short query could decode a long argument again for each of very many objects, or copy a large default very often. Variables that need too many defaults are an error of the request, and an argument that goes over the limit is an error of its field. `compile` refuses a default that is larger than the limit, not counting the defaults that its own input objects still add. Raise `limits.inputs` if a field of a very long list fails with "is over the limit of input values for one request".
  
  `compile` refuses a default with a property that the input object does not have, also when that property is not enumerable.
  
  An error of an argument has one location, also when the query selects the field in more places.
- ae69c65: Add `Gql.input` for input objects and `Gql.oneOf` for input objects of which a client gives exactly one field.
  
  Their fields can have defaults, refer to other input objects and refer to the type itself. A resolver receives them typed like its arguments, and `Gql.oneOf` decodes to a union with one member for each field. Compilation refuses an input object that no finite value fits, a default that contains itself, and a default with more than 100,000 parts or 10,000 levels. The limit `depth` also applies to the lists and input objects inside each variable, so raise it if your clients send lists that are deeper than 64. What a scalar of your own contains does not count, and neither do brackets that a client leaves out around one item.
- 094ec9c: Declare interfaces with `interface` and `signature`, and unions with `union`.
  
  An object type lists its interfaces in `implements`, and TypeScript and `compile` check that its fields fit them. A resolver for an interface or a union returns `as(Type, value)`, so a value without a type, or with the wrong one, does not typecheck. That needs types whose own names TypeScript knows. An object type that only an interface leads to goes in the option `types` of `schema`.
  
  `__typename` works on every type with fields. Fields with the same response key are compared for each object type that a value can have. A document that needs more than ten times the limit `selections` of these comparisons is refused.
  
  A fragment on an interface can always be used within an interface that it implements, also when no object type has it, as the explanatory text of section 5.5.2.3.4 of the specification says.
  
  A large request gives other requests a turn while it runs, also when its resolvers never wait. A deadline or an interruption stops it at that point, and not only at the end. So a large request is not synchronous, also when its resolvers are: use `Effect.runPromise` and not `Effect.runSync`.
- 663d09e: Clients can read the schema with `__schema` and `__type`, with descriptions, defaults, deprecations and directives.
  
  Inside `__schema` and `__type`, a document can select at most two lists inside each other, not counting `types` and `directives`, because types refer to each other in circles.
  
  `compile` refuses a default, or an argument of an applied directive, that the GraphQL language cannot express. An example is an object with the key `a-b` for a custom scalar. It also refuses one that the `literal` function of the scalar does not read as the same value, and one that takes more than 1,000,000 characters in the GraphQL language, also when it is only a long `String`. A description, a deprecation reason or a URL has to be valid Unicode.
- 0487646: Add the limit `work`: how many fields and items of lists one request may ask for, 100,000 by default. Without it, a small query on lists inside lists can keep a server busy for seconds.
  
  An operation is refused before any resolver runs when it would need more with `listSize` items in each list, 10 by default. One that really needs more is stopped: its resolvers are interrupted, and the response has `data: null` and an error. A mutation keeps the writes that ended before that, and its error says so. Long keys, long texts, the values in your own scalars and errors count too.
  
  If a query that you need fails with "needs more work than the limit" or "can need more work than the limit", raise `limits.work`, or lower `limits.listSize` when your lists are short. `Number.MAX_SAFE_INTEGER` turns the limit off.
- 2cb1bdc: `Gql.loader(resolver)` makes a cache for one operation in front of a `RequestResolver` of Effect. Fields that run at the same time read their keys in one batch, and each key once. It returns a `Cache`, so `Cache.invalidate` makes a later field of a mutation see what an earlier one wrote.
  
  A loader interrupts a batch when nothing waits for it any more, except a read that operations share through `RequestResolver.withCache`. `RequestResolver.asCache` does not do that. Make a loader for each operation, because it does not know who asks. When each field needs one key, a batch has at most as many keys as `concurrency` allows resolvers, which is 16 by default.
- a712bcb: `schema` takes the fields of a mutation: `Gql.schema({ query, mutation: { renameUser } })`. Their services are part of the type of the schema.
  
  Each root field of a mutation is complete, with everything below it, before the next one starts. A root field that makes all of `data` null stops the later ones. Nothing undoes the writes that ran before.
  
  Introspection and `toSDL` have the type of the mutation.
- bbae30c: Record what requests do with the spans, metrics and logs of Effect. Each operation has a span `GraphQL.operation`, the metrics `graphql_operation_duration`, `graphql_requests_refused` and `graphql_batch_size` count with labels that a client cannot choose, and the log of a failed resolver names its field.
- 8745ea8: An operation of a type that the schema does not have, such as a subscription, is a validation error: an `InvalidRequestError` with the `phase` "validate".
- 89996c3: `toSDL` writes a compiled schema in the GraphQL language, with descriptions, defaults and directives.
- b2ed461: Run text queries with `execute(compiled, { document, operationName, variables })`. It returns `Effect<ExecutionResult, never, R>`, where `R` has the services that the resolvers of the schema need.
  
  A request that cannot run gives a result with `errors` and without `data`, and none of its resolvers run. `prepare` checks a document and selects its operation without running it, and fails with an `InvalidRequestError`. The operation that it returns can run any number of times with other variables.
  
  A query can use arguments, variables, defaults, aliases and repeated fields, on objects, lists and the five built-in scalars.
  
  `compile` takes options: `concurrency` for the resolvers of one request (16 by default), and `limits` for the bytes, tokens, depth and errors of a document. An invalid option is a problem of the `InvalidSchemaError`.
- 483bfc4: Declare a schema with `schema`, `object`, `field`, `property`, `list`, `nonNull`, `String` and `ID`, and check it with `compile`.
  
  Types and fields infer from each other. A resolver receives its parent and its decoded arguments, has to return what its output type accepts, and needs an `errors` policy when it can fail: a function, or `mask` to tell clients nothing. The services that resolvers need stay in the type of the schema. `compile` fails with an `InvalidSchemaError` that lists the problems with their places.

### Patch Changes

- 778ec1f: The README says how to install the library and how to get from the first example to a server, and what a loader does with the work after its last answer.
