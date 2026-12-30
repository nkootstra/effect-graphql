import type { Location } from "../operation.ts"

/** What a request may ask the parser and the validator to do. */
export interface DocumentLimits {
  /** The size of the document in UTF-8. */
  readonly bytes: number
  readonly tokens: number
  /** How deep selection sets, lists and input objects may contain each other, up to `maximumDepth`. */
  readonly depth: number
  /** How many selections the operations have, when each use of a fragment counts. */
  readonly selections: number
  /** How many errors a response reports. One more entry then says that there are more. */
  readonly errors: number
}

/**
 * The deepest nesting that is ever read, whatever the limits say. Documents are
 * read and executed by functions that call themselves, and this stays far from
 * the depth at which they exhaust the stack.
 */
export const maximumDepth = 256

/** A document that cannot be used, at an offset where it has a place. */
export interface Problem {
  readonly message: string
  readonly offset?: number
}

/** Stops counting at the limit, so that a long text costs no more than a short one. */
export const exceedsBytes = (text: string, limit: number): boolean => {
  // Every code unit takes at least one byte, and none takes more than three.
  if (text.length > limit) return true
  if (text.length * 3 <= limit) return false
  let bytes = 0
  for (let offset = 0; offset < text.length; offset++) {
    const code = text.charCodeAt(offset)
    if (isLeadingSurrogate(code) && isTrailingSurrogate(text.charCodeAt(offset + 1))) {
      bytes += 4
      offset++
    } else {
      // Half a pair becomes a replacement character, which takes three bytes.
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3
    }
    if (bytes > limit) return true
  }
  return false
}

export const isLeadingSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff
export const isTrailingSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff
export const isSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdfff

/**
 * Finds the line and column of an offset. It reads the text when it is first
 * used, because a document without errors may never need it. A column counts
 * UTF-16 code units, as editors that speak JavaScript do.
 */
export const makeLocator = (text: string): (offset: number) => Location => {
  let starts: Array<number> | undefined
  return (offset) => {
    if (starts === undefined) {
      starts = [0]
      for (const { 0: terminator, index } of text.matchAll(/\r\n|[\n\r]/g)) starts.push(index + terminator.length)
    }
    let [low, high] = [0, starts.length - 1]
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if ((starts[middle] ?? 0) <= offset) low = middle
      else high = middle - 1
    }
    return { line: low + 1, column: offset - (starts[low] ?? 0) + 1 }
  }
}
