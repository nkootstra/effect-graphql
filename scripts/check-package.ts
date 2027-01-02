/**
 * Packs the library once, inspects the archive and uses it from projects
 * outside the workspace.
 *
 *   check-package.ts                      pack, inspect and consume
 *   check-package.ts pack --out <dir>     pack and inspect; keeps the archive and its record
 *   check-package.ts consume --from <dir> consume an archive that `pack` kept
 *   check-package.ts example --from <dir> run the examples and the server of the README with an archive that `pack` kept
 */
import { spawnSync } from "node:child_process"
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { checkConsumer } from "./package/consumer.ts"
import { checkExample } from "./package/example.ts"
import { checkQuickstart } from "./package/quickstart.ts"
import { inspectTarball, integrityOf, type PackRecord, recordName } from "./package/tarball.ts"

const root = process.cwd()
const library = join(root, "packages/graphql")

/** Compilers that the published declarations must work with. */
const typescriptVersions = ["5.9.3", "6.0.3", "7.1.2"]

const run = (command: string, args: ReadonlyArray<string>, cwd = root): string => {
  // The errors of a compiler can be longer than the 1 MB that Node takes by default.
  const { status, stdout, stderr, error } = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 100_000_000 })
  if (error !== undefined) throw error
  if (status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${status}\n${stdout}${stderr}`)
  return stdout.trim()
}

const pack = (directory: string): void => {
  mkdirSync(directory, { recursive: true })
  run("pnpm", ["run", "build"])
  const { filename } = JSON.parse(run("pnpm", ["pack", "--json", "--pack-destination", directory], library)) as {
    readonly filename: string
  }
  const tarball = resolve(library, filename)
  const problems = inspectTarball(tarball, root)
  if (problems.length > 0) throw new Error(`The archive cannot be published:\n${problems.join("\n")}`)
  run(join(root, "node_modules/.bin/publint"), ["--strict", tarball])
  run(join(root, "node_modules/.bin/attw"), [tarball, "--profile", "esm-only"])

  const record: PackRecord = {
    commit: run("git", ["rev-parse", "HEAD"]),
    filename: basename(tarball),
    integrity: integrityOf(tarball)
  }
  writeFileSync(join(directory, recordName), `${JSON.stringify(record, null, 2)}\n`)
  console.log(`PASS pack ${record.filename} ${record.integrity}`)
}

/** The path of an archive that `pack` kept, if it is still the one that was packed from this commit. */
const packedTarball = (directory: string): string => {
  const record = JSON.parse(readFileSync(join(directory, recordName), "utf8")) as PackRecord
  const tarball = join(directory, record.filename)
  if (integrityOf(tarball) !== record.integrity) throw new Error(`${record.filename} is not the archive that was packed`)
  const head = run("git", ["rev-parse", "HEAD"])
  if (record.commit !== head) throw new Error(`${record.filename} was packed from ${record.commit}, not from ${head}`)
  return tarball
}

const consume = (directory: string): void => {
  const tarball = packedTarball(directory)
  for (const effect of effectVersions()) {
    for (const typescript of typescriptVersions) {
      checkConsumer(tarball, { effect, typescript })
      console.log(`PASS consume with Node ${process.version}, Effect ${effect}, TypeScript ${typescript}`)
    }
  }
}

const runExample = async (directory: string): Promise<void> => {
  const tarball = packedTarball(directory)
  for (const manifest of globSync("examples/*/package.json", { cwd: root }).toSorted()) {
    await checkExample(tarball, join(root, manifest, ".."), root)
    console.log(`PASS ${manifest}`)
  }
  await checkQuickstart(tarball, effectVersions().at(-1) ?? "")
  console.log(`PASS example with Node ${process.version}`)
}

/** The lowest Effect version the peer range allows, and the one the library is developed with. */
const effectVersions = (): ReadonlyArray<string> => {
  const { peerDependencies, devDependencies } = JSON.parse(readFileSync(join(library, "package.json"), "utf8")) as {
    readonly peerDependencies: { readonly effect: string }
    readonly devDependencies: { readonly effect: string }
  }
  const floor = /^\^(\d+\.\d+\.\d+)$/.exec(peerDependencies.effect)?.[1]
  if (floor === undefined) throw new Error(`Cannot read the lowest version from ${peerDependencies.effect}`)
  return [...new Set([floor, devDependencies.effect])]
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string" }, from: { type: "string" } }
})
const command = positionals[0] ?? "all"
if (command === "pack" && values.out !== undefined) pack(resolve(values.out))
else if (command === "consume" && values.from !== undefined) consume(resolve(values.from))
else if (command === "example" && values.from !== undefined) await runExample(resolve(values.from))
else if (command === "all") {
  const directory = mkdtempSync(join(tmpdir(), "effect-graphql-pack-"))
  try {
    pack(directory)
    consume(directory)
    await runExample(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
} else throw new Error("Usage: check-package.ts [pack --out <dir> | consume --from <dir> | example --from <dir>]")
