/**
 * Publishes one verified archive. Every condition is checked before npm is
 * asked to publish, and anything unclear stops the release.
 *
 * Usage: publish.ts --from <directory with the archive and its record>
 *
 * VERIFY_RESULT       result of the job that built and checked the archive
 * EXPECTED_INTEGRITY  integrity which that job reported, apart from the archive
 * RELEASE_VERSION     version that was asked for
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { env } from "node:process"
import { parseArgs } from "node:util"
import { integrityOf, type PackRecord, recordName } from "../package/tarball.ts"
import { readPolicy, tagFor } from "./policy.ts"

const libraryName = "@nkootstra/effect-graphql"
const registry = "https://registry.npmjs.org/"
/** The first npm that this workflow was reviewed with. Another major version needs a new review. */
const minimumNpm = [11, 21, 3] as const

const require = (condition: boolean, problem: string): void => {
  if (!condition) throw new Error(problem)
}

const npm = (...args: ReadonlyArray<string>) => {
  const result = spawnSync("npm", args, { encoding: "utf8", cwd: tmpdir() })
  if (result.error !== undefined) throw result.error
  return result
}

const requireNpmVersion = (): void => {
  const version = npm("--version").stdout.trim()
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number) ?? []
  const difference = minimumNpm.map((minimum, index) => (parts[index] ?? -1) - minimum).find((value) => value !== 0) ?? 0
  require(
    difference >= 0 && parts[0] === minimumNpm[0],
    `npm ${minimumNpm.join(".")} or a later ${minimumNpm[0]}.x is required, found ${version}`
  )
}

const readManifest = (archive: string) => {
  const directory = mkdtempSync(join(tmpdir(), "publish-"))
  try {
    const { status, stderr } = spawnSync("tar", ["-xzf", archive, "-C", directory, "package/package.json"], { encoding: "utf8" })
    require(status === 0, `Cannot read the manifest of ${archive}\n${stderr}`)
    return JSON.parse(readFileSync(join(directory, "package/package.json"), "utf8")) as {
      readonly name?: string
      readonly version?: string
      readonly private?: boolean
      readonly publishConfig?: { readonly access?: string }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Only an explicit "no such version" means that a version is free. An outage
 * does not, and neither does a missing package: trusted publishing needs an
 * existing one, so a maintainer publishes the first version by hand.
 */
const requireUnused = (version: string): void => {
  const { status, stdout, stderr } = npm("view", `${libraryName}@${version}`, "version", "--json", `--registry=${registry}`)
  const answer = stdout + stderr
  require(status !== 0, `${version} is already published, or the registry gave an unclear answer: ${stdout.trim()}`)
  require(/\bE404\b/.test(answer), `Cannot tell whether ${version} is published\n${stderr}`)
  require(
    answer.includes(`No match found for version ${version}`),
    `${libraryName} is not on npm. A maintainer publishes the first version by hand\n${stderr}`
  )
}

const publish = (): string => {
  const { from } = parseArgs({ options: { from: { type: "string" } } }).values
  if (from === undefined) throw new Error("--from is required")

  const policy = readPolicy()
  require(policy.enabled, "Publishing is disabled in scripts/release/policy.json")
  require(env["GITHUB_REPOSITORY"] === "nkootstra/effect-graphql", "Releases come from nkootstra/effect-graphql only")
  require(env["GITHUB_REF"] === "refs/heads/main", `Releases come from main, not from ${env["GITHUB_REF"]}`)
  require(env["VERIFY_RESULT"] === "success", `The verification ended as ${env["VERIFY_RESULT"]}`)
  for (const name of ["NPM_TOKEN", "NODE_AUTH_TOKEN"]) {
    require(env[name] === undefined, `${name} is set; releases use trusted publishing without a token`)
  }

  const record = JSON.parse(readFileSync(join(from, recordName), "utf8")) as PackRecord
  const archive = join(from, record.filename)
  const integrity = integrityOf(archive)
  require(record.commit === env["GITHUB_SHA"], `The archive was built from ${record.commit}, not from ${env["GITHUB_SHA"]}`)
  require(integrity === record.integrity, "The archive does not match its record")
  require(integrity === env["EXPECTED_INTEGRITY"], "The archive is not the one that was verified")

  const manifest = readManifest(archive)
  const version = manifest.version ?? ""
  require(manifest.name === libraryName, `The archive contains ${manifest.name}, not ${libraryName}`)
  require(manifest.private !== true && manifest.publishConfig?.access === "public", "The archive is not a public package")
  require(version === env["RELEASE_VERSION"], `The archive contains ${version}, but ${env["RELEASE_VERSION"]} was requested`)
  const tag = tagFor(version)
  const approval = policy.approved.find((item) => item.version === version)
  require(approval !== undefined, `${version} is not approved in scripts/release/policy.json`)
  require(approval?.tag === tag, `${version} is approved for ${approval?.tag}, but it belongs to ${tag}`)
  requireNpmVersion()
  requireUnused(version)

  const { status, stdout, stderr } = npm(
    "publish", archive, "--access", "public", "--tag", tag, "--ignore-scripts", `--registry=${registry}`
  )
  require(status === 0, `npm publish exited with ${status}. Check the registry before trying again.\n${stdout}${stderr}`)
  return `Published ${libraryName}@${version} as ${tag} with ${integrity}`
}

try {
  console.log(publish())
} catch (error) {
  console.error(`Stopped. ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
