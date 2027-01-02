/**
 * Judges by itself how a response is divided, when two engines do it
 * differently. Both can be right: when two parts ask for the same field, it
 * comes with the one that is ready first. And GraphQL.js 17.2.0 loses a
 * fragment below such a field when the first of the two parts fails. So this
 * asks what the proposal wants for each `@defer` of the document apart.
 */
import { type Merged, mergePayloads, partDifferences } from "./incremental.ts"
import type { DeferUse, Explanation, Json, Outcome } from "./outcome.ts"

type Path = ReadonlyArray<string | number>

const text = (value: unknown): string => JSON.stringify(value)
const isObject = (value: unknown): value is { readonly [key: string]: Json } => typeof value === "object" && value !== null && !Array.isArray(value)

/** What came for a `@defer` that was announced. */
export interface Delivery {
  readonly path: Path
  readonly label?: string
  /** The fields that came with it, also those inside other ones. */
  readonly fields: ReadonlyArray<Path>
  readonly hasFailed: boolean
  /** The payload that completes it. */
  readonly end: number
}

const isPrefix = (path: Path, of: Path): boolean => path.every((step, index) => step === of[index])

/** Names what a part is and brings, but not when. */
const nameOf = ({ fields, hasFailed, label, path }: Delivery) => text([path, label ?? null, hasFailed ? "failed" : "arrived", fields.map(text).toSorted()])

const isEmpty = ({ fields, hasFailed }: Delivery): boolean => !hasFailed && fields.length === 0

/** The places of the fields and items inside a value. */
const placesIn = (value: Json, path: Path): ReadonlyArray<Path> => {
  const inside: ReadonlyArray<readonly [string | number, Json]> = Array.isArray(value) ? [...value.entries()] : isObject(value) ? Object.entries(value) : []
  return inside.flatMap(([step, item]) => [[...path, step], ...placesIn(item, [...path, step])])
}

/** An entry of `pending`, `incremental` or `completed`. */
interface Entry {
  readonly id: string
  readonly path: Path
  readonly label?: string
  readonly subPath?: Path
  readonly data?: Json
  readonly items?: ReadonlyArray<Json>
  readonly errors?: Json
}

/** Reads what each part brought, and in which payload each place arrived. `mergePayloads` has to find no problem in these. */
export const readDeliveries = (id: string, payloads: ReadonlyArray<Json>): { readonly parts: ReadonlyArray<Delivery>; readonly arrivals: ReadonlyMap<string, number> } => {
  const open = new Map<string, { readonly entry: Entry; readonly fields: Array<Path>; hasFailed: boolean; end: number }>()
  const arrivals = new Map<string, number>([[text([]), 0]])
  for (const [index, payload] of payloads.entries()) {
    const entriesOf = (key: string) => (isObject(payload) ? payload[key] ?? [] : []) as unknown as ReadonlyArray<Entry>
    const arrive = (places: ReadonlyArray<Path>) => {
      for (const place of places) arrivals.set(text(place), index)
    }
    if (index === 0 && isObject(payload)) arrive(placesIn(payload["data"] ?? null, []))
    for (const entry of entriesOf("pending")) open.set(entry.id, { entry, fields: [], hasFailed: false, end: index })
    for (const { data = null, id: key, items = [], subPath = [] } of entriesOf("incremental")) {
      const part = open.get(key)
      if (part === undefined) continue
      const { path } = part.entry
      const fields = placesIn(data, [...path, ...subPath])
      part.fields.push(...fields.filter((place) => typeof place.at(-1) === "string"))
      arrive(fields)
      for (const item of items) {
        let position = 0
        while (arrivals.has(text([...path, position]))) position++
        arrive([[...path, position], ...placesIn(item, [...path, position])])
      }
    }
    for (const { errors, id: key } of entriesOf("completed")) {
      const part = open.get(key)
      if (part !== undefined) Object.assign(part, { hasFailed: errors !== undefined, end: index })
    }
  }
  // Both have the parts in the order in which they are announced. Only the other one knows which of them are for a list.
  const kinds = mergePayloads(id, payloads).merged.parts.map(({ kind }) => kind)
  const parts = [...open.values()].map(({ end, entry: { label, path }, fields, hasFailed }) => ({ path, ...(label === undefined ? {} : { label }), fields, hasFailed, end }))
  return { arrivals, parts: parts.filter((_, index) => kinds[index] === "defer") }
}

const partsOf = (id: string, { payloads }: Outcome): ReadonlyArray<Delivery> => payloads === undefined ? [] : readDeliveries(id, payloads).parts

const namesOf = (id: string, outcome: Outcome): ReadonlyArray<string> => partsOf(id, outcome).map(nameOf)

/** Whether the parts of two responses for `@defer` are the same, also in the fields that each of them brings. `partDifferences` does not compare these fields. */
export const haveSameParts = (id: string, one: Outcome, other: Outcome): boolean => text(namesOf(id, one).toSorted()) === text(namesOf(id, other).toSorted())

/** One use of `@defer` for one object, and what was announced for it. */
interface Wanted {
  readonly use: number
  readonly offset: number
  readonly part: DeferUse["parts"][number]
  delivery?: Delivery
}

/**
 * What is wrong with how a response is divided, when `explanation` says what
 * each `@defer` asks for.
 *
 * - Each part that is announced belongs to a use of `@defer` with its label, for
 *   the object at its place. It brings only fields that this use asks for, and
 *   it fails only if that use fails.
 * - A part is only left out when all its fields are there once the part around
 *   it has arrived. Nothing is left to wait for then.
 * - The streams and the first result are those of GraphQL.js for the document
 *   with its fragments in place.
 *
 * Apart from the others, a `@defer` can be a little different: a field that no
 * other part shares is a part of its own, and can fail alone. So as many parts
 * with the same label and place may fail as GraphQL.js has for the whole
 * document, in `theirs`, whatever they bring before that.
 *
 * It needs a response in which `responseProblems` finds nothing. It does not
 * judge parts that bring nothing, or the order in which parts are announced and
 * completed.
 */
export const divisionProblems = (id: string, { data = null, errors, payloads }: Outcome, { inPlace, uses }: Explanation, theirs: Outcome): ReadonlyArray<string> => {
  const found: Array<string> = []
  const { arrivals, parts } = payloads === undefined ? { arrivals: new Map([[], ...placesIn(data, [])].map((place) => [text(place), 0])), parts: [] } : readDeliveries(id, payloads)
  const wanted = uses.flatMap(({ offset, parts: each }, use) => each.map((part): Wanted => ({ use, offset, part })))

  const theirParts = partsOf(id, theirs)
  /** Whether a part may fail although its use does not fail alone, because one fails with GraphQL.js for the whole document. */
  const isExcused = (delivery: Delivery): boolean => {
    const isBeside = (label: string | undefined, path: Path) => label === delivery.label && text(path) === text(delivery.path)
    const failedOf = (all: ReadonlyArray<Delivery>) => all.filter(({ hasFailed, label, path }) => hasFailed && isBeside(label, path))
    const alone = wanted.filter(({ part: { hasFailed, path }, use }) => hasFailed && isBeside(uses[use]?.label, path))
    // Those that fail alone have a use. Any of the others can be the one that GraphQL.js has, but not more of them than it has.
    return failedOf(parts).indexOf(delivery) < failedOf(theirParts).length - alone.length
  }
  const excused = new Set(parts.filter((part) => part.hasFailed && isExcused(part)))
  const fits = (delivery: Delivery, { part, use }: Wanted): boolean => {
    const { fields, hasFailed, label, path } = delivery
    if (text(path) !== text(part.path) || label !== uses[use]?.label) return false
    const allowed = new Set(part.fields.map(text))
    return excused.has(delivery) || (hasFailed === part.hasFailed && (hasFailed || fields.every((field) => allowed.has(text(field)))))
  }
  /** Whether a use has no part, but a copy of it has. With its fragments in place, a document has a directive twice that counts once. */
  const isSpare = ({ delivery, offset, part: { path } }: Wanted): boolean =>
    delivery === undefined && wanted.some((other) => other.delivery !== undefined && other.offset === offset && text(other.part.path) === text(path))
  /** Finds a use of its own for a part, and moves those of other parts when that is needed. */
  const assign = (delivery: Delivery, tried = new Set<Wanted>()): boolean => {
    for (const one of wanted) {
      if (tried.has(one) || !fits(delivery, one)) continue
      tried.add(one)
      if (one.delivery !== undefined && !assign(one.delivery, tried)) continue
      one.delivery = delivery
      return true
    }
    return false
  }
  /** The payload after which nothing holds back what a use asks for at a place, or undefined when the place did not arrive. */
  const readyAt = (use: number, path: Path): number | undefined => {
    const own = arrivals.get(text(path))
    const around = uses[use]?.around
    if (own === undefined || around === undefined) return own
    const outer = wanted.find((one) => one.use === around && isPrefix(one.part.path, path))
    if (outer?.delivery?.hasFailed === true) return undefined
    // One that asks for nothing by itself is never announced, and then the next one around it counts.
    const before = outer?.delivery?.end ?? readyAt(around, outer?.part.path ?? path)
    return before === undefined ? undefined : Math.max(own, before, ...(outer?.part.fields ?? []).map((field) => arrivals.get(text(field)) ?? 0))
  }
  /** Whether a use should have had a part. */
  const isMissing = (one: Wanted): boolean => {
    const { delivery, part: { fields, hasFailed, path }, use } = one
    const ready = delivery === undefined && !isSpare(one) ? readyAt(use, path) : undefined
    if (ready === undefined) return false
    return hasFailed || fields.some((field) => (arrivals.get(text(field)) ?? Number.POSITIVE_INFINITY) > ready)
  }

  for (const delivery of parts.filter((part) => !isEmpty(part))) {
    if (!assign(delivery)) found.push(`parts: no @defer asks for ${text([delivery.path, delivery.label ?? null, delivery.hasFailed ? "failed" : "arrived", delivery.fields])}`)
  }
  // One that brings nothing can be for any use, because another part had its fields. So it is for one that misses a part.
  for (const delivery of parts.filter(isEmpty)) {
    const one = wanted.find((each) => fits(delivery, each) && isMissing(each))
    if (one !== undefined) one.delivery = delivery
  }
  // Two uses can ask for the same, or be copies of one. Then the one that has to wait for it gets the part.
  for (const one of wanted.filter(isMissing)) {
    for (const other of wanted) {
      const { delivery } = other
      if (!isMissing(one) || delivery === undefined || !fits(delivery, one)) continue
      const before = wanted.filter(isMissing).length
      one.delivery = delivery
      delete other.delivery
      if (wanted.filter(isMissing).length < before) continue
      other.delivery = delivery
      delete one.delivery
    }
  }
  for (const one of wanted) if (isMissing(one)) found.push(`parts: the @defer at ${one.offset} is not announced for ${text(one.part.path)}`)

  const streamsOf = (outcome: Pick<Outcome, "data" | "errors" | "payloads">): Merged => {
    if (outcome.payloads === undefined) return { data: outcome.data ?? null, errors: outcome.errors, parts: [], start: outcome.data ?? null }
    const { merged } = mergePayloads(id, outcome.payloads)
    return { ...merged, parts: merged.parts.filter(({ kind }) => kind === "stream") }
  }
  return [...found, ...partDifferences(streamsOf({ data, errors, ...(payloads === undefined ? {} : { payloads }) }), streamsOf(inPlace))]
}
