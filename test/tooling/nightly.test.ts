import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { parse } from "yaml"
import { newestEdition } from "../../scripts/nightly/editions.ts"
import { loadCorpus } from "../conformance/corpus.ts"
import { runReference } from "../conformance/engines.ts"
import type { EngineReport, Outcome } from "../conformance/outcome.ts"
import { copyRepository, repositoryRoot, run, temporaryDirectory, writeFiles } from "./support.ts"

const upstreamSha = "a".repeat(40)
const nativeSha = "b".repeat(40)
const cases = loadCorpus()
const standards = ["GraphQL", "GraphQL over HTTP"].map((name) => ({
  name,
  adopted: "September2026",
  newest: "September2026",
  draft: "c".repeat(40)
}))
const succeeded = { BASELINE_RESULT: "success", UPSTREAM_RESULT: "success", STANDARDS_RESULT: "success" }
const target = "execution.alias.list.nullableItem"
let pinned: EngineReport

beforeAll(() => {
  pinned = runReference(cases)
})

const withOutcome = (id: string, change: Partial<Outcome>): EngineReport => {
  const outcome = pinned.outcomes[id]
  if (outcome === undefined) throw new Error(`There is no case ${id}`)
  return { ...pinned, outcomes: { ...pinned.outcomes, [id]: { ...outcome, ...change } } }
}

/** An upstream report in which one case has these errors, of any shape. */
const withErrors = (errors: ReadonlyArray<unknown>): EngineReport =>
  withOutcome(target, { errors: errors as Outcome["errors"] })

/** Runs the report on the given result files. `undefined` leaves a file out. */
const report = (files: Readonly<Record<string, unknown>> = {}, env: Readonly<Record<string, string>> = {}) => {
  const directory = temporaryDirectory()
  const contents = { "pinned.json": pinned, "upstream.json": pinned, "standards.json": standards, ...files }
  writeFiles(directory, Object.fromEntries(
    Object.entries(contents).flatMap(([name, value]) => value === undefined ? [] : [[`${name.replace(".json", "")}/${name}`, JSON.stringify(value)]])
  ))
  const out = join(directory, "report.json")
  const { status, stdout, stderr } = run(repositoryRoot, process.execPath, [
    "scripts/nightly/report.ts", "--results", directory, "--out", out
  ], { ...succeeded, UPSTREAM_SHA: upstreamSha, NATIVE_SHA: nativeSha, ...env })
  if (stderr !== "") throw new Error(stderr)
  const written = JSON.parse(readFileSync(out, "utf8")) as {
    readonly status: string
    readonly differing: ReadonlyArray<{ readonly id: string; readonly input: { readonly document: string } }>
  }
  return { status, stdout, written }
}

describe("nightly report", () => {
  it("passes when every case agrees, and says that the native engine takes no part", () => {
    const { status, stdout, written } = report()

    expect(status).toBe(0)
    expect(written).toMatchObject({
      status: "agreed",
      commits: { native: nativeSha, upstream: upstreamSha },
      versions: { pinned: "17.2.0", upstream: "17.2.0" },
      cases: cases.length,
      differing: [],
      replay: `git checkout ${nativeSha} && pnpm install --frozen-lockfile && UPSTREAM_SHA=${upstreamSha} pnpm run nightly`
    })
    expect(stdout).toContain("The native engine does not take part")
  })

  it("fails on a difference and names the case, its input and both sides", () => {
    const { status, stdout, written } = report({ "upstream.json": withOutcome(target, { data: null }) })

    expect(status).toBe(1)
    expect(written.status).toBe("different")
    expect(written.differing.map(({ id }) => id)).toEqual([target])
    expect(written.differing[0]?.input.document).toBe("{ health team: users { name } }")
    expect(stdout).toContain("upstream changed `data: expected {\"health\"")
  })

  it("fails when both engines agree with each other but not with the specification", () => {
    const wrong = withOutcome(target, { calls: [] })
    expect(report({ "pinned.json": wrong, "upstream.json": wrong }).written.status).toBe("different")
  })

  it.each<readonly [string, () => Readonly<Record<string, unknown>>, string]>([
    ["a missing upstream result", () => ({ "upstream.json": undefined }), "upstream.json: ENOENT"],
    ["a missing baseline", () => ({ "pinned.json": undefined }), "pinned.json: ENOENT"],
    ["a missing standards result", () => ({ "standards.json": undefined }), "standards.json: ENOENT"],
    ["an empty standards result", () => ({ "standards.json": [] }), "standards.json: it does not list each specification once"],
    ["a standards result with a list as edition", () => ({ "standards.json": standards.map((item) => ({ ...item, newest: [item.newest] })) }), "it has no edition and draft for GraphQL"],
    ["a standards result without a draft", () => ({ "standards.json": standards.map((item) => ({ ...item, draft: "" })) }), "it has no edition and draft for GraphQL"],
    ["a malformed error path", () => ({ "upstream.json": withErrors([{ path: null }]) }), "path is not a list"],
    ["a malformed error location", () => ({ "upstream.json": withErrors([{ locations: [{ line: 0, column: 1 }] }]) }), "has an invalid location"],
    ["a case that did not run", () => ({ "upstream.json": { ...pinned, outcomes: {} } }), "did not run with the upstream engine"],
    ["a malformed result", () => ({ "upstream.json": { ...pinned, outcomes: { [target]: { phase: "later" } } } }), "has an unknown phase"]
  ])("fails on %s", (_name, files, failure) => {
    const { status, stdout, written } = report(files())

    expect(status).toBe(1)
    expect(written.status).toBe("failed")
    expect(stdout).toContain(failure)
  })

  it("fails when the upstream commit is unknown", () => {
    const { status, stdout } = report({}, { UPSTREAM_SHA: "" })
    expect(status).toBe(1)
    expect(stdout).toContain("UPSTREAM_SHA is not a full commit SHA")
    expect(stdout).toContain("Replay: not possible")
  })

  it.each(["failure", "cancelled", "skipped", ""])("fails when a job ended as %j", (result) => {
    for (const job of ["baseline", "upstream", "standards"]) {
      const { status, stdout, written } = report({}, { [`${job.toUpperCase()}_RESULT`]: result })
      expect(status).toBe(1)
      expect(written.status).toBe("failed")
      expect(stdout).toContain(`the ${job} job ended as ${result}`)
    }
  })

  it("names the phase in which the upstream job failed", () => {
    const { stdout, written } = report({ "upstream.json": undefined }, { UPSTREAM_RESULT: "failure", UPSTREAM_PHASE: "adapter" })
    expect(stdout).toContain("the upstream job ended as failure in phase: adapter")
    expect(written).toMatchObject({ upstreamPhase: "adapter", commits: { upstream: upstreamSha } })
  })

  it("notices when upstream starts to follow a rule that has a recorded exception", () => {
    const corrected = { ...pinned, outcomes: { ...pinned.outcomes, "schema.directive.selfReference": { phase: "schema", errors: [], calls: [] } } }
    const { written } = report({ "upstream.json": corrected })
    expect(written.status).toBe("different")
    expect(written.differing).toMatchObject([{ id: "schema.directive.selfReference", upstream: [], pinned: [] }])
    // The exception does not apply to a newer version, and the change still has to be visible.
    expect(report({ "upstream.json": { ...corrected, version: "17.3.0" } }).written.differing.map(({ id }) => id))
      .toEqual(["coercion.float.underflow", "schema.directive.selfReference", "schema.directive.closedCycle"])
  })

  it("notices a rejection without a reason", () => {
    const { reason: _, ...silent } = pinned.outcomes["schema.oneOf.selfReference"] ?? { phase: "schema", errors: [], calls: [] }
    const upstream = { ...pinned, outcomes: { ...pinned.outcomes, "schema.oneOf.selfReference": silent } }
    expect(report({ "upstream.json": upstream }).written.status).toBe("different")
  })

  it("accepts another wording of the same rejection", () => {
    const { reason = "" } = pinned.outcomes["schema.oneOf.selfReference"] ?? {}
    const upstream = withOutcome("schema.oneOf.selfReference", { reason: `Invalid schema: ${reason}!` })
    expect(report({ "upstream.json": upstream }).written.status).toBe("agreed")
  })

  it("notices a pinned result that was rejected for another reason", () => {
    const { status, stdout } = report({ "pinned.json": withOutcome("schema.oneOf.selfReference", { reason: "TypeError" }) })
    expect(status).toBe(1)
    expect(stdout).toContain("pinned differs from the specification: `reason: TypeError`")
  })

  it("needs an explicit package, so that a lost argument does not compare the pinned one with itself", () => {
    const out = join(temporaryDirectory(), "out.json")
    const { status, stderr } = run(repositoryRoot, process.execPath, ["scripts/nightly/run-corpus.ts", "--out", out])
    expect(status).toBe(1)
    expect(stderr).toContain("--reference is required")
    expect(existsSync(out)).toBe(false)
  })

  it("notices a schema that is rejected for another reason", () => {
    const upstream = withOutcome("schema.oneOf.selfReference", { reason: "Cannot read properties of undefined" })
    const { stdout, written } = report({ "upstream.json": upstream })
    expect(written.status).toBe("different")
    expect(stdout).toContain("became Cannot read properties of undefined")
  })

  it("does not apply an exception to another version of GraphQL.js", () => {
    const { written } = report({ "upstream.json": { ...pinned, version: "17.3.0" } })
    expect(written.differing.map(({ id }) => id)).toEqual(["coercion.float.underflow", "schema.directive.selfReference", "schema.directive.closedCycle"])
  })

  it("accepts results that differ only where the specification leaves room", () => {
    const { calls = [] } = pinned.outcomes[target] ?? {}
    expect(calls.toReversed()).not.toEqual(calls)
    expect(report({ "upstream.json": withOutcome(target, { calls: calls.toReversed() }) }).written.status).toBe("agreed")
  })

  it("still reports when the cases cannot be read", () => {
    const root = copyRepository()
    writeFiles(root, { "test/conformance/corpus/broken.json": "[" })
    rmSync(join(root, "pnpm-lock.yaml"))
    const { status, stdout } = run(root, process.execPath, [
      "scripts/nightly/report.ts", "--results", root, "--out", join(root, "report.json")
    ], { UPSTREAM_SHA: upstreamSha, NATIVE_SHA: nativeSha, BASELINE_RESULT: "failure" })
    expect(status).toBe(1)
    expect(stdout).toContain("Failure: `corpus: ")
    expect(stdout).toContain("Failure: `lockfile: ")
    expect(readFileSync(join(root, "report.json"), "utf8")).toContain(`"status": "failed"`)
  })

  it("does not let upstream output add Markdown to the summary", () => {
    const { stdout } = report({ "upstream.json": withOutcome(target, { calls: ["`\n# Injected"] }) })
    expect(stdout).toContain("Injected")
    expect(stdout).not.toMatch(/^# Injected/m)
    for (const line of stdout.split("\n")) expect((line.match(/`/g) ?? []).length % 2).toBe(0)
  })
})

describe("upstream build", () => {
  it.each(["main", "abc123", `${"a".repeat(40)};id`])("refuses to replay %s", (sha) => {
    const { status, stdout, stderr } = run(repositoryRoot, "bash", ["scripts/nightly/build-upstream.sh"], { UPSTREAM_SHA: sha })
    expect(status).toBe(2)
    expect(stdout).toBe("")
    expect(stderr).toContain(`Not a full commit SHA: ${sha}`)
  })
})

describe("newest edition", () => {
  const index = "https://spec.graphql.org/"

  it("orders editions by date and ignores other links", () => {
    const html = `<a href="./draft/">x</a><a href="/October2021/">x</a><a href="./September2026">x</a><a href="./September2025/">x</a>`
    expect(newestEdition(html, index)).toBe("September2026")
  })

  it("reads absolute links", () => {
    const html = `<a href="./September2026/">x</a><a href="https://spec.graphql.org/April2027/">x</a>`
    expect(newestEdition(html, index)).toBe("April2027")
  })

  it.each([`href='./April2027/'`, "href=./April2027/", `HREF = "/April2027"`])("reads a link written as %s", (link) => {
    expect(newestEdition(`<a href="./September2026/">x</a><a ${link}>x</a>`, index)).toBe("April2027")
  })

  it("ignores editions on another site", () => {
    const html = `<a href="./September2026/">x</a><a href="https://http-spec.graphql.org/April2027/">x</a>`
    expect(newestEdition(html, index)).toBe("September2026")
  })

  it("fails when the index has no edition", () => {
    expect(() => newestEdition(`<a href="./draft/">x</a>`, index)).toThrow("links no dated edition")
  })
})

/** Runs the freshness check with a `gh` that executes the given shell command. */
const freshness = (client: string) => {
  const directory = temporaryDirectory()
  writeFiles(directory, { gh: `#!/bin/sh\n${client}\n` })
  chmodSync(join(directory, "gh"), 0o755)
  return run(repositoryRoot, process.execPath, ["scripts/nightly/freshness.ts"], {
    PATH: `${directory}:${process.env["PATH"] ?? ""}`,
    GITHUB_REPOSITORY: "nkootstra/effect-graphql"
  })
}
const hoursAgo = (hours: number) => `echo ${new Date(Date.now() - hours * 3_600_000).toISOString()}`

describe("nightly freshness", () => {
  it("is quiet after a recent comparison", () => {
    expect(freshness(hoursAgo(47)).stdout).toBe("The last successful comparison is 47 hours old\n")
  })

  it("asks for scheduled successes of the nightly workflow on main", () => {
    const { stdout } = freshness(`echo "$*" >&2; exit 1`)
    expect(stdout).toContain(
      "run list --repo nkootstra/effect-graphql --workflow upstream-nightly.yml --branch main --event schedule --status success"
    )
    expect(existsSync(join(repositoryRoot, ".github/workflows/upstream-nightly.yml"))).toBe(true)
  })

  it.each([
    ["an old comparison", hoursAgo(49), "is 49 hours old"],
    ["no comparison", "true", "No comparison has succeeded yet"],
    ["an unreadable history", "echo denied >&2; exit 1", "Cannot read the nightly runs: denied"]
  ])("warns about %s without failing", (_name, client, warning) => {
    const { status, stdout } = freshness(client)
    expect(stdout).toMatch(/^::warning /)
    expect(stdout).toContain(warning)
    expect(status).toBe(0)
  })
})

describe("the nightly workflow", () => {
  const text = readFileSync(join(repositoryRoot, ".github/workflows/upstream-nightly.yml"), "utf8")
  const workflow = parse(text) as {
    readonly on: { readonly schedule: unknown }
    readonly permissions: unknown
    readonly jobs: Readonly<Record<string, { readonly if?: string; readonly needs?: unknown; readonly permissions?: unknown; readonly steps: ReadonlyArray<{ readonly if?: string; readonly uses?: string; readonly run?: string; readonly with?: unknown; readonly env?: unknown }> }>>
  }

  it("runs at night in Amsterdam", () => {
    expect(workflow.on.schedule).toEqual([{ cron: "17 3 * * *", timezone: "Europe/Amsterdam" }])
  })

  it("reports even when another job failed", () => {
    expect(workflow.jobs["report"]?.if).toBe("always()")
    expect(workflow.jobs["report"]?.needs).toEqual(["baseline", "upstream", "standards"])
    const steps = workflow.jobs["report"]?.steps ?? []
    const downloads = steps.filter(({ uses }) => uses?.startsWith("actions/download-artifact@"))
    expect(downloads.map((step) => step.with)).toEqual(["pinned", "upstream", "standards"].map((name) => ({
      name: `result-${name}`,
      path: `\${{ runner.temp }}/results/${name}`
    })))
    const command = steps.findIndex((step) => step.run?.startsWith("node scripts/nightly/report.ts"))
    expect(steps.slice(steps.findIndex((step) => step === downloads[0])).map((step) => step.if)).toEqual(Array(5).fill("always()"))
    expect(steps[command]?.env).toMatchObject({
      BASELINE_RESULT: "${{ needs.baseline.result }}",
      UPSTREAM_RESULT: "${{ needs.upstream.result }}",
      STANDARDS_RESULT: "${{ needs.standards.result }}"
    })
  })

  it("gives upstream code neither secrets nor write access", () => {
    expect(workflow.permissions).toEqual({ contents: "read" })
    for (const job of Object.values(workflow.jobs)) expect(job.permissions).toBeUndefined()
    expect(text).not.toMatch(/secrets\.|github\.token|actions\/cache/)
  })
})
