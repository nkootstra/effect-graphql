/**
 * Installs the lowest Effect version that the peer range of the library allows,
 * in the library and the examples, so that a CI job can run the tests with it.
 * It changes both manifests and the lockfile, so run it in a checkout that you can throw away.
 */
import { spawnSync } from "node:child_process"
import { globSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"

const root = process.cwd()
const manifests = ["packages/graphql/package.json", ...globSync("examples/*/package.json", { cwd: root })].map((file) => join(root, file))

interface Manifest {
  readonly version?: string
  readonly dependencies?: Readonly<Record<string, string>>
  readonly devDependencies?: Readonly<Record<string, string>>
  readonly peerDependencies?: Readonly<Record<string, string>>
}

const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Manifest

const range = read(join(root, "packages/graphql/package.json")).peerDependencies?.["effect"] ?? ""
const lowest = /^\^(\d+\.\d+\.\d+)$/.exec(range)?.[1]
if (lowest === undefined) throw new Error(`Cannot read the lowest version from ${range}`)

// The packages of Effect are released together, and each one needs the others in its own version.
const names = new Set(manifests.map(read).flatMap(({ dependencies, devDependencies }) =>
  Object.keys({ ...dependencies, ...devDependencies }).filter((name) => name === "effect" || name.startsWith("@effect/"))))

const { status } = spawnSync("pnpm", ["update", "--recursive", ...[...names].map((name) => `${name}@${lowest}`)], {
  cwd: root,
  stdio: "inherit"
})
if (status !== 0) throw new Error(`pnpm update exited with ${status}`)

for (const manifest of manifests) {
  const installed = read(createRequire(manifest).resolve("effect/package.json")).version
  if (installed !== lowest) throw new Error(`${manifest} uses Effect ${installed}, not ${lowest}`)
}
console.log(`PASS the library and the examples use Effect ${lowest}`)
