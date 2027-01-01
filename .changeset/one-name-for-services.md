---
"@nkootstra/effect-graphql": minor
---

Some names and forms of the API change, so that functions that do the same look the same.

**The option `request` of the HTTP route is now `services`,** as in `subscribe`. Rename it: `GqlHttp.route(api, { path: "/graphql", services: layer })`. The server does not start with the old name, because a layer that refuses requests would otherwise be left out.

**`prepare` takes the document and the name of the operation in an object,** as `execute` does. Write `Gql.prepare(compiled, { document, operationName })` instead of `Gql.prepare(compiled, document, operationName)`.

**`subscribe` refuses a `timeout` that is not longer than zero.** That is a defect, because it is a mistake in the program. Leave the option out when there is no limit.

**The types `FieldOptions`, `FieldServices` and `Implemented` are no longer exported.** They describe the inside of `field` and `object`, and a wrapper of your own around `object` cannot check with `Implemented` any more what `implements` needs. `compile` still does. `RecordServices` still gives the services of a record of fields.

Each option can now be `undefined`, which is the same as leaving it out, also with `exactOptionalPropertyTypes`. The new types `TypeServices`, `MemberInstances` and `MemberShape` are there for the compiler: with them it can write the declarations of a generic function of your own that returns a schema or a union.
