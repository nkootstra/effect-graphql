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
