import { disagreements } from "./agreement.ts"
import { divisionProblems, haveSameParts } from "./deliveries.ts"
import { runReference } from "./engines.ts"
import { mergePayloads, responseDifferences, responseProblems } from "./incremental.ts"
import type { EngineInput, EngineReport, Outcome } from "./outcome.ts"

/** How the library divided the responses to generated requests, in comparison with GraphQL.js. */
export interface PartsComparison {
  /** How many responses GraphQL.js was asked to divide at the same places. */
  readonly compared: number
  /** The requests for which nobody could ask that, because the library ignored a directive for some objects only. */
  readonly mixed: ReadonlyArray<string>
  /** The requests that GraphQL.js divides differently, also in only the fields of a part or in a part that brings nothing, where `divisionProblems` finds that the library is right. */
  readonly explained: ReadonlyArray<string>
  readonly problems: Readonly<Record<string, ReadonlyArray<string>>>
}

const outcomeOf = ({ outcomes }: Pick<EngineReport, "outcomes">, engine: string, id: string): Outcome => {
  const outcome = outcomes[id]
  if (outcome === undefined) throw new Error(`${engine} did not run ${id}`)
  return outcome
}

/** The labels of parts that a generated document does not have, with or without escapes. `responseDifferences` does not see these when the part brings nothing. */
const unknownLabels = ({ document = "", id }: EngineInput, { payloads = [] }: Outcome): ReadonlyArray<string> =>
  mergePayloads(id, payloads).merged.parts.flatMap(({ label }) => label === undefined || [JSON.stringify(label), `"${label}"`].some((written) => document.includes(`label: ${written}`)) ? [] : [`parts: no directive has the label ${label}`])

/** What the library did not divide, although GraphQL.js does. It may only ignore a `@stream`, and only in a document with a `@defer`. */
const missingDivision = ({ document = "", id }: EngineInput, { payloads }: Outcome): ReadonlyArray<string> =>
  payloads !== undefined && (!document.includes("@defer") || mergePayloads(id, payloads).merged.parts.some(({ kind }) => kind === "defer"))
    ? ["parts: the library sends one result, and GraphQL.js sends parts"]
    : []

/**
 * Compares what the library gives, at once and in parts, with the pinned
 * GraphQL.js, which acts on the same directives. Where they divide a response
 * differently, the explanation of the document by GraphQL.js decides. It is not
 * asked about a response that both divide alike, because it is stricter than the
 * proposal there: see `divisionProblems`.
 */
export const compareParts = (cases: ReadonlyArray<EngineInput>, library: Pick<EngineReport, "outcomes" | "refused">): PartsComparison => {
  const problems: Record<string, ReadonlyArray<string>> = {}
  for (const [id, refusal] of Object.entries(library.refused ?? {})) problems[id] = [`refused: ${refusal}`]
  const ran = cases.filter(({ id }) => problems[id] === undefined).map((input) => {
    const ours = outcomeOf(library, "The library", input.id)
    const isComparable = ours.divided?.isMixed === false
    return { input: isComparable ? { ...input, acted: ours.divided.acted, isExplained: true } : input, isComparable, ours }
  })
  const reference = runReference(ran.map(({ input }) => input))
  const explained: Array<string> = []
  for (const { input, isComparable, ours } of ran) {
    const { id } = input
    const { divided } = ours
    const theirs = outcomeOf(reference, "GraphQL.js", id)
    const problemsOf = (outcome: Outcome, complete = theirs.complete) => complete === undefined ? ["nothing says what is possible"] : responseProblems(id, outcome, complete)
    const found = [
      ...disagreements(theirs, ours),
      ...ours.phase === "execute" && theirs.phase === "execute" ? problemsOf(ours) : [],
      ...divided === undefined ? missingDivision(input, theirs) : [...problemsOf(divided, theirs.completeInParts), ...unknownLabels(input, divided)]
    ]
    if (found.length > 0) problems[id] = found
    if (found.length > 0 || divided === undefined || !isComparable) continue
    const { explanation } = theirs
    const differences = responseDifferences(id, divided, theirs)
    if (differences.length === 0 && haveSameParts(id, divided, theirs)) continue
    const wrong = explanation === undefined ? ["nothing explains the difference"] : divisionProblems(id, divided, explanation, theirs)
    if (wrong.length > 0) problems[id] = [...differences, ...wrong]
    else explained.push(id)
  }
  return {
    compared: ran.filter(({ isComparable }) => isComparable).length,
    mixed: ran.flatMap(({ input: { id }, ours }) => ours.divided?.isMixed === true ? [id] : []),
    explained,
    problems
  }
}
