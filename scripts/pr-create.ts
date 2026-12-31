/**
 * Opens a pull request, but only for a commit that passed the native Effect
 * check and has a review of exactly that commit. Nothing is pushed and the
 * GitHub client is not called until every local check has passed.
 *
 * Usage: pr-create.ts --title <title> --body-file <file> --review <file> [--base <branch>] [--draft]
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { env } from "node:process"
import { parseArgs } from "node:util"
import type { NativeEffectReport } from "./check-native-effect.ts"

const { values } = parseArgs({
  options: {
    title: { type: "string" },
    "body-file": { type: "string" },
    review: { type: "string" },
    base: { type: "string", default: "main" },
    draft: { type: "boolean", default: false }
  }
})

const run = (command: string, args: ReadonlyArray<string>, extraEnv: Readonly<Record<string, string>> = {}): string => {
  const { status, stdout, stderr, error } = spawnSync(command, args, {
    encoding: "utf8",
    // When every test fails, their output is larger than the 1 MB that Node takes by default.
    maxBuffer: 100_000_000,
    env: { ...env, ...extraEnv }
  })
  if (error !== undefined) throw error
  if (status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${status}\n${stdout}${stderr}`)
  return stdout.trim()
}
const git = (...args: ReadonlyArray<string>): string => run("git", args)

const required = (name: "title" | "body-file" | "review"): string => {
  const value = values[name]
  if (value === undefined || value === "") throw new Error(`--${name} is required`)
  return value
}

const requireClean = (): void => {
  const changes = git("status", "--porcelain", "--untracked-files=all")
  if (changes !== "") throw new Error(`Commit or remove these changes first:\n${changes}`)
}

/**
 * A review file starts with `Head:`, `Base:` and `Blocking findings:` lines.
 * Naming both commits makes a review stale as soon as either one moves.
 */
const requireReview = (file: string, head: string, base: string): string => {
  const review = readFileSync(file, "utf8")
  const field = (name: string): string => {
    const found = [...review.matchAll(new RegExp(`^${name}: *(.+?) *$`, "gm"))].map(([, value]) => value)
    if (found.length !== 1) throw new Error(`The review needs exactly one \`${name}:\` line, found ${found.length}`)
    return found[0] ?? ""
  }
  if (field("Head") !== head) throw new Error(`The review covers head ${field("Head")}, not ${head}`)
  if (field("Base") !== base) throw new Error(`The review covers base ${field("Base")}, not ${base}`)
  if (field("Blocking findings") !== "none") throw new Error("The review must state `Blocking findings: none`")
  const findings = review.replace(/^(Head|Base|Blocking findings):.*$/gm, "").trim()
  if (findings === "") {
    throw new Error("The review must describe what was checked, also when no runtime behavior changed")
  }
  return findings
}

const fetchBase = (base: string): string => {
  git("fetch", "--quiet", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`)
  return git("rev-parse", `refs/remotes/origin/${base}`)
}

const requireSameHead = (head: string): void => {
  requireClean()
  if (git("rev-parse", "HEAD") !== head) throw new Error(`HEAD moved during the check; ${head} is no longer checked out`)
}

const requireSameBase = (base: string, sha: string): void => {
  if (fetchBase(base) !== sha) throw new Error(`origin/${base} moved during the check; rebase and review again`)
}

const createPullRequest = (): string => {
  const title = required("title")
  const body = readFileSync(required("body-file"), "utf8").trim()
  const { base, draft } = values

  requireClean()
  const branch = git("symbolic-ref", "--short", "HEAD")
  if (branch === base) throw new Error(`Create a branch first; ${branch} is the base`)
  const head = git("rev-parse", "HEAD")
  const baseSha = fetchBase(base)
  if (git("merge-base", baseSha, head) !== baseSha) throw new Error(`Rebase onto origin/${base} first`)
  if (baseSha === head) throw new Error(`There are no commits on top of origin/${base}`)
  run("gh", ["auth", "status"])
  const review = requireReview(required("review"), head, baseSha)

  // --git-path resolves inside the Git directory, which is not a folder named .git in a worktree.
  const evidence = git("rev-parse", "--path-format=absolute", "--git-path", "native-effect")
  mkdirSync(evidence, { recursive: true })
  const reportFile = join(evidence, `${head}.report.json`)
  rmSync(reportFile, { force: true })
  run(process.execPath, ["scripts/check-commits.ts"], { BASE_SHA: baseSha, HEAD_SHA: head })
  run(process.execPath, ["scripts/check-native-effect.ts", "--report", reportFile])

  requireSameHead(head)
  requireSameBase(base, baseSha)
  const report = JSON.parse(readFileSync(reportFile, "utf8")) as NativeEffectReport
  if (report.status !== "passed") throw new Error("The native Effect report does not record a pass")
  writeFileSync(join(evidence, `${head}.json`), `${JSON.stringify({ head, base: baseSha, report, review }, null, 2)}\n`)

  git("push", "--quiet", "origin", `${head}:refs/heads/${branch}`)
  const pushed = git("ls-remote", "--exit-code", "origin", `refs/heads/${branch}`).split("\t")[0]
  if (pushed !== head) throw new Error(`origin/${branch} is ${pushed}, but ${head} was checked`)
  requireSameHead(head)
  requireSameBase(base, baseSha)

  const bodyFile = join(evidence, `${head}.body.md`)
  writeFileSync(bodyFile, `${body}\n\n${evidenceSummary(head, baseSha, report)}\n### Review\n\n${review}\n`)
  return run("gh", [
    "pr", "create",
    // The client may default to another remote, such as the parent of a fork.
    "--repo", git("remote", "get-url", "origin"),
    "--base", base,
    "--head", branch,
    "--title", title,
    "--body-file", bodyFile,
    ...(draft ? ["--draft"] : [])
  ])
}

const evidenceSummary = (head: string, base: string, report: NativeEffectReport): string =>
  [
    "### Native Effect check",
    "",
    `\`${head}\` on \`${base}\`, checker \`${report.checker}\`, Node ${report.node}.`,
    "",
    ...report.steps.map(({ name, status, detail }) => `- ${name}: ${status} (${detail})`),
    ""
  ].join("\n")

try {
  console.log(createPullRequest())
} catch (error) {
  console.error(`No pull request was created. ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
