---
"@nkootstra/effect-graphql": patch
---

The span `GraphQL.operation` no longer captures a stack. In a logged cause, and in the stack of a failed span that you export, the line `at GraphQL.operation` has no position after it any more. That was an internal line of this library, the same one each time. The line `at GraphQL.execute` still says where you called it, and the span has the same name, parent and attributes as before. This matters for small operations: a very small query needs about 6% fewer instructions, and an event of a subscription about 3%, on one machine (Apple M1 Pro, Node 24).
