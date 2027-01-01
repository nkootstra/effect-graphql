/**
 * Checks that the library stays a native Effect library: what it imports, who
 * starts a runtime, what its public types expose and how it behaves when it is
 * interrupted. Run it with `pnpm run check:native-effect`.
 *
 * Usage: check-native-effect.ts [--report <file>]
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { globSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { exportedFiles, inspectManifest, readManifest } from "./native-effect/manifest.ts"
import { inspectModules } from "./native-effect/modules.ts"
import { inspectProgram } from "./native-effect/program.ts"
import { formatViolation, type Violation } from "./native-effect/violation.ts"

export interface StepResult {
  readonly name: string
  readonly status: "passed" | "failed"
  readonly detail: string
}

export interface NativeEffectReport {
  readonly checker: string
  readonly node: string
  readonly status: "passed" | "failed"
  readonly steps: ReadonlyArray<StepResult>
  /** The programs the steps started, relative to the repository. */
  readonly commands: ReadonlyArray<string>
}

interface TestReport {
  readonly numTotalTests: number
  readonly numPassedTests: number
}

const root = process.cwd()
const library = join(root, "packages/graphql")
const source = join(library, "src")
const output = join(library, "dist")

const commands: Array<string> = []

const run = (command: string, args: ReadonlyArray<string>): string => {
  commands.push([command, ...args].join(" ").replaceAll(`${root}/`, ""))
  // When every test fails, their output is larger than the 1 MB that Node takes by default.
  const { status, stdout, stderr, error } = spawnSync(command, args, { cwd: root, encoding: "utf8", maxBuffer: 100_000_000 })
  if (error !== undefined) throw error
  if (status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${status}\n${stdout}${stderr}`)
  return stdout
}

const rejectViolations = (violations: ReadonlyArray<Violation>): void => {
  if (violations.length > 0) throw new Error(violations.map(formatViolation).join("\n"))
}

/**
 * Every name a consumer can import, types included. Changing this list changes
 * the public API.
 */
const publicApi: ReadonlyMap<string, ReadonlyArray<string>> = new Map([[join(output, "index.d.ts"), [
  "Annotations", "AppliedDirective", "ArgumentType", "Arguments", "Boolean", "CompileOptions", "CompiledSchema", "CompletedPart", "DecodedArguments", "DecodedOneOf", "DefaultedType",
  "DeprecableAnnotations", "DirectiveArguments", "DirectiveOptions", "DirectiveType", "EnumOptions", "EnumType", "ErrorPolicy", "ExecutableLocation",
  "ExecutionResult", "Field", "FieldShape", "Float", "ID", "IncrementalOptions", "InitialResult", "InputObjectType", "InputOutputType", "InputType",
  "Instance", "Int", "InterfaceType", "InvalidCoordinateError", "InvalidRequestError", "InvalidSchemaError", "Literal", "LoaderOptions", "Location", "MemberInstances", "MemberShape", "Named", "NullableArgumentType", "NullableInputOutputType",
  "NullableInputType", "NullableType", "ObjectType", "OutputType", "PartData", "PartItems", "PendingPart", "PreparedOperation", "PublicError", "RecordServices", "RecordSharedServices", "Request", "ResponseError", "ResponseMap",
  "ResponseValue", "ScalarOptions", "ScalarType", "SchemaDefinition", "SchemaElement", "SchemaLocation", "Signature", "String", "SubscribeOptions", "SubscriptionError", "SubscriptionField", "TypeServices", "UnionType", "UpdateResult", "Variables", "annotate", "apply", "as",
  "compile", "defer", "directive", "enum", "execute", "executeIncrementally", "field", "input", "interface", "list", "loader", "mask", "nonNull", "object", "oneOf", "prepare", "property", "resolveCoordinate", "scalar", "schema",
  "signature", "stream", "subscribe", "subscription", "toSDL", "union", "withDefault"
]], [join(output, "http.d.ts"), ["RouteOptions", "route"]]])

const tsc = join(root, "node_modules/.bin/tsc")

const checkSource = (): string => {
  // A glob skips dotfiles, which the compiler would still build. It also follows links to other files.
  const entries = readdirSync(source, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => ({ path: join(entry.parentPath, entry.name), isPlain: entry.isFile() && /(?<!\.d)\.ts$/.test(entry.name) }))
  const unchecked = entries.filter(({ isPlain }) => !isPlain)
  if (unchecked.length > 0) {
    throw new Error(`Library source must be plain .ts files, found: ${unchecked.map(({ path }) => path).join(", ")}`)
  }
  const files = entries.map(({ path }) => path)
  rejectViolations(inspectProgram({ files, entryPoints: ["index.ts", "http.ts"].map((file) => join(source, file)), root: source }))
  return `${files.length} source files`
}

const checkBuild = (): string => {
  rmSync(output, { recursive: true, force: true })
  run(tsc, ["-p", join(library, "tsconfig.build.json")])
  const files = readdirSync(output, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".d.ts"))
    .map((file) => join(output, file))
  rejectViolations([
    ...inspectManifest(library, join(root, "pnpm-lock.yaml")),
    ...inspectModules(exportedFiles(library, "default"), readManifest(library).name ?? ""),
    ...inspectProgram({ files, entryPoints: exportedFiles(library, "types"), publicApi, root: output })
  ])
  return `${files.length} declaration files`
}

const checkTypes = (): string => {
  run(tsc, ["-p", join(library, "tsconfig.test.json")])
  return "type contracts compile"
}

/** A skipped contract test proves nothing, so every collected test has to pass. */
const checkBehavior = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "native-effect-"))
  try {
    const report = join(directory, "contracts.json")
    run(join(root, "node_modules/.bin/vitest"), [
      "run", "--project", "contracts", "--reporter=default", "--reporter=json", `--outputFile.json=${report}`
    ])
    const { numPassedTests, numTotalTests } = JSON.parse(readFileSync(report, "utf8")) as TestReport
    if (numTotalTests === 0 || numPassedTests !== numTotalTests) {
      throw new Error(`${numPassedTests} of ${numTotalTests} contract tests passed; none may be skipped`)
    }
    return `${numPassedTests} contract tests`
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** Identifies the checker by content, so evidence cannot outlive a change to the checks. */
const checkerVersion = (): string => {
  const hash = createHash("sha256")
  for (const file of [import.meta.filename, ...globSync(join(import.meta.dirname, "native-effect/*.ts")).toSorted()]) {
    hash.update(readFileSync(file))
  }
  return hash.digest("hex").slice(0, 16)
}

const steps: ReadonlyArray<readonly [string, () => string]> = [
  ["source", checkSource],
  ["build", checkBuild],
  ["types", checkTypes],
  ["behavior", checkBehavior]
]

const { values } = parseArgs({ options: { report: { type: "string" } } })
const results = steps.map(([name, check]): StepResult => {
  try {
    return { name, status: "passed", detail: check() }
  } catch (error) {
    return { name, status: "failed", detail: error instanceof Error ? error.message : String(error) }
  }
})
const report: NativeEffectReport = {
  checker: checkerVersion(),
  node: process.version,
  status: results.every(({ status }) => status === "passed") ? "passed" : "failed",
  steps: results,
  commands
}
for (const { name, status, detail } of results) console.log(`${status === "passed" ? "PASS" : "FAIL"} ${name}: ${detail}`)
if (values.report !== undefined) writeFileSync(values.report, `${JSON.stringify(report, null, 2)}\n`)
if (report.status === "failed") process.exitCode = 1
