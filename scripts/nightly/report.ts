/**
 * Compares the reports of the library, the pinned and the upstream GraphQL.js. Missing or malformed input is a
 * failure of its own and never counts as agreement.
 *
 * Usage: report.ts --results <directory> --out <file>
 * The directory holds native/native.json, pinned/pinned.json, upstream/upstream.json and
 * standards/standards.json, so that no job can replace the result of another. UPSTREAM_SHA
 * and NATIVE_SHA name the commits that produced them, SEED decided their generated cases,
 * and BASELINE_RESULT, UPSTREAM_RESULT and STANDARDS_RESULT are the results of the jobs
 * that wrote them.
 */
import { createHash } from "node:crypto"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { env } from "node:process"
import { parseArgs } from "node:util"
import { loadExceptions, loadReasons } from "../../test/conformance/exceptions.ts"
import type { Coverage } from "../conformance/coverage.ts"
import { nightlyCases, parseSeed, partsCases } from "./cases.ts"
import { type CaseResult, compareCorpus, compareGenerated, type Expectations, parseEngineReport, parseParts } from "./compare.ts"
import { parseStandards } from "./editions.ts"

const { values } = parseArgs({ options: { results: { type: "string" }, out: { type: "string" } } })
const { results: directory, out } = values
if (directory === undefined || out === undefined) throw new Error("--results and --out are required")

const failures: Array<string> = []
const sha = (name: string): string => {
  const value = env[name] ?? ""
  if (/^[0-9a-f]{40}$/.test(value)) return value
  failures.push(`${name} is not a full commit SHA`)
  return "unknown"
}

const attempt = <A>(what: string, evaluate: () => A): A | undefined => {
  try {
    return evaluate()
  } catch (error) {
    failures.push(`${what}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}
const read = <A>(name: string, parse: (text: string) => A): A | undefined =>
  attempt(`${name}.json`, () => parse(readFileSync(join(directory, name, `${name}.json`), "utf8")))
const seed = attempt("seed", () => parseSeed(env["SEED"]))
const { corpus, generated } = attempt("corpus", () => nightlyCases(seed ?? 0)) ?? { corpus: [], generated: [] }
const inParts = attempt("cases for parts", () => partsCases(seed ?? 0)) ?? []
const expectations = attempt("expectations", (): Expectations => ({
  exceptions: loadExceptions(),
  reasons: { native: loadReasons("native"), reference: loadReasons() },
  outside: (JSON.parse(readFileSync("test/conformance/coverage.json", "utf8")) as Coverage).outside
}))
const native = read("native", parseEngineReport("effect-graphql"))
const parts = native === undefined ? undefined : read("native", parseParts)
const pinned = read("pinned", parseEngineReport("graphql-js"))
const upstream = read("upstream", parseEngineReport("graphql-js"))
const standards = read("standards", parseStandards)
/** The last phase that the upstream job started: resolve, checkout, install, build, adapter or upload. */
const upstreamPhase = env["UPSTREAM_PHASE"] ?? "unknown"
for (const job of ["baseline", "upstream", "standards"]) {
  const result = env[`${job.toUpperCase()}_RESULT`] ?? "unknown"
  if (result !== "success") failures.push(`the ${job} job ended as ${result}${job === "upstream" ? ` in phase: ${upstreamPhase}` : ""}`)
}
const commits = { native: sha("NATIVE_SHA"), upstream: sha("UPSTREAM_SHA") }

const lockfile = attempt("lockfile", () => createHash("sha256").update(readFileSync("pnpm-lock.yaml")).digest("hex")) ?? null

const cases = [...corpus, ...generated]
const inputs = new Map([...cases, ...inParts].map((input) => [input.id, input]))
const comparison: ReadonlyArray<CaseResult> =
  native === undefined || pinned === undefined || upstream === undefined || expectations === undefined || seed === undefined
    ? []
    : attempt("comparison", () => {
      const reports = { native, pinned, upstream }
      return [...compareCorpus(corpus, reports, expectations), ...compareGenerated(generated, reports)]
    }) ?? []
// The job that ran the library has compared these already.
const divided = Object.entries(parts?.problems ?? {}).map(([id, problems]): CaseResult => ({ id, native: problems, pinned: [], upstream: [], change: [] }))
const differing = [...comparison.filter((result) => [result.native, result.pinned, result.upstream, result.change].some((found) => found.length > 0)), ...divided]
const status = failures.length > 0 ? "failed" : differing.length > 0 ? "different" : "agreed"

const report = {
  status,
  commits,
  versions: { native: native?.version, pinned: pinned?.version, upstream: upstream?.version },
  upstreamPhase,
  engines: { native: native !== undefined, pinned: pinned !== undefined, upstream: upstream !== undefined },
  lockfile,
  standards,
  seed: seed ?? null,
  cases: comparison.length,
  generated: comparison.length === 0 ? 0 : generated.length,
  parts: parts === undefined ? null : { cases: inParts.length, compared: parts.compared, mixed: parts.mixed, explained: parts.explained },
  refused: native?.refused ?? {},
  differing: differing.map((result) => ({ ...result, input: inputs.get(result.id) })),
  failures,
  // Without both commits and the seed there is nothing exact to repeat.
  replay: Object.values(commits).includes("unknown") || seed === undefined
    ? null
    : `git checkout ${commits.native} && pnpm install --frozen-lockfile && SEED=${seed} UPSTREAM_SHA=${commits.upstream} pnpm run nightly`
}
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)

/** Text from upstream output must not add Markdown of its own to the summary. */
const code = (text: string): string => `\`${text.replace(/[`\r\n]/g, " ").slice(0, 300)}\``
const summary = [
  `### Upstream compatibility: ${status}`,
  "",
  `- GraphQL.js upstream ${code(commits.upstream)}, version ${code(upstream?.version ?? "unknown")}`,
  `- GraphQL.js pinned ${code(pinned?.version ?? "unknown")}`,
  `- This library ${code(commits.native)}, without a feature that these cases need: ${Object.keys(report.refused).join(", ") || "none"}`,
  `- ${comparison.length} of ${cases.length} cases compared, of which ${report.generated} made with seed ${code(String(seed ?? "unknown"))}`,
  ...parts === undefined ? [] : [
    `- Responses in parts compared with pinned: ${parts.compared}, of which divided differently and right: ${parts.explained.length} (${parts.explained.map(code).join(", ") || "none"})`,
    `- Responses in parts not compared with how pinned divides them: ${parts.mixed.length} (${parts.mixed.map(code).join(", ") || "none"})`
  ],
  ...(standards ?? []).map(({ name, newest, adopted, draft }) =>
    `- ${name}: follows ${code(adopted)}, newest is ${code(newest)}, draft at ${code(draft)}`
  ),
  `- Replay: ${report.replay === null ? "not possible, because a commit or the seed is unknown" : code(report.replay)}`,
  "",
  ...failures.map((failure) => `- Failure: ${code(failure)}`),
  ...differing.slice(0, 50).map((result) =>
    `- ${code(result.id)}: ${[
      ...result.native.map((text) => `the library differs: ${code(text)}`),
      ...result.change.map((text) => `upstream changed ${code(text)}`),
      ...result.pinned.map((text) => `pinned differs from the specification: ${code(text)}`),
      ...result.upstream.map((text) => `upstream differs from the specification: ${code(text)}`)
    ].join("; ")}`
  ),
  ...differing.length > 50 ? [`- ${differing.length - 50} more differences are in the report`] : [],
  ""
].join("\n")
console.log(summary)
const summaryFile = env["GITHUB_STEP_SUMMARY"] ?? ""
if (summaryFile !== "") appendFileSync(summaryFile, `${summary}\n`)
if (status !== "agreed") process.exitCode = 1
