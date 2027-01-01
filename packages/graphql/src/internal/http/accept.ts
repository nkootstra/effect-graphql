import { eventStream } from "./events.ts"
import { incrementalSpec } from "./multipart.ts"

/** The media types of a response, the preferred one first. The second is for clients that know nothing of GraphQL over HTTP. */
const mediaTypes = ["application/graphql-response+json", "application/json"] as const
type JsonType = typeof mediaTypes[number]
export type ResponseType = JsonType | typeof eventStream
/** What a range has to be for a response in parts. Without the version, a client can mean an older format, or read parts that this one does not send. */
const multipart = `multipart/mixed;incrementalspec=${incrementalSpec}` as const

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
  const [written = "", ...parameters] = splitOutsideQuotes(entry, ";")
  if (!range.test(written)) return []
  let type = written.toLowerCase()
  let quality = 1
  let hasCharset = false
  for (const text of parameters.filter((each) => each !== "")) {
    const [, name = "", value = ""] = parameter.exec(text) ?? []
    if (name.toLowerCase() === "q" && weight.test(value)) quality = Number(value)
    else if (name.toLowerCase() === "charset" && /^("?)utf-8\1$/i.test(value)) hasCharset = true
    else if (`${type};${name.toLowerCase()}=${value.replace(/^"(.*)"$/, "$1")}` === multipart) type = multipart
    // A response has no other parameter, so a range that asks for one does not match it.
    else return []
  }
  return [{ type, hasCharset, quality }]
}

/** What a client accepts by its `Accept` header. */
export interface Accepted {
  /** The type for a single response, or undefined when the client accepts none of them. */
  readonly json: JsonType | undefined
  readonly events: boolean
  /** Whether the client asks for the parts of a response, and does not prefer a single response. */
  readonly parts: boolean
}

/**
 * Reads the `Accept` header. The most specific range that matches a type
 * decides about it, so a type with the quality 0 is excluded, whatever a
 * wildcard says. An entry with mistakes counts as absent.
 */
export const negotiate = (accept: string | undefined): Accepted => {
  if (accept === undefined || accept.trim() === "") return { json: mediaTypes[0], events: true, parts: false }
  const ranges = splitOutsideQuotes(accept, ",").flatMap(readRange)
  const qualityOf = (type: ResponseType): number => {
    const matching = [type, type.replace(/\/.*/, "/*"), "*/*"].flatMap((wanted) =>
      [true, false].map((hasCharset) => ranges.filter((candidate) => candidate.type === wanted && candidate.hasCharset === hasCharset)))
    return matching.find((found) => found.length > 0)?.reduce((highest, { quality }) => Math.max(highest, quality), 0) ?? 0
  }
  const [preferred, other] = [qualityOf(mediaTypes[0]), qualityOf(mediaTypes[1])]
  const json = preferred >= other ? mediaTypes[0] : mediaTypes[1]
  const wanted = ranges.reduce((highest, { quality, type }) => type === multipart ? Math.max(highest, quality) : highest, 0)
  const events = qualityOf(eventStream)
  // A client that accepts no JSON gets a single response as an event, when the schema has subscriptions.
  return { json: preferred === 0 && other === 0 ? undefined : json, events: events > 0, parts: wanted > 0 && wanted >= (Math.max(preferred, other) || events) }
}
