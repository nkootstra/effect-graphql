import { appendFileSync, chmodSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"
import { integrityOf } from "../../scripts/package/tarball.ts"
import { readPolicy, tagFor } from "../../scripts/release/policy.ts"
import { commit, git, repositoryRoot, run, temporaryDirectory, writeFiles } from "./support.ts"

const sha = "c".repeat(40)
const manifest = JSON.parse(readFileSync(join(repositoryRoot, "packages/graphql/package.json"), "utf8")) as Readonly<
  Record<string, unknown>
>

interface Release {
  readonly manifest?: Readonly<Record<string, unknown>>
  readonly policy?: unknown
  readonly env?: Readonly<Record<string, string>>
  readonly record?: Readonly<Record<string, string>>
  /** What the registry answers when it is asked for the version. */
  readonly lookup?: string
  readonly npmVersion?: string
}

/** Runs the publish script with a stub `npm`, and returns the arguments of each publish call. */
const release = (input: Release = {}) => {
  const root = temporaryDirectory()
  for (const directory of ["scripts/release", "scripts/package"]) {
    cpSync(join(repositoryRoot, directory), join(root, directory), { recursive: true })
  }
  const version = "0.1.0-beta.0"
  const policy = input.policy ?? { enabled: true, approved: [{ version, tag: "beta" }] }
  writeFiles(root, {
    "package.json": JSON.stringify({ type: "module" }),
    "scripts/release/policy.json": JSON.stringify(policy),
    "package/package.json": JSON.stringify({ ...manifest, version, ...input.manifest }),
    "bin/npm": `#!/bin/sh
case "$1" in
  --version) echo "${input.npmVersion ?? "11.21.3"}" ;;
  view) ${input.lookup ?? "echo 'npm error code E404\nnpm error 404 No match found for version 0.1.0-beta.0' >&2; exit 1"} ;;
  publish) printf '%s\\n' "$*" >> "${root}/published" ;;
esac
`
  })
  chmodSync(join(root, "bin/npm"), 0o755)
  const packed = run(root, "tar", ["-czf", "library.tgz", "package"])
  if (packed.status !== 0) throw new Error(packed.stderr)
  const integrity = integrityOf(join(root, "library.tgz"))
  writeFileSync(
    join(root, "pack-record.json"),
    JSON.stringify({ commit: sha, filename: "library.tgz", integrity, ...input.record })
  )
  const { status, stdout, stderr } = run(root, process.execPath, ["scripts/release/publish.ts", "--from", root], {
    PATH: `${join(root, "bin")}:${process.env["PATH"] ?? ""}`,
    GITHUB_REPOSITORY: "nkootstra/effect-graphql",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: sha,
    VERIFY_RESULT: "success",
    EXPECTED_INTEGRITY: integrity,
    RELEASE_VERSION: version,
    ...input.env
  })
  const log = join(root, "published")
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []
  return { status, stdout, stderr, calls, archive: join(root, "library.tgz") }
}

describe("publishing", () => {
  it("publishes an approved archive once, with an explicit tag", () => {
    const { status, stderr, calls, archive } = release()

    expect(stderr).toBe("")
    expect(status).toBe(0)
    expect(calls).toEqual([
      `publish ${archive} --access public --tag beta --ignore-scripts --registry=https://registry.npmjs.org/`
    ])
  })

  it.each<readonly [string, Release, string]>([
    ["publishing is disabled", { policy: { enabled: false, approved: [{ version: "0.1.0-beta.0", tag: "beta" }] } }, "Publishing is disabled"],
    ["the version is not approved", { policy: { enabled: true, approved: [] } }, "is not approved"],
    ["a prerelease is approved for latest", { policy: { enabled: true, approved: [{ version: "0.1.0-beta.0", tag: "latest" }] } }, "it belongs to beta"],
    ["the archive was built from another commit", { env: { GITHUB_SHA: "d".repeat(40) } }, "was built from"],
    ["the archive differs from its record", { record: { integrity: "sha512-other" } }, "does not match its record"],
    ["the archive differs from the verified one", { env: { EXPECTED_INTEGRITY: "sha512-other" } }, "not the one that was verified"],
    ["the verified integrity is missing", { env: { EXPECTED_INTEGRITY: "" } }, "not the one that was verified"],
    ["the package has another scope", { manifest: { name: "@someone/effect-graphql" } }, "contains @someone/effect-graphql"],
    ["the package has restricted access", { manifest: { publishConfig: { access: "restricted" } } }, "not a public package"],
    ["the package is private", { manifest: { private: true } }, "not a public package"],
    ["another version was requested", { env: { RELEASE_VERSION: "0.1.0-beta.1" } }, "0.1.0-beta.1 was requested"],
    ["the version is already published", { lookup: `echo '"0.1.0-beta.0"'` }, "already published"],
    ["the package is not on npm", { lookup: "echo 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/x' >&2; exit 1" }, "A maintainer publishes the first version by hand"],
    ["the registry answers nothing", { lookup: "true" }, "unclear answer"],
    ["the registry does not answer", { lookup: "echo 'npm error code ETIMEDOUT' >&2; exit 1" }, "Cannot tell whether"],
    ["the verification failed", { env: { VERIFY_RESULT: "failure" } }, "verification ended as failure"],
    ["the ref is not main", { env: { GITHUB_REF: "refs/heads/feature" } }, "Releases come from main"],
    ["the workflow runs in a fork", { env: { GITHUB_REPOSITORY: "someone/effect-graphql" } }, "nkootstra/effect-graphql only"],
    ["a token is set", { env: { NODE_AUTH_TOKEN: "x" } }, "NODE_AUTH_TOKEN is set"],
    ["npm is too old", { npmVersion: "11.9.9" }, "npm 11.21.3 or a later 11.x is required"],
    ["npm has a major version without a review", { npmVersion: "12.0.0" }, "found 12.0.0"]
  ])("publishes nothing when %s", (_name, input, problem) => {
    const { status, stderr, calls } = release(input)

    expect(calls).toEqual([])
    expect(stderr).toContain(problem)
    expect(status).toBe(1)
  })

  it("is disabled in this repository", () => {
    expect(readPolicy()).toEqual({ enabled: false, approved: [] })
  })
})

describe("npm tags", () => {
  it.each([["0.1.0-beta.0", "beta"], ["1.0.0-rc.12", "rc"], ["0.1.0", "latest"]])("maps %s to %s", (version, tag) => {
    expect(tagFor(version)).toBe(tag)
  })

  it.each(["0.1.0-alpha.0", "0.1.0-beta", "0.1.0-beta.01", "0.1.0+build", "v0.1.0", ""])("refuses %j", (version) => {
    expect(() => tagFor(version)).toThrow("is not a beta, rc or stable version")
  })
})

describe("the publish workflow", () => {
  const text = readFileSync(join(repositoryRoot, ".github/workflows/publish.yml"), "utf8")
  const workflow = parse(text) as {
    readonly on: Readonly<Record<string, unknown>>
    readonly permissions: unknown
    readonly jobs: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  }

  const commandsOf = (job: string): ReadonlyArray<string> =>
    (workflow.jobs[job]?.["steps"] as ReadonlyArray<{ readonly run?: string }> | undefined ?? [])
      .flatMap((step) => step.run === undefined ? [] : [step.run])

  it("starts only by hand", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"])
  })

  it("verifies only main of this repository, and builds the archive once", () => {
    expect(workflow.jobs["verify"]?.["if"]).toBe("github.ref == 'refs/heads/main' && github.repository == 'nkootstra/effect-graphql'")
    expect(commandsOf("verify").filter((command) => command.startsWith("pnpm"))).toEqual([
      "pnpm install --frozen-lockfile",
      "pnpm run lint",
      "pnpm run typecheck",
      "pnpm run test",
      "pnpm run check:native-effect",
      "pnpm run check:coverage",
      "pnpm run check:docs",
      `pnpm run check:package pack --out "$RUNNER_TEMP/release"`,
      `pnpm run check:package consume --from "$RUNNER_TEMP/release"`,
      `pnpm run check:package example --from "$RUNNER_TEMP/release"`
    ])
  })

  it("verifies everything that `pnpm run check` does", () => {
    const { scripts } = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as { readonly scripts: { readonly check: string } }
    for (const command of scripts.check.split(" && ")) {
      expect(commandsOf("verify").some((step) => step === command || step.startsWith(`${command} `)), command).toBe(true)
    }
  })

  it("installs and builds nothing in the publish job", () => {
    expect(commandsOf("publish")).toEqual([`test "$(node --version)" = v24.24.0`, `node scripts/release/publish.ts --from "$RUNNER_TEMP/release"`])
  })

  it("publishes only after the verification, when the policy allows it", () => {
    expect(workflow.jobs["publish"]).toMatchObject({
      needs: "verify",
      if: "needs.verify.outputs.enabled == 'true'",
      environment: "npm"
    })
  })

  it("lets only the publish job request an npm identity, and uses no token", () => {
    expect(workflow.permissions).toEqual({ contents: "read" })
    expect(workflow.jobs["verify"]?.["permissions"]).toBeUndefined()
    expect(workflow.jobs["publish"]?.["permissions"]).toEqual({ contents: "read", "id-token": "write" })
    expect(text).not.toMatch(/secrets\.|registry-url|NPM_TOKEN|NODE_AUTH_TOKEN/)
  })
})

const libraryManifest = (fields: Readonly<Record<string, unknown>> = {}) => ({
  "packages/graphql/package.json": JSON.stringify({ ...manifest, version: "0.0.0", ...fields }, null, 2)
})
const newerDevDependencies = { effect: "9.0.0", vitest: "9.0.0" }

/** A repository with only the library's manifest and the real Changesets setup. */
const changesetFixture = () => {
  const root = temporaryDirectory()
  for (const file of [".changeset/config.json", "scripts/check-changeset.ts", "package.json"]) {
    cpSync(join(repositoryRoot, file), join(root, file))
  }
  writeFiles(root, {
    ".gitignore": "node_modules\n",
    "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
    // A fixed version, so that a real release does not change what this fixture calculates.
    ...libraryManifest(),
    "packages/other/package.json": JSON.stringify({ name: "other", version: "0.0.0", private: true }),
    "tsconfig.base.json": "{}\n",
    "packages/graphql/src/index.ts": "export {}\n"
  })
  // Like a CI checkout, this has no local branch called main.
  git(root, "init", "--quiet", "--initial-branch=base")
  const changeset = (...args: ReadonlyArray<string>) => {
    const { status, stdout, stderr } = run(root, join(repositoryRoot, "node_modules/.bin/changeset"), args)
    if (status !== 0) throw new Error(stdout + stderr)
  }
  // The script starts the installed command from the root it runs in.
  writeFiles(root, { "node_modules/.bin/changeset": `#!/bin/sh\nexec "${repositoryRoot}/node_modules/.bin/changeset" "$@"\n` })
  chmodSync(join(root, "node_modules/.bin/changeset"), 0o755)
  const base = commit(root)
  git(root, "checkout", "--quiet", "-b", "feature")
  const check = (since = base) => run(root, process.execPath, ["scripts/check-changeset.ts"], { BASE_SHA: since })
  return { root, changeset, check }
}
const minorChangeset = `---\n"@nkootstra/effect-graphql": minor\n---\n\nRun queries.\n`

const libraryChange = { "packages/graphql/src/index.ts": "export const one = 1\n" }
const readVersion = (root: string) =>
  (JSON.parse(readFileSync(join(root, "packages/graphql/package.json"), "utf8")) as { readonly version: string }).version

describe("changesets", () => {
  it("requires one for a change that users receive", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, libraryChange)
    commit(root)

    const missing = check()
    expect(missing.stderr).toContain("Run `pnpm exec changeset`")
    expect(missing.status).toBe(1)

    writeFiles(root, { ".changeset/brave-cats-run.md": minorChangeset })
    commit(root)
    expect(check()).toMatchObject({ stdout: "Every change that users receive has a changeset\n", status: 0 })
  })

  it.each(["tsconfig.json", "tsconfig.build.json", "README.md", "LICENSE", "CHANGELOG.md", "package.json"])("requires one for a change to %s", (file) => {
    const { root, check } = changesetFixture()
    const path = `packages/graphql/${file}`
    writeFiles(root, { [path]: file === "package.json" ? JSON.stringify({ ...manifest, version: "0.0.0", sideEffects: true }) : "{}\n" })
    commit(root)
    expect(check().stderr).toContain(path)
  })

  it("requires none when only development dependencies change", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, libraryManifest({ devDependencies: newerDevDependencies }))
    commit(root)
    expect(check()).toMatchObject({ stdout: "No change that users receive\n", stderr: "", status: 0 })
  })

  it.each([
    ["the peer range", { peerDependencies: { effect: "^9.0.0" } }],
    ["a dependency", { dependencies: { effect: "9.0.0" } }],
    ["the exports", { exports: { ".": "./dist/other.js" } }],
    ["the supported Node versions", { engines: { node: "^26.0.0" } }],
    ["the list of published files", { files: ["dist", "src"] }],
    ["the order of the exports", { exports: Object.fromEntries(Object.entries(manifest["exports"] as object).toReversed()) }]
  ])("requires one when %s changes together with a development dependency", (_name, fields) => {
    const { root, check } = changesetFixture()
    writeFiles(root, libraryManifest({ ...fields, devDependencies: newerDevDependencies }))
    commit(root)

    const { stderr, status } = check()
    expect(stderr).toContain("These files reach users:\npackages/graphql/package.json\n")
    expect(status).toBe(1)
  })

  it("requires one when the source changes together with a development dependency", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, { ...libraryChange, ...libraryManifest({ devDependencies: newerDevDependencies }) })
    commit(root)

    const { stderr, status } = check()
    expect(stderr).toContain("These files reach users:\npackages/graphql/src/index.ts\n")
    expect(status).toBe(1)
  })

  it.each(["tsconfig.base.json", "LICENSE"])("requires one for a change to the shared file %s", (file) => {
    const { root, check } = changesetFixture()
    writeFiles(root, { [file]: `{ "changed": true }\n` })
    commit(root)
    expect(check().stderr).toContain(file)
  })

  it("does not count a changeset that raises no version", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, { ...libraryChange, ".changeset/brave-cats-run.md": minorChangeset.replace("minor", "none") })
    commit(root)
    expect(check().stderr).toContain("These changesets need a text")
  })

  it("does not count a changeset for another package", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, { ...libraryChange, ".changeset/brave-cats-run.md": minorChangeset.replace("@nkootstra/effect-graphql", "other") })
    commit(root)
    expect(check().stderr).toContain("These changesets need a text")
  })

  it("does not count a file that Changesets does not read", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, { ...libraryChange, ".changeset/README.md": minorChangeset })
    commit(root)
    expect(check()).toMatchObject({ stdout: "", status: 1 })
  })

  it("rejects the removal of a changeset outside a release", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, { ".changeset/brave-cats-run.md": minorChangeset })
    const base = commit(root)
    git(root, "rm", "--quiet", ".changeset/brave-cats-run.md")
    commit(root)
    expect(check(base).stderr).toContain("Only a release removes changesets:\n.changeset/brave-cats-run.md")
  })

  it.each([
    ["removes the release", "---\n{}\n---\n\nNothing.\n"],
    ["lowers the release", minorChangeset.replace("minor", "patch")],
    ["removes the text", minorChangeset.replace("Run queries.\n", "")]
  ])("rejects an edit of an existing changeset that %s", (_name, text) => {
    const { root, check } = changesetFixture()
    writeFiles(root, { ".changeset/brave-cats-run.md": minorChangeset })
    const base = commit(root)
    writeFiles(root, { ".changeset/brave-cats-run.md": text })
    commit(root)
    expect(check(base).stderr).toContain("An edit cannot lower it or remove its text")
  })

  it("rejects a change of the prerelease mode outside a release", () => {
    const { root, changeset, check } = changesetFixture()
    changeset("pre", "enter", "beta")
    commit(root)
    expect(check().stderr).toContain("Only a release enters or leaves the prerelease mode")
  })

  it("accepts a changeset with Windows line endings", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, { ...libraryChange, ".changeset/brave-cats-run.md": minorChangeset.replaceAll("\n", "\r\n") })
    commit(root)
    expect(check().status).toBe(0)
  })

  it("requires none for a change to tests", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, { "packages/graphql/test/one.test.ts": "export {}\n" })
    commit(root)
    expect(check()).toMatchObject({ stdout: "No change that users receive\n", status: 0 })
  })

  it("accepts an empty changeset only with a reason", () => {
    const { root, changeset, check } = changesetFixture()
    writeFiles(root, libraryChange)
    changeset("add", "--empty")
    commit(root)
    expect(check().status).toBe(1)

    const [file = ""] = git(root, "ls-files", ".changeset/*.md").split("\n")
    appendFileSync(join(root, file), "\nOnly renames a private function.\n")
    commit(root)
    expect(check().stderr).toBe("")
    expect(check().status).toBe(0)
  })

  it("does not count an edited changeset of an earlier change", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, { ".changeset/brave-cats-run.md": minorChangeset })
    const base = commit(root)
    writeFiles(root, { ...libraryChange, ".changeset/brave-cats-run.md": `${minorChangeset}\nMore.\n` })
    commit(root)
    expect(check(base).stderr).toContain("Run `pnpm exec changeset`")
  })

  it("requires a text in every new changeset", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, {
      ...libraryChange,
      ".changeset/brave-cats-run.md": minorChangeset,
      ".changeset/calm-dogs-sit.md": minorChangeset.replace("Run queries.\n", "")
    })
    commit(root)
    expect(check().stderr).toContain("or a reason why there is none:\n.changeset/calm-dogs-sit.md")
  })

  it("rejects the name of a changeset from an earlier prerelease", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, { ".changeset/pre/brave-cats-run.md": minorChangeset })
    const base = commit(root)
    writeFiles(root, { ...libraryChange, ".changeset/brave-cats-run.md": minorChangeset })
    commit(root)
    expect(check(base).stderr).toContain("An earlier prerelease has a changeset with this name:\n.changeset/brave-cats-run.md")
  })

  it("rejects a changeset for an unknown package", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, { ".changeset/brave-cats-run.md": minorChangeset.replace("effect-graphql", "other") })
    commit(root)
    expect(check().status).toBe(1)
  })
})

/** A base with one minor changeset, and a branch on which `changeset version` made the first beta. */
const releaseFixture = () => {
  const fixture = changesetFixture()
  writeFiles(fixture.root, { ".changeset/brave-cats-run.md": minorChangeset })
  const base = commit(fixture.root)
  fixture.changeset("pre", "enter", "beta")
  fixture.changeset("version")
  return { ...fixture, base, check: () => fixture.check(base) }
}

describe("release branches", () => {
  it("turn one minor changeset into the first beta", () => {
    const { root, check } = releaseFixture()
    commit(root)
    expect(readVersion(root)).toBe("0.1.0-beta.0")
    expect(readFileSync(join(root, "packages/graphql/CHANGELOG.md"), "utf8")).toContain("Run queries.")
    expect(check()).toMatchObject({ stdout: "Release 0.1.0-beta.0 follows from its changesets\n", stderr: "", status: 0 })
  })

  it("keep the released changesets until the stable version", () => {
    const { root } = releaseFixture()
    const beta = commit(root)
    const kept = git(root, "ls-files", ".changeset").split("\n").filter((file) => file.endsWith("brave-cats-run.md"))
    expect(kept).toHaveLength(1)
    git(root, "rm", "--quiet", ...kept)
    commit(root)
    expect(run(root, process.execPath, ["scripts/check-changeset.ts"], { BASE_SHA: beta }).stderr).toContain("Only a release removes changesets")
  })

  it("can leave the prerelease mode for a stable version", () => {
    const { root, changeset, check } = releaseFixture()
    const beta = commit(root)
    changeset("pre", "exit")
    changeset("version")
    commit(root)
    expect(readVersion(root)).toBe("0.1.0")
    expect(run(root, process.execPath, ["scripts/check-changeset.ts"], { BASE_SHA: beta }).stderr).toBe("")
    expect(check().status).toBe(1)
  })

  it.each<readonly [string, (root: string) => Readonly<Record<string, string>>, string]>([
    ["an empty changelog", () => ({ "packages/graphql/CHANGELOG.md": "# Changelog\n\n## 0.1.0-beta.0\n" }), "packages/graphql/CHANGELOG.md"],
    ["another version", (root) => ({
      "packages/graphql/package.json": readFileSync(join(root, "packages/graphql/package.json"), "utf8").replace("0.1.0-beta.0", "0.2.0")
    }), "Version 0.2.0 is not what `changeset version` makes"],
    ["a change to the library", () => libraryChange, "A release cannot change anything else"],
    ["a change to the release scripts", () => ({ "scripts/release/publish.ts": "\n" }), "A release cannot change anything else"]
  ])("are rejected with %s", (_name, files, problem) => {
    const { root, check } = releaseFixture()
    writeFiles(root, files(root))
    commit(root)
    const { status, stderr } = check()
    expect(stderr).toContain(problem)
    expect(status).toBe(1)
  })

  it("are rejected when the version changed by hand", () => {
    const { root, check } = changesetFixture()
    writeFiles(root, {
      "packages/graphql/package.json": JSON.stringify({ ...manifest, version: "0.0.1" }, null, 2),
      "packages/graphql/CHANGELOG.md": "## 0.0.1\n"
    })
    commit(root)
    expect(check().status).toBe(1)
  })
})
