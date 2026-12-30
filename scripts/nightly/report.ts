/**
 * Compares the pinned and the upstream report. Missing or malformed input is a
 * failure of its own and never counts as agreement.
 *
 * Usage: report.ts --results <directory> --out <file>
 * The directory holds pinned/pinned.json, upstream/upstream.json and
 * standards/standards.json, so that no job can replace the result of another. UPSTREAM_SHA
 * and NATIVE_SHA name the commits that produced them, and BASELINE_RESULT,
 * UPSTREAM_RESULT and STANDARDS_RESULT are the results of the jobs that wrote them.
 */
import { createHash } from "node:crypto"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { env } from "node:process"
import { parseArgs } from "node:util"
import { loadCorpus } from "../../test/conformance/corpus.ts"
import { loadExceptions, loadReasons, type ReferenceException } from "../../test/conformance/exceptions.ts"
import type { ConformanceCase } from "../../test/conformance/outcome.ts"
import { type CaseResult, compareReferences, parseEngineReport } from "./compare.ts"
import { parseStandards } from "./editions.ts"

const { values } = parseArgs({ options: { results: { type: "string" }, out: { type: "string" } } })
const { results: directory, out } = values
if (directory === undefined || out === undefined) throw new Error("--results and --out are required")

const failures: Array<string> = []
const read = <A>(name: string, parse: (text: string) => A): A | undefined => {
  try {
    return parse(readFileSync(join(directory, name, `${name}.json`), "utf8"))
  } catch (error) {
    failures.push(`${name}.json: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}
const sha = (name: string): string => {
  const value = env[name] ?? ""
  if (/^[0-9a-f]{40}$/.test(value)) return value
  failures.push(`${name} is not a full commit SHA`)
  return "unknown"
}

let cases: ReadonlyArray<ConformanceCase> = []
let exceptions: ReadonlyArray<ReferenceException> = []
let reasons: Readonly<Record<string, string>> = {}
try {
  cases = loadCorpus()
  exceptions = loadExceptions()
  reasons = loadReasons()
} catch (error) {
  failures.push(`corpus: ${error instanceof Error ? error.message : String(error)}`)
}
const pinned = read("pinned", parseEngineReport)
const upstream = read("upstream", parseEngineReport)
const standards = read("standards", parseStandards)
/** The last phase that the upstream job started: resolve, checkout, install, build, adapter or upload. */
const upstreamPhase = env["UPSTREAM_PHASE"] ?? "unknown"
for (const job of ["baseline", "upstream", "standards"]) {
  const result = env[`${job.toUpperCase()}_RESULT`] ?? "unknown"
  if (result !== "success") failures.push(`the ${job} job ended as ${result}${job === "upstream" ? ` in phase: ${upstreamPhase}` : ""}`)
}
const commits = { native: sha("NATIVE_SHA"), upstream: sha("UPSTREAM_SHA") }

let lockfile: string | null = null
try {
  lockfile = createHash("sha256").update(readFileSync("pnpm-lock.yaml")).digest("hex")
} catch (error) {
  failures.push(`lockfile: ${error instanceof Error ? error.message : String(error)}`)
}

let comparison: ReadonlyArray<CaseResult> = []
if (pinned !== undefined && upstream !== undefined) {
  try {
    comparison = compareReferences(cases, pinned, upstream, exceptions, reasons)
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error))
  }
}
const differing = comparison.filter((result) => result.change.length + result.pinned.length + result.upstream.length > 0)
const status = failures.length > 0 ? "failed" : differing.length > 0 ? "different" : "agreed"

const report = {
  status,
  commits,
  versions: { pinned: pinned?.version, upstream: upstream?.version },
  upstreamPhase,
  engines: { native: "not run: not implemented", pinned: pinned !== undefined, upstream: upstream !== undefined },
  lockfile,
  standards,
  // The corpus is fixed. Generated inputs, and with them a seed, come with the native engine.
  seed: null,
  cases: comparison.length,
  differing: differing.map((result) => ({ ...result, input: cases.find(({ id }) => id === result.id) })),
  failures,
  // Without both commits there is nothing exact to repeat.
  replay: Object.values(commits).includes("unknown")
    ? null
    : `git checkout ${commits.native} && pnpm install --frozen-lockfile && UPSTREAM_SHA=${commits.upstream} pnpm run nightly`
}
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)

/** Text from upstream output must not add Markdown of its own to the summary. */
const code = (text: string): string => `\`${text.replace(/[`\r\n]/g, " ").slice(0, 300)}\``
const summary = [
  `### Upstream compatibility: ${status}`,
  "",
  `- GraphQL.js upstream ${code(commits.upstream)}, version ${code(upstream?.version ?? "unknown")}`,
  `- GraphQL.js pinned ${code(pinned?.version ?? "unknown")}`,
  `- This repository ${code(commits.native)}. The native engine did not run, because it cannot read a query yet.`,
  `- ${comparison.length} of ${cases.length} cases compared`,
  ...(standards ?? []).map(({ name, newest, adopted, draft }) =>
    `- ${name}: follows ${code(adopted)}, newest is ${code(newest)}, draft at ${code(draft)}`
  ),
  `- Replay: ${report.replay === null ? "not possible, because a commit is unknown" : code(report.replay)}`,
  "",
  ...failures.map((failure) => `- Failure: ${code(failure)}`),
  ...differing.map((result) =>
    `- ${code(result.id)}: ${[
      ...result.change.map((text) => `upstream changed ${code(text)}`),
      ...result.pinned.map((text) => `pinned differs from the specification: ${code(text)}`),
      ...result.upstream.map((text) => `upstream differs from the specification: ${code(text)}`)
    ].join("; ")}`
  ),
  ""
].join("\n")
console.log(summary)
const summaryFile = env["GITHUB_STEP_SUMMARY"] ?? ""
if (summaryFile !== "") appendFileSync(summaryFile, `${summary}\n`)
if (status !== "agreed") process.exitCode = 1
