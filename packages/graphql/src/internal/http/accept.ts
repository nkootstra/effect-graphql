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
  readonly quality: number
}

/** Reads one entry, or gives nothing when it has mistakes or is for another charset or version of a type. */
const readRange = (entry: string): ReadonlyArray<MediaRange> => {
  const [type = "", ...parameters] = splitOutsideQuotes(entry, ";")
  if (!range.test(type)) return []
  let quality = 1
  for (const written of parameters.filter((text) => text !== "")) {
    const [, name = "", value = ""] = parameter.exec(written) ?? []
    if (name.toLowerCase() === "q" && weight.test(value)) quality = Number(value)
    // A response has no other parameter, so a range that asks for one does not match it.
    else if (name.toLowerCase() !== "charset" || !/^("?)utf-8\1$/i.test(value)) return []
  }
  return [{ type: type.toLowerCase(), quality }]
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
    for (const wanted of [type, "application/*", "*/*"]) {
      const found = ranges.filter((candidate) => candidate.type === wanted)
      if (found.length > 0) return Math.max(...found.map(({ quality }) => quality))
    }
    return 0
  }
  const [preferred, other] = [qualityOf(mediaTypes[0]), qualityOf(mediaTypes[1])]
  if (preferred === 0 && other === 0) return undefined
  return preferred >= other ? mediaTypes[0] : mediaTypes[1]
}
