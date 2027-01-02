/** Compiles every TypeScript block of the documents against the built library, and runs the ones whose output is shown. */
import { globSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { checkDocuments, readTsconfig } from "./docs/check.ts"

const root = join(import.meta.dirname, "..")
const library = join(root, "packages/graphql")
const readme = "packages/graphql/README.md"

const files = globSync(["*.md", "docs/**/*.md", "examples/*/README.md", readme], { cwd: root }).toSorted()
const documents = Object.fromEntries(files.map((file) => [file, readFileSync(join(root, file), "utf8")]))

const { compiled, problems, ran } = checkDocuments(documents, {
  tsconfig: readTsconfig(documents[readme] ?? ""),
  compiler: join(root, "node_modules/typescript/bin/tsc"),
  // What the documents tell the reader to install, and nothing else.
  packages: {
    effect: join(library, "node_modules/effect"),
    "@effect/platform-node": join(library, "node_modules/@effect/platform-node"),
    "@nkootstra/effect-graphql": library,
    "@types/node": join(root, "node_modules/@types/node")
  }
})
if (problems.length > 0) {
  console.error(problems.join("\n\n"))
  process.exitCode = 1
} else if (compiled === 0 || ran === 0) {
  console.error("The documents have no program to compile and run")
  process.exitCode = 1
} else console.log(`PASS ${compiled} blocks compile, and ${ran} of them print what the documents say`)
