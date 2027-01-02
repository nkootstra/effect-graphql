---
"@nkootstra/effect-graphql": patch
---

Every TypeScript example in the documentation is now a module that compiles as it is, with its imports. The first example has the schema in `schema.ts` and the query in `main.ts`, and the server imports the same schema. Its `tsconfig.json` also has `erasableSyntaxOnly` and `verbatimModuleSyntax`, which refuse what Node cannot run without a build. There is nothing to change in your code.
