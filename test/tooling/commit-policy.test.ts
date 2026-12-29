import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { commit, copyRepository, git, repositoryRoot, run, writeFiles } from "./support.ts"

const checkMessage = (message: string) =>
  run(repositoryRoot, process.execPath, ["scripts/check-message.mjs"], {}, message).status

const policyRepository = (): string => {
  const root = copyRepository()
  git(root, "init", "--quiet")
  return root
}

describe("commit message policy", () => {
  it.each([
    "fix(execution): keep the alias\n\nissue (blocking): A failure exposed the schema name.\n",
    "feat!: rename the entry point\n\nnote: Imports change.\n\nBREAKING CHANGE: use the new name.\n",
    "docs: explain setup\r\n\r\nsuggestion: Follow the steps in order.\r\n"
  ])("accepts %j", (message) => {
    expect(checkMessage(message)).toBe(0)
  })

  it.each([
    ["no type", "keep the alias\n\nnote: Reason.\n"],
    ["an unknown type", "feature: keep the alias\n\nnote: Reason.\n"],
    ["no comment", "fix: keep the alias\n"],
    ["no blank line", "fix: keep the alias\nnote: Reason.\n"],
    ["an unlabeled comment", "fix: keep the alias\n\nReason.\n"],
    ["an empty comment", "fix: keep the alias\n\nnote: \n"],
    ["a GitHub merge commit", "Merge pull request #1 from a/b\n\nnote: Reason.\n"],
    ["a default squash message", "Keep the alias (#1)\n\n* fix: keep the alias\n"],
    ["an empty message", ""]
  ])("rejects %s", (_name, message) => {
    expect(checkMessage(message)).toBe(1)
  })

  it("is enforced by the commit-msg hook", () => {
    const root = policyRepository()
    git(root, "config", "--local", "core.hooksPath", ".githooks")
    git(root, "add", "--all")

    const rejected = run(root, "git", ["commit", "--quiet", "--message", "wip"])

    expect(rejected.stderr).toContain("Expected a conventional subject")
    expect(rejected.status).toBe(1)
    expect(commit(root)).toMatch(/^[0-9a-f]{40}$/)
  })
})

describe("check:commits", () => {
  const script = join(repositoryRoot, "scripts/check-commits.ts")
  const check = (root: string, base: string, head: string) =>
    run(root, process.execPath, [script], { BASE_SHA: base, HEAD_SHA: head })
  it("ignores commits that are already on the base", () => {
    const root = policyRepository()
    const base = commit(root, "Initial commit")
    const head = commit(root)

    const result = check(root, base, head)

    expect(result.stdout).toContain("Checked 1 commit messages")
    expect(result.status).toBe(0)
  })

  it("rejects a bad commit below a good one", () => {
    const root = policyRepository()
    const base = commit(root)
    commit(root, "wip")
    const head = commit(root)

    const result = check(root, base, head)

    expect(result.stderr).toContain("wip")
    expect(result.status).toBe(1)
  })

  it("checks the whole history when a push has no base", () => {
    const root = policyRepository()
    commit(root, "wip")
    const head = commit(root)

    expect(check(root, "0".repeat(40), head).status).toBe(1)
  })

  it("uses the base's checker, so a branch cannot loosen its own policy", () => {
    const root = policyRepository()
    const base = commit(root)
    writeFiles(root, { "scripts/check-message.mjs": "process.exitCode = 0\n" })
    const head = commit(root, "wip")

    expect(check(root, base, head).status).toBe(1)
  })

  it("fails when the range cannot be read", () => {
    const root = policyRepository()
    const head = commit(root)

    expect(check(root, "a".repeat(40), head).status).toBe(1)
    expect(check(root, "", head).status).toBe(1)
  })
})
