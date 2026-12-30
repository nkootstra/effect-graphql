---
"@nkootstra/effect-graphql": minor
---

Declare interfaces with `interface` and `signature`, and unions with `union`.

An object type lists its interfaces in `implements`, and TypeScript and `compile` check that its fields fit them. A resolver for an interface or a union returns `as(Type, value)`, so a value without a type, or with the wrong one, does not typecheck. That needs types whose own names TypeScript knows. An object type that only an interface leads to goes in the new option `types` of `schema`.

`__typename` works on every type with fields. Fields with the same response key are now compared for each object type that a value can have. A document that needs more than ten times the limit `selections` of these comparisons is refused.

A fragment on an interface can always be used within an interface that it implements, also when no object type has it, as the explanatory text of section 5.5.2.3.4 of the specification says.

`ObjectType` has a third type parameter, with the names that an annotated type needs for `as`. `OutputType`, `NullableType` and `Field` have one more too, and each has a default.

A large request now gives other requests a turn while it runs, also when its resolvers never wait. A deadline or an interruption stops it at that point, and not only at the end. If you run requests with `Effect.runSync`, use `Effect.runPromise` instead: a large one is no longer synchronous, also when its resolvers are.
