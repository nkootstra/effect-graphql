---
"@nkootstra/effect-graphql": minor
---

The library checks the arguments of your own directives with the values that variables have in a request, as section 5.8.5 of the specification asks. Before, `null` from a variable passed in an argument that cannot be null when one of the two has a default, and so did a literal of a custom scalar that became wrong by a variable inside it. Both are now an error:

- of the field that has the directive, whose resolver does not run;
- of the object around a fragment that has it, which becomes `null`;
- of all of `data` when the operation has it. A subscription does not start then, also when its root field has it.

What `@skip` or `@include` leaves out is not checked. The codec of a custom scalar now runs for a literal with a variable in such an argument, once for each place in the document and each request or event of a subscription, and these values count for `limits.inputs`.

This changes requests that use a directive of your own in a document. A client that gets this error has to send a value that fits, or no value, so that the default is used. Requests in which no variable can make such an argument wrong do no extra work.
