import { spawnSync } from "node:child_process"
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { EngineInput, EngineReport } from "./outcome.ts"

/** The longest that one engine may take, in milliseconds. */
export const engineLimit = 45_000

/** Runs an engine, and stops it at the limit. A test cannot stop a process that it waits for, so this has to. */
export const runEngine = (script: string, cases: ReadonlyArray<EngineInput>, args: ReadonlyArray<string> = [], timeout = engineLimit): EngineReport => {
  // The cases come from a file: on macOS, Node.js sometimes waits forever while it writes a large input to a process.
  const directory = mkdtempSync(join(tmpdir(), "effect-graphql-engine-"))
  const input = join(directory, "cases.json")
  try {
    writeFileSync(input, JSON.stringify(cases))
    const file = openSync(input, "r")
    try {
      const { status, stdout, stderr, error } = spawnSync(
        process.execPath,
        [resolve(import.meta.dirname, script), ...args],
        // An engine can ignore the default signal.
        { stdio: [file, "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout, killSignal: "SIGKILL" }
      )
      if (error !== undefined) throw error
      if (status !== 0) throw new Error(`${script} exited with ${status}\n${stderr}`)
      return JSON.parse(stdout) as EngineReport
    } finally {
      closeSync(file)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** Runs GraphQL.js in its own process: the pinned package, or the package built in `directory`. */
export const runReference = (cases: ReadonlyArray<EngineInput>, directory?: string): EngineReport =>
  runEngine("reference/run.ts", cases, directory === undefined ? [] : [directory])

/** Runs this library in its own process. The script lives in the package, because only the package can load Effect. */
export const runNative = (cases: ReadonlyArray<EngineInput>): EngineReport =>
  runEngine("../../packages/graphql/test/conformance/run.ts", cases)
