import { spawnSync } from "node:child_process"
import { join } from "node:path"
import type { ConformanceCase, EngineReport } from "./outcome.ts"

/** Runs GraphQL.js in its own process: the pinned package, or the package built in `directory`. */
export const runReference = (cases: ReadonlyArray<ConformanceCase>, directory?: string): EngineReport => {
  const script = join(import.meta.dirname, "reference/run.ts")
  const { status, stdout, stderr, error } = spawnSync(
    process.execPath,
    [script, ...(directory === undefined ? [] : [directory])],
    { input: JSON.stringify(cases), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  )
  if (error !== undefined) throw error
  if (status !== 0) throw new Error(`The reference engine exited with ${status}\n${stderr}`)
  return JSON.parse(stdout) as EngineReport
}
