import { loadCorpus } from "../../test/conformance/corpus.ts"
import { generateCases } from "../../test/conformance/generated.ts"
import type { ConformanceCase, EngineInput } from "../../test/conformance/outcome.ts"

/** Reads the seed that every job of one comparison shares. The generator uses its lowest 32 bits. */
export const parseSeed = (text = ""): number => {
  if (!/^\d{1,15}$/.test(text)) throw new Error(`SEED is not a number of at most 15 digits: ${JSON.stringify(text)}`)
  return Number(text)
}

export const nightlyCases = (seed: number): { readonly corpus: ReadonlyArray<ConformanceCase>; readonly generated: ReadonlyArray<EngineInput> } => ({
  corpus: loadCorpus(),
  generated: generateCases(seed, 2_000)
})

/** Requests that ask for parts. Only the library and the pinned GraphQL.js run them, because a newer GraphQL.js may drop the experiment. */
export const partsCases = (seed: number): ReadonlyArray<EngineInput> =>
  // The names of the other cases come from the same seed.
  generateCases(seed, 2_000, { isDivided: true }).map((input) => ({ ...input, id: `parts.${input.id}` }))
