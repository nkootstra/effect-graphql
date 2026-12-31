/** The media types of a response, the preferred one first. The second is for clients that know nothing of GraphQL over HTTP. */
const mediaTypes = ["application/graphql-response+json", "application/json"] as const
export type ResponseType = typeof mediaTypes[number]

const token = "[!#$%&'*+.^_`|~\\w-]+"
const range = new RegExp(`^(\\*/\\*|${token}/(?:\\*|${token}))$`)
const parameter = new RegExp(`^(${token})=(${token}|"[^]*")$`)
/** From 0 to 1, with at most three decimals. */
const weight = /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/

/** Splits at a character that is not in a quoted text. Reads each character once, because a client chooses the text. */
const splitOutsideQuotes = (text: string, separator: "," | ";"): ReadonlyArray<string> => {
  const parts: Array<string> = []
  let start = 0
  let isQuoted = false
  for (let index = 0; index < text.length; index++) {
    const character = text.charAt(index)
    if (isQuoted && character === "\\") index++
    else if (character === "\"") isQuoted = !isQuoted
    else if (character === separator && !isQuoted) {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  return [...parts, text.slice(start)].map((part) => part.trim())
}

interface MediaRange {
  readonly type: string
  /** Whether it names the charset, which makes it more specific than the same type without one. */
  readonly hasCharset: boolean
  readonly quality: number
}

/** Reads one entry, or gives nothing when it has mistakes or is for another charset or version of a type. */
const readRange = (entry: string): ReadonlyArray<MediaRange> => {
  const [type = "", ...parameters] = splitOutsideQuotes(entry, ";")
  if (!range.test(type)) return []
  let quality = 1
  let hasCharset = false
  for (const written of parameters.filter((text) => text !== "")) {
    const [, name = "", value = ""] = parameter.exec(written) ?? []
    if (name.toLowerCase() === "q" && weight.test(value)) quality = Number(value)
    else if (name.toLowerCase() === "charset" && /^("?)utf-8\1$/i.test(value)) hasCharset = true
    // A response has no other parameter, so a range that asks for one does not match it.
    else return []
  }
  return [{ type: type.toLowerCase(), hasCharset, quality }]
}

/**
 * Chooses the media type for a response by the `Accept` header, or gives
 * undefined when the client accepts none. The most specific range that matches
 * a type decides about it, so a type with the quality 0 is excluded, whatever
 * a wildcard says. An entry with mistakes counts as absent.
 */
export const negotiate = (accept: string | undefined): ResponseType | undefined => {
  if (accept === undefined || accept.trim() === "") return mediaTypes[0]
  const ranges = splitOutsideQuotes(accept, ",").flatMap(readRange)
  const qualityOf = (type: ResponseType): number => {
    const matching = [type, "application/*", "*/*"].flatMap((wanted) =>
      [true, false].map((hasCharset) => ranges.filter((candidate) => candidate.type === wanted && candidate.hasCharset === hasCharset)))
    return matching.find((found) => found.length > 0)?.reduce((highest, { quality }) => Math.max(highest, quality), 0) ?? 0
  }
  const [preferred, other] = [qualityOf(mediaTypes[0]), qualityOf(mediaTypes[1])]
  if (preferred === 0 && other === 0) return undefined
  return preferred >= other ? mediaTypes[0] : mediaTypes[1]
}
