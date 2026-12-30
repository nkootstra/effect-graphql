---
"@nkootstra/effect-graphql": minor
---

Run documents with named and inline fragments.

Every rule for fragments is checked before anything runs, and an error of a resolver lists each place that selects its field. The new limit `selections` counts the selections of a fragment again for each object that it is used on, 10,000 by default, so that fragments cannot multiply each other. The limit `depth` counts a fragment at the depth of that place too. `selections` also bounds the fragments and variables that operations use through fragments, because each operation checks these.

A name in an error is cut off after 100 characters.
