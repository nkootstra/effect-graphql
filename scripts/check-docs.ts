/** Checks the links of the documents. Compiles every TypeScript block against the built library, and runs the tests and the ones whose output is shown. */
import { execFileSync } from "node:child_process"
import { globSync, readFileSync } from "node:fs"
import { join, posix } from "node:path"
import { checkDocuments, readTsconfig } from "./docs/check.ts"
import { checkLinks } from "./docs/links.ts"

const root = join(import.meta.dirname, "..")
const library = join(root, "packages/graphql")
const readme = "packages/graphql/README.md"

const files = globSync(["*.md", "docs/**/*.md", "examples/*/README.md", readme], { cwd: root }).toSorted()
const documents = Object.fromEntries(files.map((file) => [file, readFileSync(join(root, file), "utf8")]))

// A build makes files that GitHub does not have, so the disk cannot say which links work.
const tracked = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }).split("\0")
const paths = new Set(["."])
for (const file of tracked) for (let path = file; path !== "." && path !== ""; path = posix.dirname(path)) paths.add(path)
// They become the changelog, which npm shows too.
const changesets = globSync(".changeset/*.md", { cwd: root })
const texts = { ...documents, ...Object.fromEntries(changesets.map((file) => [file, readFileSync(join(root, file), "utf8")])) }
const broken = checkLinks(texts, { exists: (path) => paths.has(path.replace(/\/$/, "")), shownElsewhere: [readme, ...changesets] })
const { compiled, problems: wrong, ran, tested } = checkDocuments(documents, {
  tsconfig: readTsconfig(documents[readme] ?? ""),
  compiler: join(root, "node_modules/typescript/bin/tsc"),
  vitest: join(library, "node_modules/vitest/vitest.mjs"),
  shared: [readme, ...files.filter((file) => file.startsWith("docs/"))],
  // What the documents tell the reader to install, and nothing else.
  packages: {
    effect: join(library, "node_modules/effect"),
    "@effect/platform-node": join(library, "node_modules/@effect/platform-node"),
    "@effect/vitest": join(library, "node_modules/@effect/vitest"),
    vitest: join(library, "node_modules/vitest"),
    graphql: join(root, "test/conformance/reference/node_modules/graphql"),
    "@nkootstra/effect-graphql": library,
    "@types/node": join(root, "node_modules/@types/node")
  }
})
const problems = [...broken, ...wrong]
if (problems.length > 0) {
  console.error(problems.join("\n\n"))
  process.exitCode = 1
} else if (compiled === 0 || ran === 0 || tested === 0) {
  console.error("The documents have no program to compile, to run or to test")
  process.exitCode = 1
} else console.log(`PASS ${compiled} blocks compile, ${ran} of them print what the documents say, and ${tested} have tests that pass`)
