/**
 * Requires a changeset when a branch changes files that users receive. A branch
 * that changes the version is a release, and may only contain what
 * `changeset version` makes of the changesets on its base.
 *
 * Usage: BASE_SHA=<sha> check-changeset.ts
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { env } from "node:process"

const library = "packages/graphql"
const releaseFiles = [`${library}/package.json`, `${library}/CHANGELOG.md`]
/** Files outside the package that shape what is published. */
const sharedFiles = ["tsconfig.base.json", "LICENSE"]
const changesetFiles = [":(glob).changeset/*.md"]
const root = process.cwd()

const run = (command: string, args: ReadonlyArray<string>, cwd = root): string => {
  const { status, stdout, stderr, error } = spawnSync(command, args, { cwd, encoding: "utf8" })
  if (error !== undefined) throw error
  if (status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${status}\n${stdout}${stderr}`)
  return stdout.trim()
}
const changeset = (cwd: string, ...args: ReadonlyArray<string>) => run(join(root, "node_modules/.bin/changeset"), args, cwd)
const lines = (text: string): ReadonlyArray<string> => text === "" ? [] : text.split("\n")
const versionIn = (manifest: string): string => (JSON.parse(manifest) as { readonly version: string }).version
/** Everything but the development dependencies, which users do not install. The order stays, because it matters in `exports`. */
const forUsers = (manifest: string): string => JSON.stringify({ ...(JSON.parse(manifest) as object), devDependencies: undefined })

const check = (): string => {
  const given = env["BASE_SHA"] ?? ""
  if (!/^[0-9a-f]{40}$/.test(given)) throw new Error("BASE_SHA must be a full commit SHA")
  if (/^0+$/.test(given)) return "A new branch has no base to compare with"
  const base = run("git", ["merge-base", given, "HEAD"])

  const manifestFile = `${library}/package.json`
  const [manifestBefore, manifest] = [run("git", ["show", `${base}:${manifestFile}`]), readFileSync(manifestFile, "utf8")]
  const version = versionIn(manifest)
  if (version !== versionIn(manifestBefore)) return checkRelease(base, version)

  const { changedFilePatterns } = JSON.parse(readFileSync(".changeset/config.json", "utf8")) as {
    readonly changedFilePatterns: ReadonlyArray<string>
  }
  const removed = run("git", ["diff", "--name-only", "--diff-filter=D", "--no-renames", base, "--", ":(glob).changeset/**/*.md"])
  if (removed !== "") throw new Error(`Only a release removes changesets:\n${removed}`)
  for (const file of lines(run("git", ["diff", "--name-only", "--diff-filter=M", "--no-renames", base, "--", ":(glob).changeset/**/*.md"]))) {
    const text = readFileSync(file, "utf8")
    if (bumpOf(text) < bumpOf(run("git", ["show", `${base}:${file}`])) || !describesChange(text)) {
      throw new Error(`${file} described a release before this change. An edit cannot lower it or remove its text`)
    }
  }
  if (run("git", ["diff", "--name-only", base, "--", ".changeset/pre.json"]) !== "") {
    throw new Error("Only a release enters or leaves the prerelease mode")
  }
  const patterns = [...changedFilePatterns.map((item) => `${library}/${item}`), ...sharedFiles]
  const sameForUsers = forUsers(manifest) === forUsers(manifestBefore)
  const changed = lines(run("git", ["diff", "--name-only", base, "--", ...patterns.map((item) => `:(glob)${item}`)]))
    .filter((file) => file !== manifestFile || !sameForUsers)
  // An edited changeset describes an earlier change, so only a new one counts.
  const added = lines(run("git", ["diff", "--name-only", "--diff-filter=A", "--no-renames", base, "--", ...changesetFiles]))
  const incomplete = added.filter((file) => !describesChange(readFileSync(file, "utf8")))
  if (incomplete.length > 0) {
    throw new Error(`These changesets need a text and a release of the library, or a reason why there is none:\n${incomplete.join("\n")}`)
  }
  // A release in prerelease mode moves its changesets there, and would overwrite one with the same name.
  const reused = added.filter((file) => existsSync(join(".changeset/pre", basename(file))))
  if (reused.length > 0) throw new Error(`An earlier prerelease has a changeset with this name:\n${reused.join("\n")}`)
  if (changed.length > 0 && added.length === 0) {
    throw new Error(
      `These files reach users:\n${changed.join("\n")}\nRun \`pnpm exec changeset\` and commit the file it writes. ` +
        "If users notice nothing, run `pnpm exec changeset --empty` and write the reason in that file."
    )
  }
  // Rejects a changeset that names an unknown package or cannot be read, and a change with only files that are
  // no changeset, such as a README. It would also ask for one when only development dependencies changed.
  changeset(root, "status", `--since=${base}`, ...(changed.length === 0 ? ["--allow-no-changes"] : []))
  return changed.length === 0 ? "No change that users receive" : "Every change that users receive has a changeset"
}

/** `none` does not count as a bump: an empty changeset says that more clearly. */
const bumps = ["patch", "minor", "major"]
const bumpOf = (changesetText: string): number => {
  const [releases = ""] = frontMatter(changesetText)
  const [, bump = ""] = /^["']?@nkootstra\/effect-graphql["']?\s*:\s*["']?(\w+)/m.exec(releases) ?? []
  return bumps.indexOf(bump)
}

/** The releases and the text of a changeset. */
const frontMatter = (text: string): ReadonlyArray<string> => /^---\r?\n([\s\S]*?)---(?:\r?\n([\s\S]*))?$/.exec(text)?.slice(1) ?? []

/** Whether a changeset has a text and either releases the library, or nothing: then the text says why there is no release. */
const describesChange = (text: string): boolean => {
  const [releases, note = ""] = frontMatter(text)
  // `changeset --empty` writes `{}`.
  return releases !== undefined && note.trim() !== "" && (/^\s*(\{\s*\})?\s*$/.test(releases) || bumpOf(text) >= 0)
}

const checkRelease = (base: string, version: string): string => {
  const others = lines(run("git", ["diff", "--name-only", base]))
    .filter((file) => !releaseFiles.includes(file) && !file.startsWith(".changeset/"))
  if (others.length > 0) throw new Error(`A release cannot change anything else:\n${others.join("\n")}`)

  const directory = mkdtempSync(join(tmpdir(), "changeset-"))
  try {
    // The changelog names the commit of each changeset, so this needs the history.
    run("git", ["clone", "--quiet", "--shared", "--no-checkout", root, directory])
    run("git", ["checkout", "--quiet", "--detach", base], directory)
    symlinkSync(join(root, "node_modules"), join(directory, "node_modules"))
    const [before, after] = [prerelease(directory), prerelease(root)]
    if (after !== undefined && before === undefined) changeset(directory, "pre", "enter", after.tag)
    if (after?.mode === "exit" && before?.mode === "pre") changeset(directory, "pre", "exit")
    if (after === undefined && before?.mode === "pre") changeset(directory, "pre", "exit")
    changeset(directory, "version")

    const [expected, actual] = [releaseOutput(directory), releaseOutput(root)]
    const different = [...new Set([...expected.keys(), ...actual.keys()])].filter((file) => expected.get(file) !== actual.get(file))
    if (different.length > 0) {
      throw new Error(`Version ${version} is not what \`changeset version\` makes of the base. Different:\n${different.join("\n")}`)
    }
    return `Release ${version} follows from its changesets`
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const prerelease = (directory: string): { readonly mode: string; readonly tag: string } | undefined => {
  const file = join(directory, ".changeset/pre.json")
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { readonly mode: string; readonly tag: string } : undefined
}

/** Everything that `changeset version` writes or removes. */
const releaseOutput = (directory: string): ReadonlyMap<string, string> => {
  const changesets = readdirSync(join(directory, ".changeset"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(directory.length + 1))
  const files = [...changesets, ...releaseFiles.filter((file) => existsSync(join(directory, file)))]
  return new Map(files.map((file) => [file, readFileSync(join(directory, file), "utf8")]))
}

try {
  console.log(check())
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
