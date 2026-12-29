/**
 * Checks every commit message between BASE_SHA and HEAD_SHA against the policy
 * in CONTRIBUTING.md. The message checker comes from the base commit when it
 * has one. CI runs this script from the base commit too, so a branch can only
 * loosen the policy by changing the workflow, which its owner has to review.
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { env } from "node:process"

/** The only commit made before the policy existed. */
const beforePolicy = "9c432a94a7a3ead72b890ca7d2384064d5c06fe1"
const checkerPath = "scripts/check-message.mjs"

const git = (...args: ReadonlyArray<string>) => spawnSync("git", args, { encoding: "utf8" })

const requireSha = (name: string): string => {
  const sha = env[name] ?? ""
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`${name} must be a full commit SHA, got "${sha}"`)
  return sha
}

const exists = (sha: string): boolean => git("cat-file", "-e", `${sha}^{commit}`).status === 0

const head = requireSha("HEAD_SHA")
const base = requireSha("BASE_SHA")
// GitHub sends an all-zero base when a push creates a branch.
const isNewBranch = /^0+$/.test(base)
const excluded = [...(isNewBranch ? [] : [base]), ...(exists(beforePolicy) ? [beforePolicy] : [])]

const list = git("rev-list", "--reverse", head, ...excluded.map((sha) => `^${sha}`))
if (list.status !== 0) throw new Error(`Cannot list ${base}..${head}\n${list.stderr}`)
const commits = list.stdout.split("\n").filter((line) => line !== "")

const directory = mkdtempSync(join(tmpdir(), "check-commits-"))
try {
  const trusted = git("show", `${isNewBranch ? head : base}:${checkerPath}`)
  let checker = checkerPath
  if (trusted.status === 0) {
    checker = join(directory, "check-message.mjs")
    writeFileSync(checker, trusted.stdout)
  }

  for (const sha of commits) {
    const message = git("show", "-s", "--format=%B", sha).stdout
    const { status, stderr } = spawnSync(process.execPath, [checker], { input: message, encoding: "utf8" })
    if (status !== 0) {
      console.error(`${sha.slice(0, 12)} ${message.split("\n", 1)[0]}\n  ${stderr.trim()}`)
      process.exitCode = 1
    }
  }
  console.log(`Checked ${commits.length} commit messages`)
} finally {
  rmSync(directory, { recursive: true, force: true })
}
