---
"@nkootstra/effect-graphql": minor
---

Run documents with named and inline fragments.

Every rule for fragments is checked before anything runs, and an error of a resolver lists each place that selects its field. The new limit `selections` counts the selections of a fragment again for each place in the document that uses it, 10,000 by default, so that fragments cannot multiply each other. The limit `depth` counts a fragment at the depth of that place too. `selections` also bounds the fragments and variables that operations use through fragments, because each operation checks these.

An error about a document cuts off a name after 100 characters. The errors about the values of variables do not.

The limit also holds for documents without fragments. If you raised `limits.tokens` for very large documents, raise `limits.selections` too when a request now fails with "The document has more than 10000 selections, with its fragments in place". It adds up all operations of the document.
