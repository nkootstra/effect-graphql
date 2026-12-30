/**
 * Runs the conformance tests and reconciles them with the list of rules in
 * test/conformance/coverage.json. With BASE_SHA set, it also rejects coverage
 * that the branch lost.
 */
import { spawnSync } from "node:child_process"
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { env } from "node:process"
import { loadCorpus } from "../test/conformance/corpus.ts"
import { httpCases } from "../test/conformance/http/cases.ts"
import {
  capabilityTable,
  compareWithBase,
  type Coverage,
  groups,
  reconcile,
  type Status,
  missingLimits,
  supportPageMatches,
  type TestResult
} from "./conformance/coverage.ts"

interface VitestReport {
  readonly testResults: ReadonlyArray<{
    readonly name: string
    readonly assertionResults: ReadonlyArray<{
      readonly ancestorTitles: ReadonlyArray<string>
      readonly title: string
      readonly status: string
    }>
  }>
}

const root = process.cwd()
const path = "test/conformance/coverage.json"
const projects = ["core-conformance", "reference-parity", "http-conformance"]

const runTests = (): ReadonlyArray<TestResult> => {
  const directory = mkdtempSync(join(tmpdir(), "coverage-"))
  try {
    const file = join(directory, "report.json")
    const { status: exitCode, error } = spawnSync(join(root, "node_modules/.bin/vitest"), [
      "run", ...projects.flatMap((project) => ["--project", project]),
      "--reporter=default", "--reporter=json", `--outputFile.json=${file}`
    ], { cwd: root, stdio: "inherit" })
    if (error !== undefined) throw error
    if (exitCode !== 0) throw new Error(`The conformance tests exited with ${exitCode}`)
    const { testResults } = JSON.parse(readFileSync(file, "utf8")) as VitestReport
    if (testResults.length !== projects.length || testResults.some(({ assertionResults }) => assertionResults.length === 0)) {
      throw new Error(`Each of ${projects.join(", ")} has to run tests`)
    }
    return testResults.flatMap(({ assertionResults }) =>
      assertionResults.map(({ ancestorTitles, title, status }) => ({ group: ancestorTitles.join(" > "), title, status }))
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const coverageOnBase = (sha: string): Coverage | undefined => {
  const listed = spawnSync("git", ["ls-tree", "--name-only", sha, path], { cwd: root, encoding: "utf8" })
  if (listed.status !== 0) throw new Error(`Cannot read the base commit ${sha}\n${listed.stderr}`)
  if (listed.stdout.trim() === "") return undefined
  const base = JSON.parse(spawnSync("git", ["show", `${sha}:${path}`], { cwd: root, encoding: "utf8" }).stdout) as Coverage
  // A list without `outside` is from before the library could run a case.
  return Object.hasOwn(base, "outside") ? base : { ...base, outside: base.rules.flatMap(({ cases }) => cases.map((id) => ({ case: id, needs: "" }))) }
}

const coverage = JSON.parse(readFileSync(join(root, path), "utf8")) as Coverage
const known = { corpus: loadCorpus().map(({ id }) => id), http: httpCases.map(({ id }) => id) }
const problems = [...reconcile(coverage, known, runTests())]

const base = env["BASE_SHA"] ?? ""
if (base !== "" && !/^0+$/.test(base)) {
  const before = coverageOnBase(base)
  if (before === undefined) console.log(`${base} has no coverage list to compare with`)
  else problems.push(...compareWithBase(before, coverage))
}
const page = readFileSync(join(root, "SUPPORT.md"), "utf8")
for (const id of missingLimits(page, coverage)) problems.push(`SUPPORT.md does not repeat the limit of rule ${id}`)
if (!supportPageMatches(page, coverage)) {
  problems.push(`the capability table in SUPPORT.md is out of date, expected:\n${capabilityTable(coverage)}`)
}

const withStatus = (status: Status): string =>
  coverage.capabilities.filter((capability) => capability.status === status).map(({ title }) => title).join("; ") || "none"
const undeclared = coverage.outside.filter(({ needs }) => needs.startsWith("The schema needs"))
const covered = coverage.rules.filter(({ cases }) => cases.length > 0)
const summary = [
  "### Conformance",
  "",
  `Supported: ${withStatus("supported")}. Partly supported: ${withStatus("partial")}.`,
  "",
  `- ${known.corpus.length - coverage.outside.length} core cases passed with the library ("${groups.native}")`,
  `- ${coverage.outside.length - undeclared.length} core cases have a document that the library refuses, because it uses a feature that is not supported yet`,
  `- ${undeclared.length} core cases have a schema that its API cannot declare yet, so they did not reach the library`,
  `- ${known.corpus.length} core cases ran with the pinned GraphQL.js ("${groups.reference}")`,
  `- ${known.http.length} HTTP cases ran with a fixture server ("${groups.http}")`,
  `- ${known.http.length - coverage.outsideExample.length} HTTP cases passed with the example, which is not part of the library ("${groups.example}")`,
  `- ${covered.length} of ${coverage.rules.length} listed sections have a case`,
  "",
  capabilityTable(coverage),
  ""
].join("\n")
console.log(summary)
const summaryFile = env["GITHUB_STEP_SUMMARY"] ?? ""
if (summaryFile !== "") appendFileSync(summaryFile, `${summary}\n`)
for (const problem of problems) console.error(`FAIL ${problem}`)
if (problems.length > 0) process.exitCode = 1
