import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { ConformanceCase, ExpectedOutcome, Outcome } from "./outcome.ts"

/**
 * One case in which the pinned GraphQL.js does not follow the specification.
 * The case keeps its expected result, and the library has to meet that.
 */
export interface ReferenceException {
  readonly case: string
  /** The `caseDigest` of the case that was reviewed. An edited case may no longer test what GraphQL.js gets wrong. */
  readonly caseDigest: string
  /** The exact GraphQL.js version that behaves this way. */
  readonly version: string
  /** The rule in coverage.json that GraphQL.js breaks. */
  readonly rule: string
  readonly reason: string
  readonly owner: string
  /** The last day, as YYYY-MM-DD, before someone has to look at this again. */
  readonly expires: string
  readonly outcome: ExpectedOutcome
}

export const loadExceptions = (): ReadonlyArray<ReferenceException> =>
  JSON.parse(readFileSync(join(import.meta.dirname, "reference/exceptions.json"), "utf8")) as ReadonlyArray<ReferenceException>

/** What GraphQL.js has to do with a case: follow the specification, or differ exactly as recorded for that version. */
export const expectedFromReference = (
  { id, expected }: ConformanceCase,
  exceptions: ReadonlyArray<ReferenceException>,
  version: string
): ExpectedOutcome =>
  exceptions.find((exception) => exception.case === id && exception.version === version)?.outcome ?? expected

/** Identifies the input and the expected result of a case. Reordering its keys also changes the digest. */
export const caseDigest = (input: ConformanceCase): string =>
  createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16)

/** Whether the text is a day that exists, as YYYY-MM-DD. */
const isDate = (text: string): boolean => {
  const date = new Date(`${text}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text
}

export const exceptionProblems = (
  exceptions: ReadonlyArray<ReferenceException>,
  context: {
    readonly version: string
    readonly today: string
    readonly ruleOf: (id: string) => string | undefined
    readonly digestOf: (id: string) => string | undefined
  }
): ReadonlyArray<string> => {
  const problems: Array<string> = []
  const seen = new Set<string>()
  for (const { case: id, caseDigest: digest, version, rule, reason, owner, expires, outcome } of exceptions) {
    const report = (problem: string) => problems.push(`exception for ${id} ${problem}`)
    // An exception covers one exact result and nothing near it.
    const errors = [...outcome.errors, ...(outcome.stream?.results ?? []).flatMap((result) => result.errors)]
    if (outcome.optionalCalls !== undefined || outcome.unorderedLists !== undefined || errors.some((error) => error.raisedBy !== undefined || error.locations === "unspecified" || error.path === "unspecified")) {
      report("has to state one exact result")
    }
    if (seen.has(id)) report("is listed twice")
    seen.add(id)
    if (version !== context.version) report(`is for GraphQL.js ${version}, not for ${context.version}`)
    if (context.ruleOf(id) !== rule) report(`names ${rule}, but the case belongs to ${context.ruleOf(id) ?? "no rule"}`)
    if (context.digestOf(id) !== digest) {
      report(`was reviewed for ${digest}, but the case is now ${context.digestOf(id) ?? "missing"}; check that GraphQL.js still breaks the rule in it`)
    }
    if (reason.trim() === "" || owner.trim() === "") report("needs a reason and an owner")
    if (!isDate(expires) || expires < context.today) report(`expired on ${expires}`)
  }
  return problems
}

/**
 * What an engine says when it rejects a case, as a pattern for each case.
 * Without this, any mistake in a case would look like the rejection it expects.
 */
export const loadReasons = (engine: "native" | "reference" = "reference"): Readonly<Record<string, string>> =>
  JSON.parse(readFileSync(join(import.meta.dirname, engine, "reasons.json"), "utf8")) as Readonly<Record<string, string>>

/** Whether one of the errors of a refusal is exactly this one, apart from its location. */
export const isRefusedAs = (needs: string, refusal = ""): boolean =>
  refusal.split("\n").some((line) => line.replace(/^\d+:\d+ /, "") === needs)

/** Whether an outcome got as far as execution, or was rejected for the reason that the case is about. */
export const hasExpectedReason = (id: string, { phase, reason = "" }: Outcome, reasons: Readonly<Record<string, string>>): boolean => {
  const pattern = reasons[id]
  return phase === "execute" || (pattern !== undefined && new RegExp(pattern).test(reason))
}
