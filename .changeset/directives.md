---
"@nkootstra/effect-graphql": minor
---

Use directives in queries and schemas.

`@skip` and `@include` work on fields and fragments, and every rule for directives is checked before anything runs. The library does not run a directive of your own. It checks where the directive is and how it is written, but not the literal of a scalar of your own that has a variable inside, and not the values that variables have at runtime in its arguments. A condition that is `null`, which a variable with a default can be, is an error of the object that it is in. Declare a directive of your own with `directive`, and use it on a part of the schema with `apply`.

Every part of a schema that you declare, which leaves out the type `Query` itself, takes a `description` and `appliedDirectives`, and where the specification allows it also `deprecated`. `annotate` adds them to an argument or a field of an input object. `scalar` takes `specifiedBy`, `enum` takes options for its values, and `schema` takes `directives` for those that no part of the schema uses.
