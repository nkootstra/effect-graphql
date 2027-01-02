import { completeProblems, disagreements, outcomeProblems } from "../../test/conformance/agreement.ts"
import { expectedFromReference, hasExpectedReason, isRefusedAs, type ReferenceException } from "../../test/conformance/exceptions.ts"
import type { PartsComparison } from "../../test/conformance/parts.ts"
import type { Coverage } from "../conformance/coverage.ts"
import {
  type Complete,
  type ConformanceCase,
  differences,
  type EngineInput,
  type EngineReport,
  type ErrorPosition,
  type ExpectedOutcome,
  type Outcome,
  type Phase,
  type ResponseStream
} from "../../test/conformance/outcome.ts"

export interface CaseResult {
  readonly id: string
  /** How the library differs from the specification, or, for a generated case, from GraphQL.js. */
  readonly native: ReadonlyArray<string>
  /** How the pinned release differs from the specification, apart from recorded exceptions. */
  readonly pinned: ReadonlyArray<string>
  /** The same for the upstream commit. */
  readonly upstream: ReadonlyArray<string>
  /** How the upstream commit differs from the pinned release. */
  readonly change: ReadonlyArray<string>
}

export interface EngineReports {
  readonly native: EngineReport
  readonly pinned: EngineReport
  readonly upstream: EngineReport
}
export interface Expectations {
  readonly exceptions: ReadonlyArray<ReferenceException>
  /** Why each engine has to reject the cases that it rejects. */
  readonly reasons: Readonly<Record<"native" | "reference", Readonly<Record<string, string>>>>
  /** What the library has to name when it refuses a case. */
  readonly outside: Coverage["outside"]
}

const outcomeOf = (reports: EngineReports, engine: keyof EngineReports, id: string): Outcome => {
  const outcome = reports[engine].outcomes[id]
  if (outcome === undefined) throw new Error(`${id} did not run with the ${engine} engine`)
  return outcome
}

/** Compares each engine with the specification, and the upstream commit also with the pinned release. */
export const compareCorpus = (
  cases: ReadonlyArray<ConformanceCase>,
  reports: EngineReports,
  { exceptions, outside, reasons: { native: nativeReasons, reference: reasons } }: Expectations
): ReadonlyArray<CaseResult> =>
  cases.map((input) => {
    const { id, expected } = input
    const { pinned, upstream } = reports
    const [before, after] = [outcomeOf(reports, "pinned", id), outcomeOf(reports, "upstream", id)]
    // An exception is for one version, so a newer upstream version has to justify the difference again.
    const [forPinned, forUpstream] = [pinned, upstream].map(({ version }) => expectedFromReference(input, exceptions, version))
    const pinnedDiffers = differences(forPinned ?? expected, before)
    const upstreamDiffers = differences(forUpstream ?? expected, after)
    const bothAsExpected = forPinned === forUpstream && pinnedDiffers.length + upstreamDiffers.length === 0
    return {
      id,
      native: compareNative(input, reports, nativeReasons, outside.find((item) => item.case === id)?.needs),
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

const compareNative = (
  { id, expected }: ConformanceCase,
  reports: EngineReports,
  reasons: Readonly<Record<string, string>>,
  needs: string | undefined
): ReadonlyArray<string> => {
  const refusal = reports.native.refused?.[id]
  // Throws when there is no outcome either, because the case did not run then.
  const outcome = refusal === undefined ? outcomeOf(reports, "native", id) : undefined
  if (needs !== undefined) return isRefusedAs(needs, refusal) ? [] : [`expected to be refused as ${JSON.stringify(needs)}, got ${refusal ?? "an outcome"}`]
  if (outcome === undefined) return [`refused: ${refusal ?? ""}`]
  return [...differences(expected, outcome), ...hasExpectedReason(id, outcome, reasons) ? [] : [`reason: ${outcome.reason ?? "none"}`]]
}

/**
 * Checks each engine by itself, and compares the library and upstream with the
 * pinned release. A generated case has no expected result, and what upstream
 * alone does differently is no difference of the library.
 */
export const compareGenerated = (cases: ReadonlyArray<EngineInput>, reports: EngineReports): ReadonlyArray<CaseResult> =>
  cases.map(({ id }) => {
    const [before, after] = [outcomeOf(reports, "pinned", id), outcomeOf(reports, "upstream", id)]
    const refusal = reports.native.refused?.[id]
    const outcome = refusal === undefined ? outcomeOf(reports, "native", id) : undefined
    // Only the pinned engine says what is possible, so when that is wrong the others have no problem of their own.
    const isUsable = completeProblems(before.complete).length === 0
    const problems = (result: Outcome) => result.phase === "execute" && result !== before && !isUsable ? [] : outcomeProblems(result, before.complete)
    return {
      id,
      native: outcome === undefined ? [`refused: ${refusal ?? ""}`] : [
        ...problems(outcome),
        ...disagreements(outcome, before).map((text) => `with pinned: ${text}`)
      ],
      pinned: problems(before),
      upstream: problems(after),
      change: disagreements(before, after)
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
export const parseEngineReport = (engine: EngineReport["engine"]) => (text: string): EngineReport => {
  const report = record(JSON.parse(text), "report")
  const version = string(report["version"], "version")
  if (!/^\d+\.\d+\.\d+[\w.+-]*$/.test(version)) throw new Error("version is not a version number")
  if (report["engine"] !== engine) throw new Error(`engine is not ${engine}`)
  return {
    engine,
    version,
    entry: string(report["entry"], "entry"),
    outcomes: Object.fromEntries(
      Object.entries(record(report["outcomes"], "outcomes")).map(([id, value]) => [id, outcome(value, id)])
    ),
    ...("refused" in report
      ? { refused: Object.fromEntries(Object.entries(record(report["refused"], "refused")).map(([id, value]) => [id, string(value, `${id} refusal`)])) }
      : {})
  }
}

/** Reads how the library divides responses, from its own report. */
export const parseParts = (text: string): PartsComparison => {
  const parts = record(record(JSON.parse(text), "report")["parts"], "parts")
  const names = (key: string) => array(parts[key], `parts ${key}`).map((id) => string(id, `parts ${key}`))
  const compared = parts["compared"]
  // Without any response in parts, no difference says nothing.
  if (typeof compared !== "number" || !Number.isInteger(compared) || compared <= 0) throw new Error("no response in parts was compared")
  return {
    compared,
    mixed: names("mixed"),
    explained: names("explained"),
    problems: Object.fromEntries(Object.entries(record(parts["problems"], "parts problems")).map(([id, found]) => [id, array(found, `${id} problems`).map((problem) => string(problem, `${id} problem`))]))
  }
}

const outcome = (value: unknown, id: string): Outcome => {
  const fields = record(value, id)
  const complete = "complete" in fields ? record(fields["complete"], `${id} complete`) : undefined
  if (complete !== undefined && !("data" in complete)) throw new Error(`${id} complete has no data`)
  const phase = phases.find((name) => name === fields["phase"])
  if (phase === undefined) throw new Error(`${id} has an unknown phase`)
  return {
    phase,
    ...("reason" in fields ? { reason: string(fields["reason"], `${id} reason`) } : {}),
    ...("data" in fields ? { data: fields["data"] as NonNullable<Outcome["data"]> } : {}),
    errors: array(fields["errors"], `${id} errors`).map((error) => errorPosition(error, `${id} error`)),
    calls: array(fields["calls"], `${id} calls`).map((call) => string(call, `${id} call`)),
    ...("stream" in fields ? { stream: responseStream(fields["stream"], id) } : {}),
    ...("origins" in fields ? { origins: array(fields["origins"], `${id} origins`).map((origin) => indexes(origin, `${id} origin`)) } : {}),
    ...(complete === undefined ? {} : {
      complete: {
        data: complete["data"] as Complete["data"],
        needsError: array(complete["needsError"], `${id} complete nulls`).map((path) => responsePath(path, `${id} complete null`)),
        calls: array(complete["calls"], `${id} complete calls`).map((item) => {
          const { call, path } = record(item, `${id} complete call`)
          return { call: string(call, `${id} complete call`), path: responsePath(path, `${id} complete call`) }
        }),
        errors: array(complete["errors"], `${id} complete errors`).map((error) => ({
          ...errorPosition(error, `${id} complete error`),
          nulls: responsePath(record(error, `${id} complete error`)["nulls"], `${id} complete error`)
        }))
      }
    })
  }
}

const ends = ["complete", "error", "unsubscribed"] as const
const responseStream = (value: unknown, id: string): ResponseStream => {
  const fields = record(value, `${id} stream`)
  const end = ends.find((name) => name === fields["end"])
  if (end === undefined) throw new Error(`${id} stream has an unknown end`)
  if (!Number.isInteger(fields["released"])) throw new Error(`${id} stream does not say how often its source was released`)
  return {
    end,
    released: Number(fields["released"]),
    results: array(fields["results"], `${id} results`).map((item) => {
      const result = record(item, `${id} result`)
      return {
        ...("data" in result ? { data: result["data"] as NonNullable<Outcome["data"]> } : {}),
        errors: array(result["errors"], `${id} result errors`).map((error) => errorPosition(error, `${id} result error`))
      }
    })
  }
}

const errorPosition = (value: unknown, name: string): ErrorPosition => {
  const fields = record(value, name)
  return {
    ...("path" in fields ? { path: responsePath(fields["path"], name) } : {}),
    ...("locations" in fields ? { locations: array(fields["locations"], `${name} locations`).map((at) => location(at, name)) } : {})
  }
}

const indexes = (value: unknown, name: string): ReadonlyArray<number> =>
  array(value, name).map((index) => {
    if (!Number.isInteger(index) || Number(index) < 0) throw new Error(`${name} has an invalid index`)
    return Number(index)
  })

const responsePath = (value: unknown, name: string): ReadonlyArray<string | number> =>
  array(value, `${name} path`).map((step) => pathStep(step, name))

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
