import { spawnSync } from "node:child_process"
import { join } from "node:path"
import type { ConformanceCase, EngineReport } from "./outcome.ts"

const runEngine = (script: string, cases: ReadonlyArray<ConformanceCase>, args: ReadonlyArray<string> = []): EngineReport => {
  const { status, stdout, stderr, error } = spawnSync(
    process.execPath,
    [join(import.meta.dirname, script), ...args],
    { input: JSON.stringify(cases), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  )
  if (error !== undefined) throw error
  if (status !== 0) throw new Error(`${script} exited with ${status}\n${stderr}`)
  return JSON.parse(stdout) as EngineReport
}

/** Runs GraphQL.js in its own process: the pinned package, or the package built in `directory`. */
export const runReference = (cases: ReadonlyArray<ConformanceCase>, directory?: string): EngineReport =>
  runEngine("reference/run.ts", cases, directory === undefined ? [] : [directory])

/** Runs this library in its own process. The script lives in the package, because only the package can load Effect. */
export const runNative = (cases: ReadonlyArray<ConformanceCase>): EngineReport =>
  runEngine("../../packages/graphql/test/conformance/run.ts", cases)
