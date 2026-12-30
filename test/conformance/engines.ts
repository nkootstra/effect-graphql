import { spawnSync } from "node:child_process"
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { EngineInput, EngineReport, Json } from "./outcome.ts"

/** The longest that one engine may take, in milliseconds. */
export const engineLimit = 45_000

/** Runs a script with input, and stops it at the limit. A test cannot stop a process that it waits for, so this has to. */
const runScript = (script: string, input: unknown, args: ReadonlyArray<string> = [], timeout = engineLimit): unknown => {
  // The cases come from a file: on macOS, Node.js sometimes waits forever while it writes a large input to a process.
  const directory = mkdtempSync(join(tmpdir(), "effect-graphql-engine-"))
  const file = join(directory, "input.json")
  try {
    writeFileSync(file, JSON.stringify(input))
    const opened = openSync(file, "r")
    try {
      const { status, stdout, stderr, error } = spawnSync(
        process.execPath,
        [resolve(import.meta.dirname, script), ...args],
        // An engine can ignore the default signal.
        { stdio: [opened, "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout, killSignal: "SIGKILL" }
      )
      if (error !== undefined) throw error
      if (status !== 0) throw new Error(`${script} exited with ${status}\n${stderr}`)
      return JSON.parse(stdout)
    } finally {
      closeSync(opened)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export const runEngine = (script: string, cases: ReadonlyArray<EngineInput>, args?: ReadonlyArray<string>, timeout?: number): EngineReport =>
  runScript(script, cases, args, timeout) as EngineReport

/** Runs GraphQL.js in its own process: the pinned package, or the package built in `directory`. */
export const runReference = (cases: ReadonlyArray<EngineInput>, directory?: string): EngineReport =>
  runEngine("reference/run.ts", cases, directory === undefined ? [] : [directory])

/** Runs this library in its own process. The script lives in the package, because only the package can load Effect. */
export const runNative = (cases: ReadonlyArray<EngineInput>): EngineReport =>
  runEngine("../../packages/graphql/test/conformance/run.ts", cases)

/** What a client can build a schema from: the result of the introspection query, or the text of the schema. */
export type SchemaSource = { readonly introspected: Json } | { readonly text: string }

export interface Rebuilt {
  /** The query that asks for everything that GraphQL.js can read. */
  readonly query: string
  /** The text of each schema, with sorted names. */
  readonly schemas: ReadonlyArray<string>
}

/** Builds each schema with GraphQL.js in its own process, which knows nothing about it but the source. */
export const rebuildSchemas = (sources: ReadonlyArray<SchemaSource>): Rebuilt => runScript("reference/rebuild.ts", sources) as Rebuilt

/** What the library prints for each schema, from a process of its own. */
export const printNative = (schemas: ReadonlyArray<string>): ReadonlyArray<string> =>
  runScript("../../packages/graphql/test/conformance/print.ts", schemas) as ReadonlyArray<string>
