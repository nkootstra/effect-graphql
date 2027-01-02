# Upgrade

Until version 1.0, a new minor version can change the API, and so can each beta of `0.1.0`. The [changelog](../packages/graphql/CHANGELOG.md) names every such change and what to do. Install with `--save-exact`, as the README does, so that an upgrade is your own decision.

[Upgrades](../SUPPORT.md#upgrades) in SUPPORT.md says what belongs to the API, and what an upgrade of Effect can change.

## Take a newer version

1. Read [the changelog](../packages/graphql/CHANGELOG.md) from your version on. What changes for you is in bold or under "Minor Changes".
2. Install the library and the packages of Effect together, so that there is one copy of `effect`:

```sh
npm install --save-exact @nkootstra/effect-graphql@beta effect@^4.2.2
npm ls effect
```

Add the other packages of Effect that you use to the first command, such as `@effect/platform-node@^4.2.2`.

3. Run `npx tsc`. An option or a function that has another name does not typecheck.
4. [Compare the text of your schema](tools.md#find-changes-that-break-clients-in-ci) before and after, and run your tests.

## After 0.1.0-beta.0

These are in no release yet. The other pages mark them with "after 0.1.0-beta.0".

What you have to change:

| In 0.1.0-beta.0 | After it |
|---|---|
| `GqlHttp.route(api, { path, request: layer })` | The option is `services`. The server does not start with the old name |
| `Gql.prepare(compiled, document, operationName)` | `Gql.prepare(compiled, { document, operationName })` |
| A resolver can change the arrays and objects of a variable, and the other fields see that | They are [frozen](resolvers.md#do-not-change-the-arguments). Copy them first |
| In a resolver of a root field of a mutation, work from `Effect.forkChild` goes on until the fiber that called `execute` ends. In the HTTP route that is the end of the operation | It is interrupted when the root field is complete. [Wait for it, or start it in a scope of your application](resolvers.md#work-that-goes-on-after-the-response) |
| A change that such a resolver makes with `Effect.updateServiceScoped` or `Effect.annotateLogsScoped` reaches the root fields after it | It does not |
| With `errors: (error) => error`, clients get the `message` of that error | They also get its [`code`](errors.md#what-clients-see-of-an-error) when that is a string. Write `({ message }) => ({ message })` when it is not for them |
| `errors` can return an error with `extensions` or with a `code` that is not a string, or a `ResponseError`. The response leaves these out | TypeScript refuses it. Write `({ message }) => ({ message })` |
| In a document, a variable can give an argument of your own directive a wrong value: `null` where it cannot be null and the variable or the argument has a default, or a wrong part of a literal for a scalar of your own | That is an error. The field with the directive does not run, the object around a fragment with it becomes null, and so does all of `data` when the operation has it. The client has to send a value that fits, or none |
| The types `FieldOptions`, `FieldServices` and `Implemented` are exported | They are not. `RecordServices` still gives the services of a record of fields |
| A directive of your own can have the name `defer` or `stream` | These names are for [the directives of the library](defer-and-stream.md) |

What is new:

- [Subscriptions](subscriptions.md), in your own process and as server-sent events
- [`@defer` and `@stream`](defer-and-stream.md), which are experimental
- [A `code`](errors.md#what-clients-see-of-an-error) for an error
- [The option `introspection`](security.md#introspection)
- [`resolveCoordinate`](tools.md#schema-coordinates)
- [`type` and `name`](resolvers.md#check-a-document-first) of a prepared operation
