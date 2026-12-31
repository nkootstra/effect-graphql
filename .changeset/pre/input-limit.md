---
"@nkootstra/effect-graphql": minor
---

Add the limit `inputs`: how many values the arguments of one request may have, 1,000,000 by default. The values of an argument count again for each object that its field is read from, and so does each copy of a default.

Without it, a short query could decode a long argument again for each of very many objects, or copy a large default very often. Variables that need too many defaults are an error of the request, and an argument that goes over the limit is an error of its field. `compile` refuses a default that is larger than the limit, not counting the defaults that its own input objects still add. Raise `limits.inputs` if a field of a very long list fails with "is over the limit of input values for one request".

`compile` refuses a default with a property that the input object does not have, also when that property is not enumerable.

An error of an argument has one location, also when the query selects the field in more places.
