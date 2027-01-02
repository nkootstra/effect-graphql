/**
 * Reads and compares responses in parts, as the proposal for incremental
 * delivery describes them: https://github.com/graphql/graphql-spec/pull/1110
 *
 * An engine may choose how it divides a response: which parts come together, in
 * which order, and with which identifiers. So two responses are never compared
 * payload by payload. `mergePayloads` checks the protocol and gives what a client
 * has in the end, and the other functions say whether that is right.
 */
import { callProblems, locationsOf, outcomeProblems, serialProblems } from "./agreement.ts"
import { type Complete, type ErrorPosition, type Json, type Outcome, readResponse } from "./outcome.ts"

type Path = ReadonlyArray<string | number>

/** What a client was told to wait for. */
export interface Part {
  /** A list gets more items, and an object more fields. */
  readonly kind: "stream" | "defer"
  readonly path: Path
  readonly label?: string
  /** How many items the list had before the first ones that came for a stream. */
  readonly first?: number
  /** Why it did not arrive. A stream can have given items before that. Absent when all of it arrived. */
  readonly errors?: ReadonlyArray<ErrorPosition>
  /** Present when it arrived and nothing came with it: other parts brought all its fields, or its list had all items already. */
  readonly isEmpty?: true
}

/** A response when its last payload has arrived. */
export interface Merged {
  readonly data: Json
  /** The errors of values that are `null` in `data`. Those of a part that did not arrive are with that part. */
  readonly errors: ReadonlyArray<ErrorPosition>
  readonly parts: ReadonlyArray<Part>
  /** The data of the first payload, before any part. Absent when nothing says what came first. */
  readonly start?: Json
}

const text = (value: unknown): string => JSON.stringify(value)
const isObject = (value: unknown): value is { readonly [key: string]: Json } => typeof value === "object" && value !== null && !Array.isArray(value)
const isList = (value: unknown): value is Array<Json> => Array.isArray(value)
const startsWith = (path: Path, start: Path): boolean => path.length >= start.length && start.every((step, index) => step === path[index])
const isPath = (value: unknown): value is Path => Array.isArray(value) && value.every((step) => typeof step === "string" || Number.isInteger(step))

/** The value at a place, or undefined when there is none. */
const valueAt = (data: Json, path: Path): Json | undefined =>
  path.reduce<Json | undefined>((value, step) => {
    if (typeof step === "number") return isList(value) ? value[step] : undefined
    return isObject(value) && Object.hasOwn(value, step) ? value[step] : undefined
  }, data)

/**
 * Puts the payloads of one response together, and says how they break the
 * protocol. Each part is announced once, before or with its first use, and
 * completed once. Nothing comes twice, and everything has a place in what has
 * arrived before it.
 */
export const mergePayloads = (id: string, payloads: ReadonlyArray<Json>): { readonly merged: Merged; readonly problems: ReadonlyArray<string> } => {
  const problems: Array<string> = []
  const [first] = payloads
  if (first === undefined) problems.push("there are no payloads")
  const errors: Array<ErrorPosition> = []
  const parts = new Map<string, { part: Part; isOpen: boolean }>()
  /** The parts that fields or items came with. */
  const brought = new Set<string>()
  /** Reads the errors of an entry, which have the same shape as those of a response. */
  const errorsOf = (entry: { readonly [key: string]: Json }): ReadonlyArray<ErrorPosition> =>
    "errors" in entry ? readResponse(id, { errors: entry["errors"] }).errors : []
  const data = structuredClone(isObject(first) ? first["data"] ?? null : null)

  for (const [index, payload] of payloads.entries()) {
    const report = (problem: string) => problems.push(`payload ${index + 1}: ${problem}`)
    if (!isObject(payload)) {
      report("is not an object")
      continue
    }
    const onlyHas = (entry: object, keys: ReadonlyArray<string>, what: string) => {
      for (const key of Object.keys(entry)) if (!keys.includes(key)) report(`${what} has the key ${key}`)
    }
    onlyHas(payload, ["hasNext", "pending", "incremental", "completed", "extensions", ...index === 0 ? ["data", "errors"] : []], "it")
    if (index === 0) {
      if (!isObject(payload["data"])) report("has no data that parts can be added to")
      if (!("pending" in payload)) report("announces no part")
      errors.push(...errorsOf(payload))
    }
    if (payload["hasNext"] !== (index < payloads.length - 1)) report(`hasNext is ${text(payload["hasNext"])}`)
    /** The entries of one of the lists, which is absent when it has none. */
    const entriesOf = (key: string): ReadonlyArray<{ readonly id: string; readonly [key: string]: Json }> => {
      const entries = payload[key]
      if (entries === undefined) return []
      if (!isList(entries) || entries.length === 0) report(`${key} is not a list with entries`)
      return (isList(entries) ? entries : []).flatMap((entry) => {
        if (isObject(entry) && typeof entry["id"] === "string") return [{ ...entry, id: entry["id"] }]
        report(`${key} has an entry without an id`)
        return []
      })
    }
    const openPart = (key: string): { part: Part; isOpen: boolean } | undefined => {
      const known = parts.get(key)
      if (known === undefined) report(`nothing has announced ${text(key)}`)
      else if (!known.isOpen) report(`${text(key)} was completed before`)
      return known?.isOpen === true ? known : undefined
    }

    const announced = entriesOf("pending")
    for (const notice of announced) {
      onlyHas(notice, ["id", "path", "label"], "pending")
      const { id: key, label, path } = notice
      if (parts.has(key)) report(`${text(key)} is announced twice`)
      else if (!isPath(path) || (label !== undefined && typeof label !== "string")) report(`${text(key)} has no valid path and label`)
      else parts.set(key, { part: { kind: "defer", path, ...(label === undefined ? {} : { label }) }, isOpen: true })
    }
    for (const entry of entriesOf("incremental")) {
      onlyHas(entry, ["id", "errors", ..."items" in entry ? ["items"] : ["data", "subPath"]], "incremental")
      const known = openPart(entry.id)
      if (known === undefined) continue
      if (!isList(entry["items"]) || entry["items"].length > 0) brought.add(entry.id)
      errors.push(...errorsOf(entry))
      const { data: fields, items, subPath = [] } = entry
      if (!isPath(subPath)) {
        report(`${text(entry.id)} has a subPath that is no path`)
        continue
      }
      const path = [...known.part.path, ...subPath]
      const target = valueAt(data, path)
      if (items !== undefined) {
        if (isList(items) && isList(target)) {
          known.part = { first: target.length, ...known.part }
          target.push(...structuredClone(items))
        } else report(`${text(entry.id)} has items, and ${text(path)} is not a list that they can be added to`)
      } else if (isList(valueAt(data, known.part.path))) report(`${text(entry.id)} has fields, and is for a list`)
      else if (!isObject(fields) || !isObject(target)) report(`${text(entry.id)} has no fields, or ${text(path)} is not an object that they can be added to`)
      else {
        for (const key of Object.keys(fields)) if (Object.hasOwn(target, key)) report(`${text([...path, key])} comes twice`)
        Object.assign(target, structuredClone(fields))
      }
    }
    // The place of a part can come in the payload that announces it.
    for (const { id: key } of announced) {
      const known = parts.get(key)
      if (known === undefined) continue
      const target = valueAt(data, known.part.path)
      if (isList(target)) known.part = { first: target.length, ...known.part, kind: "stream" }
      else if (!isObject(target)) report(`${text(key)} is for ${text(known.part.path)}, which is not an object or a list`)
    }
    for (const notice of entriesOf("completed")) {
      onlyHas(notice, ["id", "errors"], "completed")
      const known = openPart(notice.id)
      if (known === undefined) continue
      known.isOpen = false
      if ("errors" in notice) known.part = { ...known.part, errors: errorsOf(notice) }
      else if (!brought.has(notice.id)) known.part = { ...known.part, isEmpty: true }
    }
  }
  for (const [key, { isOpen }] of parts) if (isOpen) problems.push(`nothing has completed ${text(key)}`)
  return { merged: { data, errors, parts: [...parts.values()].map(({ part }) => part), start: isObject(first) ? first["data"] ?? null : null }, problems }
}

/** An error at one place, for a comparison. A fragment that is used with `@defer` and then again can give the same location more than once. */
const same = (error: ErrorPosition) => text([error.path, [...new Set(locationsOf(error))]])

/**
 * What is wrong with a response in parts, when it is known which errors and
 * resolvers are possible without any part. See `outcomeProblems` for the same
 * about a response that comes at once.
 *
 * - Every value is the one that is possible. It is null instead only where a
 *   reported error makes it so.
 * - Fields are only missing where a part with fields did not arrive, and items
 *   only at the end of a list whose stream failed.
 * - Each error is a possible one. It is only left out when its place did not
 *   arrive or is inside a null.
 * - A part only fails for an error below it that no null inside the part stops.
 * - The root fields of a mutation start in order, and each after everything
 *   below the one before, unless a part was announced there.
 *
 * It does not know the document. So it cannot say that a label, the place of a
 * part or the number of first items is not what the document asks for.
 * `partDifferences` finds that by comparing with another engine. And when a part with fields
 * failed, any field below its place may be missing. At the root that is all of
 * the data.
 */
export const incrementalProblems = ({ data, errors, parts }: Merged, outcome: Outcome, complete: Complete): ReadonlyArray<string> => {
  const found: Array<string> = []
  const failed = parts.filter((part) => part.errors !== undefined)
  const possible = new Map(complete.errors.map((error) => [same(error), error]))
  const reported = new Set([...errors, ...failed.flatMap((part) => part.errors ?? [])].map(same))
  for (const error of [...errors, ...failed.flatMap((part) => part.errors ?? [])]) if (!possible.has(same(error))) found.push(`errors: ${text(error)} is not possible`)
  const delivered = new Set(errors.map(same))
  if (delivered.size < errors.length) found.push(`errors: one place has two in ${text(errors)}`)

  const missing: Array<Path> = []
  const walk = (value: Json, whole: Json, path: Path): void => {
    if (value === null && whole !== null) {
      const isMade = complete.errors.some((error) => text(error.nulls) === text(path) && delivered.has(same(error)))
      if (!isMade) found.push(`data: no error makes ${text(path)} null`)
    } else if (isList(value) && isList(whole)) {
      for (const [index, item] of value.entries()) if (index < whole.length) walk(item, whole[index] ?? null, [...path, index])
      if (value.length > whole.length) found.push(`data: ${text(path)} has ${value.length} items instead of ${whole.length}`)
      if (value.length >= whole.length) return
      // Items that come together are lost together, so the one that failed is not always the first.
      for (let index = value.length; index < whole.length; index++) missing.push([...path, index])
      if (!failed.some((part) => part.kind === "stream" && text(part.path) === text(path))) found.push(`data: ${text(path)} has ${value.length} items of ${whole.length}`)
    } else if (isObject(value) && isObject(whole)) {
      for (const [key, item] of Object.entries(value)) {
        const expected = whole[key]
        if (expected === undefined) found.push(`data: ${text([...path, key])} is not selected`)
        else walk(item, expected, [...path, key])
      }
      for (const key of Object.keys(whole)) {
        if (Object.hasOwn(value, key)) continue
        missing.push([...path, key])
        if (!failed.some((part) => part.kind === "defer" && startsWith(path, part.path))) found.push(`data: ${text([...path, key])} is missing`)
      }
    } else if (text(value) !== text(whole)) found.push(`data: ${text(path)} is ${text(value)} instead of ${text(whole)}`)
  }
  walk(data, complete.data, [])

  const isPresent = (path: Path): boolean => valueAt(data, path) !== undefined
  const isInNull = (path: Path): boolean => path.some((_, index) => valueAt(data, path.slice(0, index)) === null)
  for (const error of errors) {
    const nulls = possible.get(same(error))?.nulls
    if (nulls !== undefined && valueAt(data, nulls) !== null && !isInNull(nulls)) found.push(`errors: ${text(error.path)} does not make ${text(nulls)} null`)
  }
  for (const error of complete.errors) if (isPresent(error.path ?? []) && !delivered.has(same(error))) found.push(`errors: ${text(error.path)} is missing`)

  for (const { errors: reasons = [], kind, path } of failed) {
    const isLost = missing.some((place) => startsWith(place, path) && (kind === "defer" || place.length === path.length + 1))
    if (!isLost) found.push(`parts: ${text(path)} failed, and nothing of it is missing`)
    for (const reason of reasons) {
      const { nulls = [] } = possible.get(same(reason)) ?? {}
      const around = missing.some((place) => startsWith(reason.path ?? [], place) && startsWith(place.slice(0, -1), nulls))
      if (!startsWith(reason.path ?? [], path) || !around) found.push(`parts: ${text(reason.path)} cannot make ${text(path)} fail`)
    }
  }

  const isMissing = (path: Path): boolean => missing.some((place) => startsWith(path, place))
  const isUnreported = (path: Path): boolean => !isMissing(path) && complete.errors.some((error) => text(error.path) === text(path) && !reported.has(same(error)))
  return [...found, ...callProblems(outcome, complete, isPresent, isUnreported), ...serialProblems(outcome, complete, (key) => parts.some((part) => part.path[0] === key))]
}

/**
 * What is wrong with the response to a document that may use the directives,
 * whether it comes in parts or at once.
 */
export const responseProblems = (id: string, outcome: Outcome, complete: Complete): ReadonlyArray<string> => {
  if (outcome.payloads !== undefined) {
    const { merged, problems } = mergePayloads(id, outcome.payloads)
    return [...problems, ...incrementalProblems(merged, outcome, complete)]
  }
  // As in `same`. It also happens when nothing is left for the part, so that all of it comes at once.
  const errors = outcome.errors.map(({ locations, ...error }) => ({
    ...error,
    ...(locations === undefined ? {} : { locations: locations.filter((one, index) => locations.findIndex(({ column, line }) => column === one.column && line === one.line) === index) })
  }))
  return outcomeProblems({ ...outcome, errors }, complete)
}

/** Where two first results differ. An engine may send more first items of a list, so only those that both have are compared. */
const startDifferences = (ours: Json, reference: Json, path: Path = []): ReadonlyArray<string> => {
  if (isList(ours) && isList(reference)) return ours.slice(0, reference.length).flatMap((item, index) => startDifferences(item, reference[index] ?? null, [...path, index]))
  if (!isObject(ours) || !isObject(reference)) return text(ours) === text(reference) ? [] : [`start: ${text(path)} is ${text(ours)} instead of ${text(reference)}`]
  return [...new Set([...Object.keys(ours), ...Object.keys(reference)])].flatMap((key) => {
    const [one, other] = [ours[key], reference[key]]
    if (one === undefined || other === undefined) return [`start: ${text([...path, key])} comes ${one === undefined ? "later" : "at once"}`]
    return startDifferences(one, other, [...path, key])
  })
}

/** Names a part by what has to be the same in both engines. */
const describe = ({ errors, kind, label, path }: Part): string => text([kind, path, label ?? null, errors === undefined ? "arrived" : "failed"])

/**
 * Describes how an engine divides a response differently than the reference,
 * when both act on the same directives. Each is right by itself when
 * `incrementalProblems` finds nothing. Five differences are allowed. A stream
 * that fails may have given any number of items before that. A part that fails
 * may have reported other errors than the first one. More items of a list
 * may come first, and a list that has all of them needs no stream. And when two parts need the same fields, the second one is
 * only announced if the part around it arrives before the first one does. This
 * is why an engine may have as many other parts at a place as are empty there.
 * The reference gives exactly as many first items as the document asks for.
 * What is inside items that only one of them has is not compared.
 *
 * It does not know the document, so it does not see an extra part without
 * fields that the document does not ask for, or fields that come with the wrong
 * one of two parts at a place. The contract tests have cases for these.
 *
 * It also reports two differences that are not a fault of the library. When two
 * parts share a field, an engine may send it with either of them. And GraphQL.js
 * 17.2.0 gives a fragment below such a field to the first part only, and loses it
 * when that one fails. The proposal collects the fields below each of them apart.
 * `divisionProblems` tells these from a real difference.
 */
export const partDifferences = (ours: Merged, reference: Merged): ReadonlyArray<string> => {
  const failedStreams = ours.parts.filter((part) => part.kind === "stream" && part.errors !== undefined)
  const isShared = (path: Path): boolean =>
    failedStreams.every((stream) => {
      const index = path[stream.path.length]
      const lengths = [ours, reference].map(({ data }) => valueAt(data, stream.path)).map((list) => isList(list) ? list.length : 0)
      return !startsWith(path, stream.path) || typeof index !== "number" || index < Math.min(...lengths)
    })
  const [left = [], right = []] = [ours, reference].map(({ parts }) => parts.filter(({ path }) => isShared(path)).toSorted((one, other) => describe(one).localeCompare(describe(other))))
  /** Whether the first of these has parts that the other one does not have. At one place it may have as many as are empty there. */
  const hasOthers = (parts: ReadonlyArray<Part>, others: ReadonlyArray<Part>): boolean => {
    const rest = others.map(describe)
    const extra = parts.filter((part) => {
      const index = rest.indexOf(describe(part))
      if (index !== -1) rest.splice(index, 1)
      return index === -1
    })
    return extra.some(({ errors, isEmpty, kind, path }) => {
      if (kind === "stream" && isEmpty) return false
      const isHere = (part: Part) => text(part.path) === text(path)
      return errors !== undefined || extra.filter(isHere).length > parts.filter((part) => isHere(part) && part.isEmpty).length
    })
  }
  if (hasOthers(left, right) || hasOthers(right, left)) return [`parts: ${left.map(describe).join(" ")} and ${right.map(describe).join(" ")}`]
  // A field of a part that comes at once, or the other way around, gives the same in the end. But its error then belongs to another place.
  const differences = ours.start === undefined || reference.start === undefined ? [] : startDifferences(ours.start, reference.start)
  if (differences.length > 0) return differences
  return ours.parts.flatMap(({ first = 0, path }) => {
    const { first: least = 0 } = reference.parts.find((part) => part.kind === "stream" && text(part.path) === text(path)) ?? {}
    return first < least ? [`parts: ${text(path)} has ${first} first items instead of ${least}`] : []
  })
}

/** Does the same for two whole responses, of which one can come at once. Then the other one may only have streams without items. */
export const responseDifferences = (id: string, ours: Outcome, reference: Outcome): ReadonlyArray<string> => {
  if (ours.payloads === undefined && reference.payloads === undefined) return []
  const read = ({ data = null, errors, payloads }: Outcome): Merged => payloads === undefined ? { data, errors, parts: [], start: data } : mergePayloads(id, payloads).merged
  const [one, other] = [read(ours), read(reference)]
  if ((ours.payloads === undefined || reference.payloads === undefined) && [...one.parts, ...other.parts].some(({ isEmpty, kind }) => kind !== "stream" || isEmpty !== true)) return ["only one of them gives parts"]
  return partDifferences(one, other)
}
