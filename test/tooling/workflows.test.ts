import { globSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"
import { repositoryRoot, run } from "./support.ts"

interface Workflow {
  readonly on: Readonly<Record<string, unknown>>
  readonly permissions: unknown
  readonly jobs: Readonly<Record<string, Job>>
}
interface Job {
  readonly if?: string
  readonly name?: string
  readonly needs?: string | ReadonlyArray<string>
  readonly strategy?: unknown
  readonly "continue-on-error"?: unknown
  readonly steps: ReadonlyArray<{ readonly if?: string; readonly uses?: string; readonly with?: Readonly<Record<string, unknown>>; readonly run?: string; readonly "continue-on-error"?: unknown }>
}

const text = readFileSync(join(repositoryRoot, ".github/workflows/conformance.yml"), "utf8")
const workflow = parse(text) as Workflow
const final = workflow.jobs["graphql-conformance"]
/** Written out, so that removing a job from the workflow is noticed here. */
const others = [
  "quality", "native-effect", "package", "effect-contracts", "lowest-effect",
  "spec-coverage", "core-conformance", "reference-parity", "http-conformance", "measurements"
]

const commands = (job: string) => workflow.jobs[job]?.steps.flatMap((step) => step.run ?? [])

const isAbout = (action: string) => (step: Job["steps"][number]) => step.uses?.startsWith(`actions/${action}@`)

const requireSuccess = (needs: unknown, ...required: ReadonlyArray<string>) =>
  run(repositoryRoot, process.execPath, ["scripts/ci/require-success.ts", ...required], { NEEDS: JSON.stringify(needs) })

describe("the conformance workflow", () => {
  it("waits for and requires every other job", () => {
    expect(Object.keys(workflow.jobs)).toEqual([...others, "graphql-conformance"])
    expect(final?.needs).toEqual(others)
    expect(final?.steps.at(-1)?.run).toBe(`node scripts/ci/require-success.ts ${others.join(" ")}`)
  })

  it("runs each check in its job", () => {
    expect(commands("quality")).toEqual(expect.arrayContaining(["lint", "typecheck", "build", "test"].map((name) => `pnpm run ${name}`)))
    expect(commands("quality")?.at(-1)).toContain("scripts/check-commits.ts")
    expect(commands("quality")).toContain("pnpm run check:changeset")
    expect(commands("quality")).toContain("pnpm run check:docs")
    expect(commands("spec-coverage")).toContain("pnpm run check:coverage")
    for (const job of ["core-conformance", "reference-parity", "http-conformance"]) {
      expect(commands(job)).toContain(`pnpm run test:${job}`)
    }
    expect(commands("http-conformance")).toEqual(expect.arrayContaining([
      "pnpm run test:http", "pnpm run test:example", 'pnpm run check:package example --from "$RUNNER_TEMP/package"'
    ]))
    expect(commands("measurements")).toContain("pnpm run measure")
    expect(commands("native-effect")).toContain("node scripts/check-native-effect.ts")
    expect(commands("package")).toContain('pnpm run check:package pack --out "$RUNNER_TEMP/package"')
    expect(commands("effect-contracts")).toEqual(expect.arrayContaining([
      "pnpm run test:contracts", 'pnpm run check:package consume --from "$RUNNER_TEMP/package"'
    ]))
  })

  it.each(["effect-contracts", "http-conformance"])("gives %s the archive that the package job made", (job) => {
    const archive = { name: "package", path: "${{ runner.temp }}/package" }

    expect(workflow.jobs["package"]?.steps.find(isAbout("upload-artifact"))?.with).toMatchObject(archive)
    expect(workflow.jobs[job]?.needs).toBe("package")
    expect(workflow.jobs[job]?.steps.find(isAbout("download-artifact"))?.with).toEqual(archive)
    expect(commands(job)?.join("\n")).not.toContain("check:package pack")
  })

  it("tests the lowest and the newest reviewed version of each supported Node line", () => {
    expect(workflow.jobs["quality"]?.strategy).toEqual({ "fail-fast": false, matrix: { node: ["22.18.0", "22.24.0", "24.11.0", "24.24.0", "26.15.1"] } })
    // This job rejects skipped contract tests, so it covers every supported line.
    expect(workflow.jobs["native-effect"]?.strategy).toMatchObject({ matrix: { node: ["22.18.0", "24.24.0", "26.15.1"] } })
    expect(workflow.jobs["effect-contracts"]?.strategy).toEqual({
      "fail-fast": false,
      matrix: { node: ["22.18.0", "22.24.0", "24.11.0", "24.24.0", "26.0.0", "26.15.1"] }
    })
    // The server in the tests and the example needs a newer Node 22 than the library.
    expect(workflow.jobs["http-conformance"]?.strategy).toEqual({
      "fail-fast": false,
      matrix: { node: ["22.19.0", "22.24.0", "24.11.0", "24.24.0", "26.0.0", "26.15.1"] }
    })
  })

  it("runs the suites of the library and the example with the lowest Effect version too", () => {
    expect(workflow.jobs["lowest-effect"]?.strategy).toEqual({ "fail-fast": false, matrix: { node: ["22.19.0", "26.15.1"] } })
    // Every run after this script uses the version that it installed.
    expect(commands("lowest-effect")).toEqual([
      "pnpm install --frozen-lockfile",
      "node scripts/ci/use-lowest-effect.ts",
      ...["typecheck", "test:contracts", "test:core-conformance", "test:reference-parity", "test:http-conformance", "test:http", "test:example"]
        .map((name) => `pnpm run ${name}`)
    ])
  })

  it("runs every job with a matrix on the Node version of that matrix", () => {
    for (const [name, { strategy, steps }] of Object.entries(workflow.jobs)) {
      if (strategy === undefined) continue
      const versions = steps.filter(({ uses }) => uses?.startsWith("actions/setup-node@")).map((step) => step.with?.["node-version"])
      expect(versions, name).toEqual(["${{ matrix.node }}"])
    }
  })

  it("always reports under the name that the ruleset requires", () => {
    expect(final?.if).toBe("always()")
    expect(final?.name).toBeUndefined()
    expect(final?.strategy).toBeUndefined()
  })

  it("runs for every pull request, merge group and push to main", () => {
    expect(workflow.on).toEqual({ pull_request: null, merge_group: null, push: { branches: ["main"] } })
  })

  it("cannot hide a failing step or write to the repository", () => {
    expect(text).not.toContain("continue-on-error")
    // The final job has the only condition, `always()`. A skipped step would count as a success.
    expect(text.match(/^[ -]*if:.*$/gm)).toEqual(["    if: always()"])
    expect(workflow.permissions).toEqual({ contents: "read" })
  })
})

describe("every workflow", () => {
  const directory = join(repositoryRoot, ".github/workflows")

  it.each(globSync("*.{yml,yaml}", { cwd: directory }))("%s pins its actions and keeps no credentials", (file) => {
    const contents = readFileSync(join(directory, file), "utf8")
    // It would turn a failed step into a successful run.
    expect(contents).not.toContain("continue-on-error")
    const { jobs } = parse(contents) as Workflow
    const actions = Object.values(jobs).flatMap(({ steps }) => steps.filter(({ uses }) => uses !== undefined))
    const checkouts = actions.filter(({ uses }) => uses?.toLowerCase().startsWith("actions/checkout@"))
    expect(checkouts.length).toBeGreaterThan(0)
    for (const { uses } of actions) expect(uses).toMatch(/@[0-9a-f]{40}$/)
    for (const checkout of checkouts) expect(checkout.with?.["persist-credentials"]).toBe(false)
  })
})

describe("the graphql-conformance decision", () => {
  it("passes when every required job succeeded", () => {
    expect(requireSuccess({ quality: { result: "success" } }, "quality").status).toBe(0)
  })

  it.each(["failure", "cancelled", "skipped"])("fails when a job ended as %s", (result) => {
    const decision = requireSuccess({ quality: { result: "success" }, native: { result } }, "quality", "native")

    expect(decision.stdout).toContain(`FAIL native: ${result}`)
    expect(decision.status).toBe(1)
  })

  it("fails when a required job is missing, or an unlisted one appears", () => {
    expect(requireSuccess({}, "quality").status).toBe(1)
    expect(requireSuccess({ quality: { result: "success" }, extra: { result: "success" } }, "quality").status).toBe(1)
  })

  it("fails when it is given nothing to require", () => {
    expect(requireSuccess({}).status).toBe(1)
  })
})
