import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest"
import { parse } from "yaml"
import { nightlyCases, parseSeed, partsCases } from "../../scripts/nightly/cases.ts"
import { compareCorpus } from "../../scripts/nightly/compare.ts"
import { newestEdition } from "../../scripts/nightly/editions.ts"
import { engineLimit, runEngine, runReference } from "../conformance/engines.ts"
import type { Complete, EngineReport, Outcome } from "../conformance/outcome.ts"
import type { PartsComparison } from "../conformance/parts.ts"
import { loadExceptions, loadReasons } from "../conformance/exceptions.ts"
import { copyRepository, repositoryRoot, run, temporaryDirectory, writeFiles } from "./support.ts"

const upstreamSha = "a".repeat(40)
const nativeSha = "b".repeat(40)
const { corpus, generated } = nightlyCases(7)
const cases = [...corpus, ...generated]
const standards = ["GraphQL", "GraphQL over HTTP"].map((name) => ({
  name,
  adopted: "September2026",
  newest: "September2026",
  draft: "c".repeat(40)
}))
const succeeded = { BASELINE_RESULT: "success", UPSTREAM_RESULT: "success", STANDARDS_RESULT: "success" }
const target = "execution.alias.list.nullableItem"
let native: EngineReport & { readonly parts: PartsComparison }
let pinned: EngineReport

beforeAll(() => {
  const directory = mkdtempSync(join(tmpdir(), "effect-graphql-nightly-"))
  try {
    const out = join(directory, "native.json")
    const { status, stderr } = run(repositoryRoot, process.execPath, ["scripts/nightly/run-corpus.ts", "--engine", "native", "--out", out], { SEED: "7" })
    if (status !== 0) throw new Error(stderr)
    native = JSON.parse(readFileSync(out, "utf8")) as typeof native
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  pinned = runReference(cases)
  // The script runs the library twice, and GraphQL.js once for the responses in parts.
}, 4 * engineLimit + 10_000)

const withOutcome = (id: string, change: Partial<Outcome>, report = pinned): EngineReport => {
  const outcome = report.outcomes[id]
  if (outcome === undefined) throw new Error(`There is no case ${id}`)
  return { ...report, outcomes: { ...report.outcomes, [id]: { ...outcome, ...change } } }
}

/** An upstream report in which one case has these errors, of any shape. */
const withErrors = (errors: ReadonlyArray<unknown>): EngineReport =>
  withOutcome(target, { errors: errors as Outcome["errors"] })

/** Runs the report on the given result files. `undefined` leaves a file out. */
const report = (files: Readonly<Record<string, unknown>> = {}, env: Readonly<Record<string, string>> = {}) => {
  const directory = temporaryDirectory()
  const contents = { "native.json": native, "pinned.json": pinned, "upstream.json": pinned, "standards.json": standards, ...files }
  writeFiles(directory, Object.fromEntries(
    Object.entries(contents).flatMap(([name, value]) => value === undefined ? [] : [[`${name.replace(".json", "")}/${name}`, JSON.stringify(value)]])
  ))
  const out = join(directory, "report.json")
  const { status, stdout, stderr } = run(repositoryRoot, process.execPath, [
    "scripts/nightly/report.ts", "--results", directory, "--out", out
  ], { ...succeeded, SEED: "7", UPSTREAM_SHA: upstreamSha, NATIVE_SHA: nativeSha, ...env })
  if (stderr !== "") throw new Error(stderr)
  const written = JSON.parse(readFileSync(out, "utf8")) as {
    readonly status: string
    readonly differing: ReadonlyArray<{ readonly id: string; readonly input: { readonly document: string } }>
  }
  return { status, stdout, written }
}

/** The lines of the summary that start with a generated case, after a change of its phase in some engines. */
const linesAfter = (id: string, ...files: ReadonlyArray<string>) => {
  const change = { phase: "validate", errors: [{ locations: [{ line: 1, column: 1 }] }], calls: [] } as const
  const { data: _, complete: __, ...rejected } = { ...pinned.outcomes[id], ...change }
  const { stdout, written } = report(Object.fromEntries(files.map((file) => [file, { ...pinned, outcomes: { ...pinned.outcomes, [id]: rejected } }])))
  expect(written.status).toBe("different")
  return stdout.split("\n").filter((line) => /^- `(parts\.)?generated\.7\./.test(line))
}
const executed = () => generated.map(({ id }) => id).find((id) => pinned.outcomes[id]?.phase === "execute") ?? "none"

describe("nightly report", () => {
  it("passes when every case agrees, and says how to repeat the comparison", () => {
    const { status, stdout, written } = report()

    expect(status).toBe(0)
    expect(written).toMatchObject({
      status: "agreed",
      commits: { native: nativeSha, upstream: upstreamSha },
      versions: { pinned: "17.2.0", upstream: "17.2.0" },
      seed: 7,
      cases: cases.length,
      generated: generated.length,
      refused: native.refused,
      differing: [],
      replay: `git checkout ${nativeSha} && pnpm install --frozen-lockfile && SEED=7 UPSTREAM_SHA=${upstreamSha} pnpm run nightly`
    })
    expect(stdout).toContain("without a feature that these cases need: none")
  })

  it("says how many responses in parts were compared, and which ones are divided differently and right", () => {
    expect(native.parts.compared).toBeGreaterThan(200)
    const known = { ...native.parts, compared: 240, mixed: ["parts.generated.7.1"], explained: ["parts.generated.7.2", "parts.generated.7.3"] }
    const { status, stdout, written } = report({ "native.json": { ...native, parts: known } })
    expect(status).toBe(0)
    expect(written).toMatchObject({ status: "agreed", parts: { cases: 2_000, compared: 240, mixed: known.mixed, explained: known.explained } })
    expect(stdout).toContain("- Responses in parts compared with pinned: 240, of which divided differently and right: 2 (`parts.generated.7.2`, `parts.generated.7.3`)")
    expect(stdout).toContain("- Responses in parts not compared with how pinned divides them: 1 (`parts.generated.7.1`)")
  })

  it("fails when the library divides a response wrongly, and gives the request", () => {
    const id = "parts.generated.7.5"
    const { status, stdout, written } = report({ "native.json": { ...native, parts: { ...native.parts, problems: { [id]: ["parts: one and two"] } } } })
    expect(status).toBe(1)
    expect(written.status).toBe("different")
    expect(written.differing).toEqual([{ id, native: ["parts: one and two"], pinned: [], upstream: [], change: [], input: partsCases(7)[5] }])
    expect(stdout).toContain(`- \`${id}\`: the library differs: \`parts: one and two\``)
  })

  it("has the same cases for parts for one seed, others for another, and none with the name of another case", () => {
    const names = new Set(cases.map(({ id }) => id))
    expect(partsCases(7)).toEqual(partsCases(7))
    expect(partsCases(7).map(({ document }) => document)).not.toEqual(partsCases(8).map(({ document }) => document))
    expect(partsCases(7).filter(({ id }) => names.has(id))).toEqual([])
  })

  it.each<readonly [string, () => EngineReport, string, string]>([
    ["differs from the specification", () => withOutcome(target, { data: null }, native), target, "data: expected"],
    ["rejects a case for another reason", () => withOutcome("validation.leaf.selection", { reason: "Oops" }, native), "validation.leaf.selection", "reason: Oops"],
    ["refuses a case that it should run", () => ({ ...native, refused: { ...native.refused, [target]: "Not today" } }), target, "refused: Not today"],
    ["differs from GraphQL.js in a generated case", () => withOutcome("generated.7.0", { phase: "schema" }, native), "generated.7.0", "with pinned: phase: schema and"],
    ["refuses a generated case", () => ({ ...native, refused: { ...native.refused, "generated.7.0": "Not today" } }), "generated.7.0", "refused: Not today"]
  ])("fails when the library %s", (_name, change, id, problem) => {
    const { status, stdout, written } = report({ "native.json": change() })
    expect(status).toBe(1)
    expect(written.status).toBe("different")
    expect(written.differing.map((result) => result.id)).toContain(id)
    expect(stdout).toContain(`the library differs: \`${problem}`)
  })

  // The library refuses no case today, so these say themselves which one it should refuse.
  it.each<readonly [string, string | undefined, ReadonlyArray<string>]>([
    ["accepts a case that is refused for the feature that it needs", "1:1 The schema needs tables", []],
    ["rejects a case that runs and should be refused", undefined, ["expected to be refused as \"The schema needs tables\", got an outcome"]],
    ["rejects a case that is refused for another feature", "The schema needs chairs", ["expected to be refused as \"The schema needs tables\", got The schema needs chairs"]]
  ])("%s", (_name, refusal, problems) => {
    const refused = refusal === undefined ? {} : { [target]: refusal }
    const compared = compareCorpus(corpus, { native: { ...native, refused }, pinned, upstream: pinned }, {
      exceptions: loadExceptions(),
      reasons: { native: loadReasons("native"), reference: loadReasons() },
      outside: [{ case: target, needs: "The schema needs tables" }]
    })
    expect(compared.filter((result) => result.native.length > 0).map((result) => [result.id, result.native])).toEqual(problems.length === 0 ? [] : [[target, problems]])
  })

  it("names the cases that the library refuses", () => {
    const { stdout } = report({ "native.json": { ...native, refused: { [target]: "The schema needs tables" } } })
    expect(stdout).toContain(`without a feature that these cases need: ${target}`)
  })

  it("fails when upstream changes a generated case, and blames no other engine", () => {
    expect(linesAfter(executed(), "upstream.json")).toEqual([`- \`${executed()}\`: upstream changed \`phase: execute and validate\``])
  })

  it.each<readonly [string, (complete: Complete) => Complete | undefined, string]>([
    ["nothing", () => undefined, "nothing says which errors"],
    ["something impossible", (complete) => ({ ...complete, errors: [] }), "its errors are at []"]
  ])("blames the pinned release alone when it says %s about what is possible", (_name, change, problem) => {
    const [id = "none", outcome] = Object.entries(pinned.outcomes).find(([, { complete }]) => complete !== undefined && complete.errors.length > 0) ?? []
    const { complete, ...rest } = outcome ?? { calls: [], errors: [], phase: "schema" }
    const changed = complete && change(complete)
    const { stdout, written } = report({ "pinned.json": { ...pinned, outcomes: { ...pinned.outcomes, [id]: { ...rest, ...(changed && { complete: changed }) } } } })
    expect(written.status).toBe("different")
    const lines = stdout.split("\n").filter((line) => /^- `(parts\.)?generated\.7\./.test(line))
    expect(lines).toEqual([expect.stringContaining(`- \`${id}\`: pinned differs from the specification: \`complete: ${problem}`)])
    expect(lines[0]).not.toMatch(/library|upstream/)
  })

  it("names only the difference in phase when the pinned release does not run a generated case", () => {
    expect(linesAfter(executed(), "pinned.json")).toEqual([
      `- \`${executed()}\`: the library differs: \`with pinned: phase: execute and validate\`; upstream changed \`phase: validate and execute\``
    ])
  })

  it.each<readonly [name: string, file: string, problem: string]>([
    ["the library", "native.json", "the library differs: `calls: ["],
    ["the pinned release", "pinned.json", "pinned differs from the specification: `calls: ["],
    ["upstream", "upstream.json", "upstream differs from the specification: `calls: ["]
  ])("fails when %s leaves out a resolver that no error could cancel, and blames no other engine", (_name, file, problem) => {
    // An error that leaves `data` cannot stop a field of the root, which ran last in both engines.
    const id = generated.map((input) => input.id).find((key) => [native, pinned].every(({ outcomes }) => {
      const { calls = [], data = null, errors = [] } = outcomes[key] ?? {}
      return data !== null && calls.at(-1)?.startsWith("Query.") === true && errors.some(({ path = [] }) => path.length === 3)
    })) ?? "none"
    const from = file === "native.json" ? native : pinned
    const { calls = [], origins = [] } = from.outcomes[id] ?? {}
    const { stdout, written } = report({ [file]: withOutcome(id, { calls: calls.slice(0, -1), origins: origins.slice(0, -1) }, from) })
    expect(written.status).toBe("different")
    expect(stdout.split("\n").filter((line) => /^- `(parts\.)?generated\.7\./.test(line))).toEqual([expect.stringContaining(`\`${id}\`: ${problem}`)])
    expect(stdout.split("differs").length + stdout.split("upstream changed").length).toBe(3)
  })

  it("lists at most 50 differences in the summary, and all of them in the report", () => {
    const { stdout, written } = report({ "upstream.json": { ...pinned, outcomes: Object.fromEntries(Object.entries(pinned.outcomes).map(([id, outcome]) => [id, { ...outcome, phase: "schema" }])) } })
    expect(written.differing.length).toBeGreaterThan(generated.length)
    expect(stdout.split("\n").filter((line) => line.includes("upstream changed"))).toHaveLength(50)
    expect(stdout).toContain(`${written.differing.length - 50} more differences are in the report`)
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
    ["a missing result of the library", () => ({ "native.json": undefined }), "native.json: ENOENT"],
    ["the result of another engine", () => ({ "native.json": pinned }), "native.json: engine is not effect-graphql"],
    ["a case that did not run with the library", () => ({ "native.json": { ...native, outcomes: {} } }), "did not run with the native engine"],
    ["a case that the library neither ran nor refused", () => ({ "native.json": { ...native, outcomes: Object.fromEntries(Object.entries(native.outcomes).filter(([id]) => id !== target)) } }), "did not run with the native engine"],
    ["a result of the library without responses in parts", () => ({ "native.json": { ...native, parts: undefined } }), "native.json: parts is not an object"],
    ["a result in which no response in parts was compared", () => ({ "native.json": { ...native, parts: { ...native.parts, compared: 0 } } }), "native.json: no response in parts was compared"],
    ["a number of responses in parts that is less than nothing", () => ({ "native.json": { ...native, parts: { ...native.parts, compared: -1 } } }), "native.json: no response in parts was compared"],
    ["a malformed problem of a response in parts", () => ({ "native.json": { ...native, parts: { ...native.parts, problems: { [target]: [1] } } } }), `native.json: ${target} problem is not text`],
    ["a missing baseline", () => ({ "pinned.json": undefined }), "pinned.json: ENOENT"],
    ["a missing standards result", () => ({ "standards.json": undefined }), "standards.json: ENOENT"],
    ["an empty standards result", () => ({ "standards.json": [] }), "standards.json: it does not list each specification once"],
    ["a standards result with a list as edition", () => ({ "standards.json": standards.map((item) => ({ ...item, newest: [item.newest] })) }), "it has no edition and draft for GraphQL"],
    ["a standards result without a draft", () => ({ "standards.json": standards.map((item) => ({ ...item, draft: "" })) }), "it has no edition and draft for GraphQL"],
    ["a malformed error path", () => ({ "upstream.json": withErrors([{ path: null }]) }), "path is not a list"],
    ["a malformed error location", () => ({ "upstream.json": withErrors([{ locations: [{ line: 0, column: 1 }] }]) }), "has an invalid location"],
    ["a malformed origin of a call", () => ({ "upstream.json": withOutcome(target, { origins: [[-1]] }) }), "origin has an invalid index"],
    ["a malformed list of what is possible", () => ({ "pinned.json": withOutcome(target, { complete: { data: null, needsError: [], calls: [{ call: "Query.a", path: [-1] }], errors: [] } }) }), "complete call has an invalid path"],
    ["a possible error that makes no field null", () => ({ "pinned.json": withOutcome(target, { complete: { data: null, needsError: [], calls: [], errors: [{ path: ["a"] } as never] } }) }), "complete error path is not a list"],
    ["a list of what is possible without data", () => ({ "pinned.json": withOutcome(target, { complete: { calls: [], errors: [] } as never }) }), "complete has no data"],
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

  it.each(["", "7;id", "-1", "1".repeat(16)])("fails when the seed is %j", (seed) => {
    const { status, stdout, written } = report({}, { SEED: seed })
    expect(status).toBe(1)
    expect(written).toMatchObject({ status: "failed", seed: null, replay: null })
    expect(stdout).toContain("SEED is not a number")
  })

  it("reads the ID of a workflow run as a seed", () => {
    expect(parseSeed("20599999999")).toBe(20_599_999_999)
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
      .toEqual(["coercion.float.underflow", "introspection.directive.locations", "schema.directive.selfReference", "schema.directive.closedCycle", "validation.oneOf.variableWithDefault", "validation.fragment.implementedInterface", "validation.directive.nullOnField", "validation.directive.nullInInputObject", "validation.directive.nullOnMergedFields", "validation.directive.nullOnMutation"])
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
    expect(stderr).toContain("--engine is required")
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
    expect(written.differing.map(({ id }) => id)).toEqual(["coercion.float.underflow", "introspection.directive.locations", "schema.directive.selfReference", "schema.directive.closedCycle", "validation.oneOf.variableWithDefault", "validation.fragment.implementedInterface", "validation.directive.nullOnField", "validation.directive.nullInInputObject", "validation.directive.nullOnMergedFields", "validation.directive.nullOnMutation"])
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

describe("harness only: engine processes", () => {
  it("gives an engine its cases as a file, which cannot block, and removes it", () => {
    const directory = temporaryDirectory()
    writeFiles(directory, {
      "engine.mjs": `
        import { fstatSync, readFileSync, writeFileSync } from "node:fs"
        writeFileSync(process.argv[2], process.env.TMPDIR)
        console.log(JSON.stringify({ isFile: fstatSync(0).isFile(), cases: JSON.parse(readFileSync(0, "utf8")).length }))`
    })
    const temporary = join(directory, "tmp")
    mkdirSync(temporary)
    vi.stubEnv("TMPDIR", temporary)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const used = join(directory, "used")
    expect(runEngine(join(directory, "engine.mjs"), cases, [used])).toEqual({ isFile: true, cases: cases.length })
    expect(readFileSync(used, "utf8")).toBe(temporary)
    expect(readdirSync(temporary)).toEqual([])
  })

  it("stops an engine at the limit, also when it handles the signal to stop", () => {
    const directory = temporaryDirectory()
    // With a signal that it can handle, this engine writes a file and stops by itself.
    writeFiles(directory, {
      "engine.mjs": `
        import { writeFileSync } from "node:fs"
        process.on("SIGTERM", () => { writeFileSync(process.argv[2], ""); process.exit() })
        setInterval(() => {}, 1_000)`
    })
    const handled = join(directory, "handled")
    expect(() => runEngine(join(directory, "engine.mjs"), [], [handled], 2_000)).toThrow("ETIMEDOUT")
    expect(existsSync(handled)).toBe(false)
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
    readonly env: unknown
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
    expect(downloads.map((step) => step.with)).toEqual(["native", "pinned", "upstream", "standards"].map((name) => ({
      name: `result-${name}`,
      path: `\${{ runner.temp }}/results/${name}`
    })))
    const command = steps.findIndex((step) => step.run?.startsWith("node scripts/nightly/report.ts"))
    expect(steps.slice(steps.findIndex((step) => step === downloads[0])).map((step) => step.if)).toEqual(Array(6).fill("always()"))
    expect(steps[command]?.env).toMatchObject({
      BASELINE_RESULT: "${{ needs.baseline.result }}",
      UPSTREAM_RESULT: "${{ needs.upstream.result }}",
      STANDARDS_RESULT: "${{ needs.standards.result }}"
    })
  })

  it("gives every job the same seed", () => {
    expect(workflow.env).toEqual({ SEED: "${{ inputs.seed || github.run_id }}" })
    expect(text.match(/SEED/g)).toHaveLength(1)
  })

  it("gives upstream code neither secrets nor write access", () => {
    expect(workflow.permissions).toEqual({ contents: "read" })
    for (const job of Object.values(workflow.jobs)) expect(job.permissions).toBeUndefined()
    expect(text).not.toMatch(/secrets\.|github\.token|actions\/cache/)
  })
})
