---
"@nkootstra/effect-graphql": minor
---

Add the limit `inputs`: how many values the arguments of one request may have, 1,000,000 by default. The values of an argument count again for each object that its field is read from, and so does each copy of a default.

A short query could decode a long argument again for each of very many objects, or make a large default be copied very often. Variables that need too many defaults are an error of the request, and an argument that goes over the limit is an error of its field. `compile` refuses a default that is larger than the limit, not counting the defaults that its own input objects still add. Raise `limits.inputs` if a field of a very long list now fails with "is over the limit of input values for one request".

A property of a plain object in a default that is not enumerable is no longer left out. If the input object has no field with that name, `compile` now refuses the default. Remove the property from the default.

An error of an argument now has one location, also when the query selects the field in more places.
