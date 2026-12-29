import { expectedFromReference, hasExpectedReason, type ReferenceException } from "../../test/conformance/exceptions.ts"
import {
  type ConformanceCase,
  differences,
  type EngineReport,
  type ErrorPosition,
  type ExpectedOutcome,
  type Outcome,
  type Phase
} from "../../test/conformance/outcome.ts"

export interface CaseResult {
  readonly id: string
  /** How the pinned release differs from the specification, apart from recorded exceptions. */
  readonly pinned: ReadonlyArray<string>
  /** The same for the upstream commit. */
  readonly upstream: ReadonlyArray<string>
  /** How the upstream commit differs from the pinned release. */
  readonly change: ReadonlyArray<string>
}

export const compareReferences = (
  cases: ReadonlyArray<ConformanceCase>,
  pinned: EngineReport,
  upstream: EngineReport,
  exceptions: ReadonlyArray<ReferenceException>,
  reasons: Readonly<Record<string, string>>
): ReadonlyArray<CaseResult> =>
  cases.map((input) => {
    const { id, expected } = input
    const before = pinned.outcomes[id]
    const after = upstream.outcomes[id]
    if (before === undefined || after === undefined) {
      throw new Error(`${id} did not run with the ${before === undefined ? "pinned" : "upstream"} engine`)
    }
    // An exception is for one version, so a newer upstream version has to justify the difference again.
    const [forPinned, forUpstream] = [pinned, upstream].map(({ version }) => expectedFromReference(input, exceptions, version))
    const pinnedDiffers = differences(forPinned ?? expected, before)
    const upstreamDiffers = differences(forUpstream ?? expected, after)
    const bothAsExpected = forPinned === forUpstream && pinnedDiffers.length + upstreamDiffers.length === 0
    return {
      id,
      pinned: [...pinnedDiffers, ...hasExpectedReason(id, before, reasons) ? [] : [`reason: ${before.reason ?? "none"}`]],
      upstream: upstreamDiffers.length === 0 ? [] : differences(expected, after),
      // Two results that are both as expected may still differ where the specification leaves room.
      change: [
        ...bothAsExpected ? [] : differences(asExpected(before, expected), after),
        // The wording may change, but a rejection for another reason may be a mistake and not the rule of the case.
        ...hasExpectedReason(id, after, reasons) ? [] : [`reason: ${before.reason ?? "none"} became ${after.reason ?? "none"}`]
      ]
    }
  })

/** One engine's result as the expectation for the other, under the rules of the case. */
const asExpected = (outcome: Outcome, { callOrder, unorderedLists }: ExpectedOutcome): ExpectedOutcome => ({
  ...outcome,
  ...(callOrder === undefined ? {} : { callOrder }),
  ...(unorderedLists === undefined ? {} : { unorderedLists })
})

const phases: ReadonlyArray<Phase> = ["schema", "parse", "validate", "request", "execute"]

/**
 * Reads a report that upstream code may have written. Only the fields the
 * comparison needs are kept, and each has to have the right shape.
 */
export const parseEngineReport = (text: string): EngineReport => {
  const report = record(JSON.parse(text), "report")
  const version = string(report["version"], "version")
  if (!/^\d+\.\d+\.\d+[\w.+-]*$/.test(version)) throw new Error("version is not a version number")
  if (report["engine"] !== "graphql-js") throw new Error("engine is not graphql-js")
  return {
    engine: "graphql-js",
    version,
    entry: string(report["entry"], "entry"),
    outcomes: Object.fromEntries(
      Object.entries(record(report["outcomes"], "outcomes")).map(([id, value]) => [id, outcome(value, id)])
    )
  }
}

const outcome = (value: unknown, id: string): Outcome => {
  const fields = record(value, id)
  const phase = phases.find((name) => name === fields["phase"])
  if (phase === undefined) throw new Error(`${id} has an unknown phase`)
  return {
    phase,
    ...("reason" in fields ? { reason: string(fields["reason"], `${id} reason`) } : {}),
    ...("data" in fields ? { data: fields["data"] as NonNullable<Outcome["data"]> } : {}),
    errors: array(fields["errors"], `${id} errors`).map((error) => errorPosition(error, `${id} error`)),
    calls: array(fields["calls"], `${id} calls`).map((call) => string(call, `${id} call`))
  }
}

const errorPosition = (value: unknown, name: string): ErrorPosition => {
  const fields = record(value, name)
  return {
    ...("path" in fields ? { path: array(fields["path"], `${name} path`).map((step) => pathStep(step, name)) } : {}),
    ...("locations" in fields ? { locations: array(fields["locations"], `${name} locations`).map((at) => location(at, name)) } : {})
  }
}

const pathStep = (value: unknown, name: string): string | number => {
  if (typeof value !== "string" && !(Number.isInteger(value) && Number(value) >= 0)) throw new Error(`${name} has an invalid path`)
  return value as string | number
}

const location = (value: unknown, name: string): { readonly line: number; readonly column: number } => {
  const { line, column } = record(value, `${name} location`)
  if (!Number.isInteger(line) || !Number.isInteger(column) || Number(line) < 1 || Number(column) < 1) {
    throw new Error(`${name} has an invalid location`)
  }
  return { line: Number(line), column: Number(column) }
}

const record = (value: unknown, name: string): Readonly<Record<string, unknown>> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${name} is not an object`)
  return value as Readonly<Record<string, unknown>>
}
const array = (value: unknown, name: string): ReadonlyArray<unknown> => {
  if (!Array.isArray(value)) throw new Error(`${name} is not a list`)
  return value
}
const string = (value: unknown, name: string): string => {
  if (typeof value !== "string") throw new Error(`${name} is not text`)
  return value
}
