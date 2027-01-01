---
"@nkootstra/effect-graphql": minor
---

`resolveCoordinate` finds the part of a compiled schema that a schema coordinate names, such as `User.name`, `Query.user(id:)`, `Role.ADMIN` or `@owner(team:)`. It gives the kind and the names of that part, with its description and why it is deprecated, or `None` when the schema lacks only the last name. An `InvalidCoordinateError` says in `phase` whether the text is not a coordinate or something before the last name is missing or cannot have such a part.
