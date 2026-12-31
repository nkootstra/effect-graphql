import { type SpawnSyncReturns, spawnSync } from "node:child_process"
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { onTestFinished } from "vitest"

export const repositoryRoot = join(import.meta.dirname, "../..")

/** Tests must not read the developer's Git identity, hooks or signing setup, their npm token, nor write to a CI job's summary. */
const isolatedEnv: Readonly<Record<string, string | undefined>> = {
  NPM_TOKEN: undefined,
  NODE_AUTH_TOKEN: undefined,
  GITHUB_STEP_SUMMARY: "",
  GITHUB_OUTPUT: "",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture Author",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture Author",
  GIT_COMMITTER_EMAIL: "fixture@example.com"
}

export const validMessage = "test(fixture): add a commit\n\nnote: This commit exists only in a fixture.\n"

export const temporaryDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "effect-graphql-test-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

export const writeFiles = (root: string, files: Readonly<Record<string, string>>): void => {
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), contents)
  }
}

export const run = (
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
  input?: string
): SpawnSyncReturns<string> =>
  spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 100_000_000, env: { ...process.env, ...isolatedEnv, ...env }, input })

export const git = (cwd: string, ...args: ReadonlyArray<string>): string => {
  const { status, stdout, stderr } = run(cwd, "git", args)
  if (status !== 0) throw new Error(`git ${args.join(" ")} exited with ${status}\n${stderr}`)
  return stdout.trim()
}

export const commit = (cwd: string, message = validMessage): string => {
  git(cwd, "add", "--all")
  git(cwd, "commit", "--quiet", "--allow-empty", "--message", message)
  return git(cwd, "rev-parse", "HEAD")
}

/** A copy of this repository's current files, without the `omitted` ones, with its installed packages linked in. */
export const copyRepository = (omitted: (file: string) => boolean = () => false): string => {
  const root = join(temporaryDirectory(), "repository")
  const files = git(repositoryRoot, "-c", "core.quotePath=false", "ls-files", "--cached", "--others", "--exclude-standard").split("\n")
  for (const file of files) {
    if (!omitted(file) && existsSync(join(repositoryRoot, file))) cpSync(join(repositoryRoot, file), join(root, file))
  }
  for (const directory of ["node_modules", "packages/graphql/node_modules", "test/conformance/reference/node_modules"]) {
    symlinkSync(join(repositoryRoot, directory), join(root, directory))
  }
  return root
}

export interface PullRequestFixture {
  readonly root: string
  readonly remote: string
  readonly base: string
  /** Commits every change and writes a passing review of the new head. */
  readonly commitReviewed: (findings?: string) => string
  readonly createPullRequest: (...args: ReadonlyArray<string>) => SpawnSyncReturns<string>
  /** The argument lists of every call to the stub GitHub client after signing in. */
  readonly clientCalls: () => ReadonlyArray<ReadonlyArray<string>>
}

export const contracts = "packages/graphql/test/contracts"

/**
 * A branch ready for `pr:create`: a real Git remote, and a stub in place of the GitHub client.
 * The command runs the real check, but over one small contract test, unless `allContracts` keeps all of them.
 */
export const pullRequestFixture = ({ signedIn = true, allContracts = false } = {}): PullRequestFixture => {
  const root = copyRepository((file) => !allContracts && file.startsWith(`${contracts}/`))
  if (!allContracts) {
    writeFiles(root, {
      [`${contracts}/small.test.ts`]: `import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

it.effect("succeeds", () => Effect.map(Effect.succeed(1), (value) => expect(value).toBe(1)))
`
    })
  }
  const outside = dirname(root)
  const remote = join(outside, "remote.git")
  const bin = join(outside, "bin")
  const log = join(outside, "gh.log")
  const review = join(outside, "review.md")
  const body = join(outside, "body.md")

  git(outside, "init", "--quiet", "--bare", "--initial-branch=main", remote)
  git(root, "init", "--quiet", "--initial-branch=main")
  git(root, "remote", "add", "origin", remote)
  const base = commit(root)
  git(root, "push", "--quiet", "origin", "main")
  git(root, "switch", "--quiet", "--create", "feature")

  writeFiles(outside, {
    "bin/gh": `#!/usr/bin/env node
if (process.argv[2] === "auth") process.exit(${signedIn ? 0 : 1})
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n")
console.log("https://example.com/pull/1")
`,
    "body.md": "Describes the fixture change.\n"
  })
  chmodSync(join(bin, "gh"), 0o755)

  return {
    root,
    remote,
    base,
    commitReviewed: (findings = "No boundary changed.") => {
      const head = commit(root)
      writeFileSync(review, `Head: ${head}\nBase: ${base}\nBlocking findings: none\n\n${findings}\n`)
      return head
    },
    createPullRequest: (...args) =>
      run(root, process.execPath, [
        "scripts/pr-create.ts", "--title", "test: open a fixture", "--body-file", body, "--review", review, ...args
      ], { PATH: `${bin}${delimiter}${process.env["PATH"]}` }),
    clientCalls: () =>
      existsSync(log)
        ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as ReadonlyArray<string>)
        : []
  }
}
