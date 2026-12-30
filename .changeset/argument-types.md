---
"@nkootstra/effect-graphql": minor
---

Add the scalars `Int`, `Float` and `Boolean`, lists as arguments, and `withDefault` for an argument that has a value when a client leaves it out.

An argument with a default is never absent for the resolver, and `compile` reports a default that does not fit its type. In types, `InputOutputType` and `NullableInputOutputType` replace `NonNullScalarType`, because `nonNull` and `list` also return types that work for both output and arguments. `ArgumentType` is what a field accepts for an argument: an `InputType`, or a `DefaultedType` from `withDefault`.
