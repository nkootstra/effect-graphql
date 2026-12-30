import { isLeadingSurrogate, isSurrogate, isTrailingSurrogate, type Problem } from "./source.ts"

export type Punctuator = "!" | "$" | "&" | "(" | ")" | "..." | ":" | "=" | "@" | "[" | "]" | "{" | "|" | "}"

export interface Token {
  /** A string keeps its own kind, so that it cannot be taken for a name with the same text. */
  readonly kind: Punctuator | "Name" | "Int" | "Float" | "String" | "End"
  readonly offset: number
  /** The name, the digits as written, or the value of a string without its quotes and escapes. */
  readonly text: string
}

/** Ends the reading of a document. Only `parseDocument` catches it, and it never leaves this folder. */
export class SyntaxProblem extends Error implements Problem {
  readonly offset: number
  constructor(message: string, offset: number) {
    super(message)
    this.offset = offset
  }
}

const isDigit = (code: number) => code >= 0x30 && code <= 0x39
const isNameStart = (code: number) => (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f
const isLineTerminator = (code: number) => code === 0x0a || code === 0x0d

const punctuators: ReadonlySet<string> = new Set<Punctuator>(["!", "$", "&", "(", ")", ":", "=", "@", "[", "]", "{", "|", "}"])
const isPunctuator = (character: string): character is Punctuator => punctuators.has(character)

const escapes: ReadonlyMap<string, string> = new Map([
  ["\"", "\""], ["\\", "\\"], ["/", "/"], ["b", "\b"], ["f", "\f"], ["n", "\n"], ["r", "\r"], ["t", "\t"]
])

/** Names a character without repeating one that cannot be displayed. */
const describe = (text: string, offset: number): string => {
  const code = text.codePointAt(offset)
  if (code === undefined) return "the end of the document"
  return code > 0x20 && code < 0x7f
    ? JSON.stringify(String.fromCodePoint(code))
    : `the character U+${code.toString(16).toUpperCase().padStart(4, "0")}`
}

/** Returns a function that reads the next token each time, so that no list of tokens has to exist. */
export const makeScanner = (text: string, maxTokens: number): () => Token => {
  let position = 0
  let tokens = 0

  /** NaN at the end, which is in none of the ranges above. */
  const codeAt = (offset: number) => text.charCodeAt(offset)

  /** Returns the offset after the source character at `offset`, which may take two code units. */
  const afterCharacter = (offset: number): number => {
    const code = codeAt(offset)
    if (!isSurrogate(code)) return offset + 1
    if (isLeadingSurrogate(code) && isTrailingSurrogate(codeAt(offset + 1))) return offset + 2
    throw new SyntaxProblem(`Unexpected ${describe(text, offset)}, which is half of a character`, offset)
  }

  const skipIgnored = () => {
    while (position < text.length) {
      const code = codeAt(position)
      // Tab, space, comma and byte order mark.
      if (code === 0x09 || code === 0x20 || code === 0x2c || code === 0xfeff || isLineTerminator(code)) position++
      else if (code === 0x23) {
        while (position < text.length && !isLineTerminator(codeAt(position))) position = afterCharacter(position)
      } else return
    }
  }

  const readDigits = () => {
    if (!isDigit(codeAt(position))) throw new SyntaxProblem(`Expected a digit, found ${describe(text, position)}`, position)
    while (isDigit(codeAt(position))) position++
  }

  const readNumber = (offset: number): Token => {
    let kind: "Int" | "Float" = "Int"
    if (text[position] === "-") position++
    if (text[position] === "0") {
      position++
      if (isDigit(codeAt(position))) throw new SyntaxProblem("A number may not start with 0", position)
    } else readDigits()
    if (text[position] === ".") {
      kind = "Float"
      position++
      readDigits()
    }
    if (text[position] === "e" || text[position] === "E") {
      kind = "Float"
      position++
      if (text[position] === "+" || text[position] === "-") position++
      readDigits()
    }
    if (text[position] === "." || isNameStart(codeAt(position))) {
      throw new SyntaxProblem(`Unexpected ${describe(text, position)} after a number`, position)
    }
    return { kind, offset, text: text.slice(offset, position) }
  }

  /** Reads the digits of `\uXXXX`, or returns undefined when there are not four of them. */
  const fixedEscape = (offset: number): number | undefined => {
    const digits = text.slice(offset, offset + 4)
    return /^[0-9A-Fa-f]{4}$/.test(digits) ? Number.parseInt(digits, 16) : undefined
  }

  const readEscape = (): string => {
    const offset = position
    const invalid = () => new SyntaxProblem("Invalid escape sequence", offset)
    const letter = text[offset + 1] ?? ""
    if (letter !== "u") {
      const character = escapes.get(letter)
      if (character === undefined) throw invalid()
      position += 2
      return character
    }
    if (text[offset + 2] === "{") {
      let value = 0
      position = offset + 3
      for (; text[position] !== "}"; position++) {
        const digit = Number.parseInt(text[position] ?? "", 16)
        // Stops at the largest character, so that the value stays exact.
        if (Number.isNaN(digit) || value > 0x10ffff) throw invalid()
        value = value * 16 + digit
      }
      if (position === offset + 3 || value > 0x10ffff || isSurrogate(value)) throw invalid()
      position++
      return String.fromCodePoint(value)
    }
    const value = fixedEscape(offset + 2)
    if (value === undefined || isTrailingSurrogate(value)) throw invalid()
    position = offset + 6
    if (!isLeadingSurrogate(value)) return String.fromCharCode(value)
    const trailing = text.startsWith("\\u", position) ? fixedEscape(position + 2) : undefined
    if (trailing === undefined || !isTrailingSurrogate(trailing)) throw invalid()
    position += 6
    return String.fromCharCode(value, trailing)
  }

  const readString = (offset: number): Token => {
    const parts: Array<string> = []
    position++
    let start = position
    for (;;) {
      const code = codeAt(position)
      if (position >= text.length || isLineTerminator(code)) throw new SyntaxProblem("A string has no end", position)
      if (code === 0x22) break
      if (code === 0x5c) {
        parts.push(text.slice(start, position), readEscape())
        start = position
      } else position = afterCharacter(position)
    }
    parts.push(text.slice(start, position))
    position++
    return { kind: "String", offset, text: parts.join("") }
  }

  const readBlockString = (offset: number): Token => {
    const parts: Array<string> = []
    position += 3
    let start = position
    while (!text.startsWith("\"\"\"", position)) {
      if (position >= text.length) throw new SyntaxProblem("A block string has no end", position)
      if (text.startsWith("\\\"\"\"", position)) {
        // Leaves out the backslash.
        parts.push(text.slice(start, position))
        start = position + 1
        position += 4
      } else position = afterCharacter(position)
    }
    parts.push(text.slice(start, position))
    position += 3
    return { kind: "String", offset, text: blockStringValue(parts.join("")) }
  }

  const readToken = (): Token => {
    const offset = position
    const code = codeAt(position)
    const character = text[position] ?? ""
    if (character === "") return { kind: "End", offset, text: "" }
    if (isPunctuator(character)) {
      position++
      return { kind: character, offset, text: character }
    }
    if (isNameStart(code)) {
      while (isNameStart(codeAt(position)) || isDigit(codeAt(position))) position++
      return { kind: "Name", offset, text: text.slice(offset, position) }
    }
    if (text.startsWith("...", position)) {
      position += 3
      return { kind: "...", offset, text: "..." }
    }
    if (character === "-" || isDigit(code)) return readNumber(offset)
    if (character === "\"") return text.startsWith("\"\"\"", position) ? readBlockString(offset) : readString(offset)
    throw new SyntaxProblem(`Unexpected ${describe(text, position)}`, position)
  }

  return () => {
    skipIgnored()
    if (position < text.length && ++tokens > maxTokens) {
      throw new SyntaxProblem(`The document has more than ${maxTokens} tokens`, position)
    }
    return readToken()
  }
}

const indentOf = (line: string) => /^[\t ]*/.exec(line)?.[0].length ?? 0

/** Removes the indentation that all lines but the first share, and the empty lines around the text. */
const blockStringValue = (raw: string): string => {
  const lines = raw.split(/\r\n|[\n\r]/)
  let commonIndent = Number.POSITIVE_INFINITY
  let first = lines.length
  let last = -1
  for (const [index, line] of lines.entries()) {
    const indent = indentOf(line)
    if (indent === line.length) continue
    first = Math.min(first, index)
    last = index
    if (index > 0) commonIndent = Math.min(commonIndent, indent)
  }
  return lines.slice(first, last + 1).map((line, index) => first + index === 0 ? line : line.slice(commonIndent)).join("\n")
}
