import { chmodSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { commit, contracts, git, pullRequestFixture, writeFiles } from "./support.ts"

const source = "packages/graphql/src"

const failingInterruptionTest = `import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Ref } from "effect"

it.effect("releases a resource when its operation is interrupted", () =>
  Effect.gen(function*() {
    const blocked = yield* Deferred.make<void>()
    const releases = yield* Ref.make(0)
    // The defect: the finalizer runs only after normal completion.
    const operation = Deferred.succeed(blocked, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.andThen(Ref.update(releases, (count) => count + 1))
    )
    const fiber = yield* Effect.forkChild(operation)
    yield* Deferred.await(blocked)
    yield* Fiber.interrupt(fiber)
    expect(yield* Ref.get(releases)).toBe(1)
  }))
`

describe("pr:create rejections", () => {
  it.each([
    {
      // Every contract test fails here. `pr:create` has to read their output, which is more than the 1 MB that Node takes by default.
      name: "an aliased runtime call",
      allContracts: true,
      files: {
        [`${source}/index.ts`]: `import { Effect as Fx } from "effect"\nconst { runSync: evaluate } = Fx\nexport const one = evaluate(Fx.succeed(1))\n`
      },
      message: "Effect.runSync starts a runtime"
    },
    {
      name: "a transitive GraphQL.js import",
      files: {
        [`${source}/index.ts`]: `export { parse } from "./internal/language.ts"\n`,
        [`${source}/internal/language.ts`]: `export { parse } from "graphql"\n`
      },
      message: "src/index.ts -> src/internal/language.ts -> graphql"
    },
    {
      name: "library source that the check would not read",
      files: { [`${source}/helper.mts`]: "export {}\n" },
      message: "must be plain .ts files"
    },
    {
      name: "a runtime started from a hidden folder",
      files: { [`${source}/.internal/start.ts`]: `import { Effect } from "effect"\nexport const start = Effect.runFork\n` },
      message: "Effect.runFork starts a runtime"
    },
    {
      name: "a public type that is not declared",
      files: { [`${source}/index.ts`]: "export interface Schema { readonly name: string }\n" },
      message: "the public API is `Schema`"
    },
    {
      name: "a failing interruption test",
      files: { [`${contracts}/leak.test.ts`]: failingInterruptionTest },
      message: "expected +0 to be 1"
    },
    {
      // The checker has to read this output too, and not only `pr:create`.
      name: "a failing test that prints over 1 MB",
      files: {
        [`${contracts}/prints.test.ts`]: `import { expect, it } from "vitest"\nit("prints", () => {\n  console.log("x".repeat(2_000_000))\n  expect(1).toBe(2)\n})\n`
      },
      message: "expected 1 to be 2"
    },
    {
      name: "a skipped contract test",
      files: {
        [`${contracts}/skipped.test.ts`]: `import { it } from "vitest"\nit.skip("is not checked", () => {})\n`
      },
      message: "none may be skipped"
    },
    {
      name: "a contract test that is marked to fail",
      files: {
        [`${contracts}/marked.test.ts`]: `import { expect, it } from "vitest"\nit.fails("is broken", () => expect(1).toBe(2))\n`
      },
      message: "A test may not be marked to fail: is broken"
    }
  ])("opens nothing for $name", ({ files, message, allContracts }) => {
    const fixture = pullRequestFixture({ allContracts })
    writeFiles(fixture.root, files)
    fixture.commitReviewed()

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain(message)
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
    expect(git(fixture.remote, "branch", "--list", "feature")).toBe("")
  })

  it("opens nothing when the check reports a failure and still exits with 0", () => {
    const fixture = pullRequestFixture()
    writeFiles(fixture.root, {
      "scripts/check-native-effect.ts": `import { writeFileSync } from "node:fs"
writeFileSync(process.argv.at(-1) ?? "", JSON.stringify({ checker: "fixture", node: process.version, status: "failed", steps: [], commands: [] }))
`
    })
    fixture.commitReviewed()

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain("does not record a pass")
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
    expect(git(fixture.remote, "branch", "--list", "feature")).toBe("")
  })

  it("opens nothing for library source that is a link to another file", () => {
    const fixture = pullRequestFixture()
    writeFiles(fixture.root, { "shared.ts": `import { Effect } from "effect"\nexport const start = Effect.runFork\n` })
    symlinkSync("../../../shared.ts", join(fixture.root, source, "linked.ts"))
    fixture.commitReviewed()

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain("must be plain .ts files")
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
  })

  it("opens nothing when the review covers an older commit", () => {
    const fixture = pullRequestFixture()
    const reviewed = fixture.commitReviewed()
    const head = commit(fixture.root)

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain(`The review covers head ${reviewed}, not ${head}`)
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
  })

  it("opens nothing when the review contradicts itself", () => {
    const fixture = pullRequestFixture()
    fixture.commitReviewed("Blocking findings: 1")

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain("exactly one `Blocking findings:` line")
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
  })

  it("pushes nothing when the GitHub client is not signed in", () => {
    const fixture = pullRequestFixture({ signedIn: false })
    fixture.commitReviewed()

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain("gh auth status exited with 1")
    expect(result.status).toBe(1)
    expect(git(fixture.remote, "branch", "--list", "feature")).toBe("")
  })

  it("opens nothing when the review describes nothing", () => {
    const fixture = pullRequestFixture()
    fixture.commitReviewed("")

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain("must describe what was checked")
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
  })

  it("opens nothing when the base moves during the check", () => {
    const fixture = pullRequestFixture()
    writeFiles(fixture.root, {
      [`${contracts}/moves-base.test.ts`]: `import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
it("merges something else while the check runs", () => {
  execFileSync("git", ["push", "--quiet", "origin", "HEAD:refs/heads/main"])
  expect(true).toBe(true)
})
`
    })
    fixture.commitReviewed()

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain("origin/main moved during the check")
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
  })

  it("opens nothing when the base moves during the push", () => {
    const fixture = pullRequestFixture()
    const head = fixture.commitReviewed()
    writeFiles(fixture.remote, { "hooks/post-receive": `#!/bin/sh\ngit update-ref refs/heads/main ${head}\n` })
    chmodSync(join(fixture.remote, "hooks/post-receive"), 0o755)

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain("origin/main moved during the check")
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
  })

  it("opens nothing when the working tree is dirty, even if Git is set to hide it", () => {
    const fixture = pullRequestFixture()
    git(fixture.root, "config", "status.showUntrackedFiles", "no")
    fixture.commitReviewed()
    writeFiles(fixture.root, { "notes.md": "not committed\n" })

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain("notes.md")
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
  })

  it("opens nothing when HEAD moves during the check", () => {
    const fixture = pullRequestFixture()
    writeFiles(fixture.root, {
      [`${contracts}/moves-head.test.ts`]: `import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
it("commits while the check runs", () => {
  execFileSync("git", ["commit", "--quiet", "--allow-empty", "--message", "moved"])
  expect(true).toBe(true)
})
`
    })
    fixture.commitReviewed()

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain("HEAD moved during the check")
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
  })

  it("opens nothing when HEAD moves during the push", () => {
    const fixture = pullRequestFixture()
    fixture.commitReviewed()
    const hook = join(fixture.remote, "hooks/post-receive")
    writeFiles(fixture.remote, {
      "hooks/post-receive": `#!/bin/sh\nenv -u GIT_DIR git -C '${fixture.root}' commit --quiet --allow-empty --message moved\n`
    })
    chmodSync(hook, 0o755)

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain("HEAD moved during the check")
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
  })

  it("opens nothing when the remote holds a different commit than the one checked", () => {
    const fixture = pullRequestFixture()
    fixture.commitReviewed()
    const hook = join(fixture.remote, "hooks/post-receive")
    writeFiles(fixture.remote, { "hooks/post-receive": `#!/bin/sh\ngit update-ref refs/heads/feature ${fixture.base}\n` })
    chmodSync(hook, 0o755)

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain(`origin/feature is ${fixture.base}`)
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
  })

  it("opens nothing when a commit message breaks the policy", () => {
    const fixture = pullRequestFixture()
    commit(fixture.root, "wip")
    fixture.commitReviewed()

    const result = fixture.createPullRequest()

    expect(result.stderr).toContain("wip")
    expect(result.status).toBe(1)
    expect(fixture.clientCalls()).toEqual([])
  })
})
