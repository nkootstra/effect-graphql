import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { git, pullRequestFixture, writeFiles } from "./support.ts"

const source = "packages/graphql/src"

describe("pr:create", () => {
  it("opens one pull request for a clean, reviewed branch", () => {
    const fixture = pullRequestFixture({ allContracts: true })
    writeFiles(fixture.root, {
      [`${source}/internal/compiled.ts`]: `import { Effect } from "effect"\nexport const plan = Effect.succeed("compiled")\n`
    })
    const head = fixture.commitReviewed()

    const result = fixture.createPullRequest()

    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
    const calls = fixture.clientCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.slice(0, 10)).toEqual([
      "pr", "create", "--repo", fixture.remote, "--base", "main", "--head", "feature", "--title", "test: open a fixture"
    ])
    expect(calls[0]).not.toContain("--draft")
    expect(git(fixture.remote, "rev-parse", "feature")).toBe(head)

    const body = readFileSync(calls[0]?.at(-1) ?? "", "utf8")
    expect(body).toContain("Describes the fixture change.")
    expect(body).toContain(`\`${head}\` on \`${fixture.base}\``)
    // The small set of the other scenarios has one test. This one has to run the real contract tests.
    expect(Number(/^- behavior: passed \((\d+) contract tests\)$/m.exec(body)?.[1])).toBeGreaterThan(1000)
    expect(body).toContain("### Review\n\nNo boundary changed.")
  })

  it("runs the same check for a draft", () => {
    const fixture = pullRequestFixture()
    fixture.commitReviewed()

    expect(fixture.createPullRequest("--draft").status).toBe(0)
    expect(fixture.clientCalls()).toHaveLength(1)
    expect(fixture.clientCalls()[0]).toContain("--draft")
  })

  it("runs the same check for a release branch", () => {
    const fixture = pullRequestFixture()
    git(fixture.root, "branch", "--move", "release/next")
    const manifest = join(fixture.root, "packages/graphql/package.json")
    const index = readFileSync(join(fixture.root, source, "index.ts"), "utf8")
    writeFiles(fixture.root, {
      "packages/graphql/package.json": readFileSync(manifest, "utf8").replace('"0.0.0"', '"0.1.0-beta.0"'),
      [`${source}/index.ts`]: `import { runFork as start } from "effect/Effect"\nexport const launch = start\n`
    })
    fixture.commitReviewed()

    const rejected = fixture.createPullRequest()
    expect(rejected.stderr).toContain("Effect.runFork starts a runtime")
    expect(fixture.clientCalls()).toEqual([])

    writeFiles(fixture.root, { [`${source}/index.ts`]: index })
    fixture.commitReviewed()
    expect(fixture.createPullRequest().status).toBe(0)
    expect(fixture.clientCalls()).toHaveLength(1)
  })
})
