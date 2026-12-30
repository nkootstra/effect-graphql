/**
 * Runs cases with this library in a process of its own, through its public API
 * only, and prints an EngineReport.
 *
 * Usage: run.ts < cases.json
 */
import { Effect, Logger, Result } from "effect"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { type ConformanceCase, type EngineReport, type Outcome, readResponse } from "../../../../test/conformance/outcome.ts"
import * as Gql from "../../src/index.ts"
import { declareSchema, OutsideSubset } from "./sdl.ts"

const messages = (errors: ReadonlyArray<{ readonly message: string }>): string => errors.map(({ message }) => message).join("\n")

/** The outcome, or why the library cannot run the case: what it says about a feature, or what the schema needs. */
const runCase = Effect.fn(function*({ document = "", id, operationName, root = {}, schema, variables }: ConformanceCase) {
  const calls: Array<string> = []
  const declared = yield* Effect.result(Effect.try({
    try: () => declareSchema(schema, root, (call) => calls.push(call)),
    catch: (error) => {
      // Anything else is a mistake in the case, and has to stop the run.
      if (!(error instanceof OutsideSubset)) throw error
      return error
    }
  }))
  if (Result.isFailure(declared)) return Result.fail(`The schema needs ${declared.failure.message}`)
  const compiled = yield* Gql.compile(declared.success)
  const prepared = yield* Effect.result(Gql.prepare(compiled, document, operationName))
  // Runs every document, also one that `prepare` refuses, to see that no resolver runs.
  const result = yield* Gql.execute(compiled, { document, operationName, variables })
  const response = readResponse(id, result)
  if (Result.isFailure(prepared)) {
    const { errors: refused, message, phase, unsupported } = prepared.failure
    if (calls.length > 0 || "data" in result || JSON.stringify(refused) !== JSON.stringify(result.errors)) {
      return yield* Effect.die(new Error(`${id} was refused by prepare, but execute returned ${JSON.stringify({ result, calls })}`))
    }
    if (unsupported) return Result.fail(message)
    return Result.succeed<Outcome>({ phase: phase === "select" ? "request" : phase, reason: message, errors: response.errors, calls })
  }
  // A request that starts with the prepared operation has to do the same.
  const ran = calls.splice(0)
  const again = yield* Gql.execute(compiled, { operation: prepared.success, variables })
  if (JSON.stringify([again, calls]) !== JSON.stringify([result, ran])) {
    return yield* Effect.die(new Error(`${id} gave ${JSON.stringify([result, ran])}, but its prepared operation ${JSON.stringify([again, calls])}`))
  }
  return Result.succeed<Outcome>(
    "data" in response
      ? { ...response, phase: "execute", calls }
      : { ...response, phase: "request", reason: messages(result.errors ?? []), calls }
  )
})

const cases = JSON.parse(readFileSync(0, "utf8")) as ReadonlyArray<ConformanceCase>
const outcomes: Record<string, Outcome> = {}
const refused: Record<string, string> = {}
for (const input of cases) {
  try {
    // The library logs the cause of a masked error, and standard output is for the report.
    const result = await Effect.runPromise(runCase(input).pipe(Effect.provide(Logger.layer([]))))
    if (Result.isSuccess(result)) outcomes[input.id] = result.success
    else refused[input.id] = result.failure
  } catch (error) {
    throw new Error(`${input.id} stopped the engine`, { cause: error })
  }
}
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { readonly version: string }
const report: EngineReport = {
  engine: "effect-graphql",
  version,
  entry: fileURLToPath(import.meta.resolve("../../src/index.ts")),
  outcomes,
  refused
}
console.log(JSON.stringify(report))
