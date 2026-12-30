import { type DocumentLimits, maximumDepth } from "./language/source.ts"
import type { Diagnostic } from "./registry.ts"

/** How a compiled schema runs requests. Each option has a default that is safe for documents of strangers. */
export interface CompileOptions {
  /** How many resolvers of one request may run at the same time. The default is 16. */
  readonly concurrency?: number | undefined
  /** What a document may cost before anything of it runs. */
  readonly limits?: {
    /** The size of a document in UTF-8. The default is 131,072. */
    readonly bytes?: number | undefined
    /** The number of tokens in a document. The default is 10,000. */
    readonly tokens?: number | undefined
    /** How deep selection sets, lists and input objects may contain each other: 64 by default, and at most 256. */
    readonly depth?: number | undefined
    /**
     * How many values one request may have in its arguments, 1,000,000 by default. Those of a field count again for
     * each object that it is read from, and so does each copy of a default that fills in a value that is left out.
     * A text or a number counts once more for each 1,000 characters.
     */
    readonly inputs?: number | undefined
    /**
     * How many fields and fragments the operations of a document select. Those of a fragment count again
     * for each object that it is used on, but only once when an object uses it twice. The fragments and variables
     * that the operations use through fragments have the same limit of their own. The default is 10,000.
     */
    readonly selections?: number | undefined
    /** How many errors a response reports about its document or variables: 100 by default. One more entry then says that there are more. */
    readonly errors?: number | undefined
  } | undefined
}

export interface Settings {
  readonly concurrency: number
  readonly limits: DocumentLimits & {
    /** How many values the arguments and the defaults of one request may have, when those of each object count. */
    readonly inputs: number
  }
}

const defaults: Settings = { concurrency: 16, limits: { bytes: 131_072, tokens: 10_000, depth: 64, inputs: 1_000_000, selections: 10_000, errors: 100 } }

export const checkOptions = (
  { concurrency = defaults.concurrency, limits = {} }: CompileOptions
): { readonly settings: Settings; readonly diagnostics: ReadonlyArray<Diagnostic> } => {
  const {
    bytes = defaults.limits.bytes,
    depth = defaults.limits.depth,
    errors = defaults.limits.errors,
    inputs = defaults.limits.inputs,
    selections = defaults.limits.selections,
    tokens = defaults.limits.tokens
  } = limits
  const checks: ReadonlyArray<readonly [name: string, value: number, maximum?: number]> = [
    ["concurrency", concurrency],
    ["limits.bytes", bytes],
    ["limits.tokens", tokens],
    ["limits.depth", depth, maximumDepth],
    ["limits.inputs", inputs],
    ["limits.selections", selections],
    ["limits.errors", errors]
  ]
  return {
    settings: { concurrency, limits: { bytes, tokens, depth, inputs, selections, errors } },
    diagnostics: checks.flatMap(([name, value, maximum = Number.MAX_SAFE_INTEGER]) =>
      Number.isSafeInteger(value) && value >= 1 && value <= maximum ? [] : [{
        path: `options.${name}`,
        message: maximum === Number.MAX_SAFE_INTEGER ? "is not a whole number of at least 1" : `is not a whole number from 1 to ${maximum}`
      }])
  }
}
