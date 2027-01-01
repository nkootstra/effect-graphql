/*
 * Completes a group of up to 50 items of a list in one step, instead of with an effect for each item and property.
 * A client may not see which of the two was used. These rules are for that, and they are in four places:
 *
 * - `propertiesOf` in plan.ts, once for each selection of an object type: every selection is `__typename` or a
 *   `Gql.property` whose type is a built-in scalar. A field with a resolver of its own is not, and neither is a plan
 *   that several types share. Neither the fields nor the fragments around them have a directive of
 *   the application whose arguments depend on the values of variables: a check comes before these properties.
 * - `leafPlaceOf` and `isBuiltIn` in scalars.ts: what a built-in scalar is. Its valid value is what was read, so the
 *   values of an item that were complete already can be read again from there. An enum has a name for its value instead.
 * - `itemPlaceOf` in execution.ts, for each list: the items are a built-in scalar or such an object with fewer than
 *   50 selections, and neither they nor their properties start on a new stack, which happens in a later turn.
 * - `whenFree` in execution.ts, for each group of objects: a permit is free and no resolver waits for one. Reading a
 *   property needs a permit too, so a group may not go before a resolver that came first.
 *
 * Everything else is completed one by one: also what is left of a group from the first item with a value that is wrong
 * or over the limit, without reading again what was read of that item. The contract tests do not hold all of these
 * rules, such as the one about a new stack. So after a change here, of a rule, or of the turns in execution.ts
 * (`takeTurn`, `release`), compare with the build before it: see compare-behavior in CONTRIBUTING.md.
 */
import type { PropertyPlan } from "./operation.ts"
import { emptyRecord } from "./record.ts"
import { encodedAtOnce, type LeafPlace } from "./scalars.ts"
import { workOfLeaf } from "./work.ts"

/** The items of a list from `start` on. */
export interface Group {
  readonly start: number
  readonly length: number
}

/** What reading a part of a value gave. */
type Read = { readonly value: unknown } | { readonly thrown: unknown }

/** Reads a part of a value, which can run code of the application, such as a getter. */
const readPart = (from: unknown, key: string | number): Read => {
  try {
    return { value: (from as Readonly<Record<string | number, unknown>>)[key] }
  } catch (thrown) {
    return { thrown }
  }
}
const valueOf = (read: Read): unknown => {
  if ("thrown" in read) throw read.thrown
  return read.value
}

type Leaf = null | string | number | boolean
/** A value that only the ordinary way can complete, because it is wrong or has to be reported. */
const unfit: unique symbol = Symbol("Unfit")

const completeLeaf = ({ isNullable, type }: LeafPlace, value: unknown): Leaf | typeof unfit => {
  if (value === null || value === undefined) return isNullable ? null : unfit
  const encoded = encodedAtOnce(type.encode(value))
  return encoded === undefined ? unfit : encoded as Leaf
}

/** The parts of an object that were read, in that order. A property can be selected with several keys, and is read for each. */
type Reads = ReadonlyArray<readonly [key: string, read: Read]>

/** What the resolvers of properties get instead of an object: each of these reads once more, and then the object itself. */
const replay = (object: unknown, reads: Reads): unknown => {
  const left = [...reads]
  return new Proxy({}, {
    get: (_, key) => {
      const at = left.findIndex(([known]) => known === key)
      const [again] = at === -1 ? [] : left.splice(at, 1)
      return valueOf(again === undefined ? readPart(object, key as string) : again[1])
    }
  })
}

/** What was read for the values that an item has so far. A valid value is what was read, and nothing reads the name of the type. */
const readsOf = (fields: PropertyPlan["fields"], item: Readonly<Record<string, Leaf>>): Reads =>
  fields.flatMap(({ key, responseKey }) => key === undefined || !(responseKey in item) ? [] : [[key, { value: item[responseKey] }] as const])

type ScannedItem = Leaf | Readonly<Record<string, Leaf>>
/** The first items of a group, up to one that needs the ordinary way. */
export interface Scanned {
  readonly items: ReadonlyArray<ScannedItem>
  readonly work: number
  /** Whether any of them is an object, and not null. */
  readonly hasObjects: boolean
  /** Gives the item after them, with what was read of it. Absent when the whole group is complete. */
  readonly readNext?: () => unknown
}

/** What the items of a list are. */
export type ItemPlace = LeafPlace | {
  readonly kind: "Object"
  /** The name of the object type. */
  readonly name: string
  readonly isNullable: boolean
  readonly properties: PropertyPlan
}

/**
 * Completes the items of a group in one step, in the order in which they are
 * completed one by one. It only reads, and stops at the first item with a value
 * that does not fit or for which not enough work is `left`. The ordinary way
 * goes on with that item: it reads the same values, and reports and counts them.
 */
export const scanGroup = (list: ReadonlyArray<unknown>, { length, start }: Group, place: ItemPlace, left: number): Scanned => {
  const items: Array<ScannedItem> = []
  let work = 0
  let hasObjects = false
  const stopAt = (item: Read): Scanned => ({ items, work, hasObjects, readNext: () => valueOf(item) })

  for (let index = start; index < start + length; index++) {
    let workOfItem = 0
    /** Whether there is enough work left. Written like the check of the limit itself, for a limit that is not a number. */
    const fits = (more: number) => left - work - (workOfItem += more) >= 0
    const read = readPart(list, index)
    if ("thrown" in read) return stopAt(read)
    const { value } = read
    if (place.kind === "Leaf" || value === null || value === undefined) {
      const leaf = place.kind === "Leaf" ? completeLeaf(place, value) : place.isNullable ? null : unfit
      if (leaf === unfit || (leaf !== null && !fits(workOfLeaf(leaf)))) return stopAt(read)
      items.push(leaf)
    } else {
      const { fields, unread, work: workOfFields } = place.properties
      if (!fits(hasObjects ? workOfFields : Math.max(unread(), workOfFields))) return stopAt(read)
      const item = emptyRecord<Leaf>()
      for (const field of fields) {
        if (field.key === undefined) {
          item[field.responseKey] = place.name
          continue
        }
        const part = readPart(value, field.key)
        const leaf = "thrown" in part ? unfit : completeLeaf(field, part.value)
        if (leaf === unfit || (leaf !== null && !fits(workOfLeaf(leaf)))) return stopAt({ value: replay(value, [...readsOf(fields, item), [field.key, part]]) })
        item[field.responseKey] = leaf
      }
      items.push(item)
      hasObjects = true
    }
    work += workOfItem
  }
  return { items, work, hasObjects }
}
