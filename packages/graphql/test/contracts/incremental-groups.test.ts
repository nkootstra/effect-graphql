import { Effect } from "effect"
import { expect, it } from "vitest"
import { randomFrom } from "../../../../test/conformance/generated.ts"
import { mergePayloads } from "../../../../test/conformance/incremental.ts"
import type { Json } from "../../../../test/conformance/outcome.ts"
import type { ItemsResult, LaterList, LaterObject, PartResult, Path } from "../../src/internal/delivery.ts"
import type { ResponseMap, ResponseValue } from "../../src/internal/execution.ts"
import { type FieldsTask, makeGroups, type Task } from "../../src/internal/groups.ts"
import type { DirectiveNode } from "../../src/internal/language/ast.ts"
import type { DeferUse } from "../../src/internal/operation.ts"

const directive: DirectiveNode = { name: "defer", arguments: [], offset: 0 }
const isAround = (outer: DeferUse, inner: DeferUse): boolean => inner.around !== undefined && (inner.around === outer || isAround(outer, inner.around))

/**
 * Makes up objects with uses of `@defer`, and fields that some of these share.
 * It then runs what the groups ask for, and ends it in any order. Some fields
 * bring an object that has more of this, or a list whose other items come
 * later. `share` of the tasks fail, and the request can do no more than `most`
 * things.
 */
const respond = (seed: number, { most = Number.POSITIVE_INFINITY, share = 0 } = {}) => {
  const random = randomFrom(seed)
  const below = (limit: number) => Math.floor(random() * limit)
  let uses = 0
  let work = 0
  /** Every field that can come later, with the uses that select it. */
  const fields: Array<{ readonly path: Path; readonly uses: ReadonlyArray<DeferUse> }> = []
  const lists: Array<{ readonly path: Path; readonly length: number }> = []
  const objects = new Map<FieldsTask<never>["selected"], ReadonlyArray<DeferUse>>()
  const makeObject = (path: Path, known: ReadonlyArray<DeferUse>, isLater = false): LaterObject => {
    const all = [...known]
    for (let more = below(3); more > 0; more--) {
      // What is in a part is also in the uses of that part.
      const around = all[below(all.length + (isLater ? 0 : 1))]
      all.push({ number: uses, label: `${uses++}`, directive, depth: path.filter((step) => typeof step === "string").length, ...(around === undefined ? {} : { around }) })
    }
    const later = Array.from({ length: below(4) }, (_, index) => {
      const chosen = all.filter(() => random() < 0.4)
      const outer = chosen.filter((use) => !chosen.some((other) => isAround(other, use)))
      const selected = [{ responseKey: `f${index}`, field: "f" }]
      objects.set(selected, all)
      return { part: { uses: outer }, selected }
    }).filter(({ part }) => part.uses.length > 0)
    for (const { part, selected: [field] } of later) fields.push({ path: [...path, field?.responseKey ?? ""], uses: part.uses })
    return { typeName: "T", value: undefined, path, later }
  }

  /** What a field or an item gives: a number, an object or a list, with what these leave for later. */
  const makeValue = (path: Path, known: ReadonlyArray<DeferUse>, isLater: boolean): readonly [value: ResponseValue, unfinished: PartResult<never>["unfinished"]] => {
    const kind = path.length < 4 ? random() : 1
    if (kind < 0.5) return [{}, { objects: [makeObject(path, known, isLater)], lists: [] }]
    const last = path.at(-1)
    // A plain item is its own index, which shows the order.
    if (kind > 0.8 || typeof last === "number") return [typeof last === "number" ? last : 1, { objects: [], lists: [] }]
    const length = 1 + below(5)
    const start = below(length)
    lists.push({ path, length })
    const list: LaterList<never> = { path, label: `l${uses++}`, start, length, together: 1 + below(2), complete: () => Effect.die(new Error("Nothing runs here")) }
    return [Array.from({ length: start }, (_, index) => index), { objects: [], lists: [list] }]
  }
  /** What is in an item waits only for that item, so none of the uses around its list count. */
  const makeItems = ({ path }: LaterList<never>, { length, start }: { readonly start: number; readonly length: number }): ItemsResult<never> => {
    const isLost = random() < share
    const made = Array.from({ length: isLost ? below(length) : length }, (_, offset) => makeValue([...path, start + offset], [], false))
    return {
      items: made.map(([value]) => value),
      errors: [],
      ...(isLost ? { failure: [{ message: "It failed", path: [...path, start + made.length] }] } : {}),
      unfinished: { objects: made.flatMap(([, { objects: more }]) => more), lists: [] }
    }
  }

  const canDo = () => ++work <= most
  const groups = makeGroups<never>({ canAnnounce: canDo, canShare: canDo })
  const root = makeObject([], [])
  const rootUses = [...objects.values()][0] ?? []
  const data = { a: {}, list: [{}, {}] }
  const payloads: Array<object> = []
  const started: Array<Task<never>> = []
  const all = new Set<Task<never>>()
  const send = (first?: ResponseMap) => {
    const update = groups.takeUpdate()
    const entries = Object.entries(update).filter(([, list]) => list.length > 0)
    if (first !== undefined || entries.length > 0) payloads.push({ ...(first === undefined ? {} : { data: first }), ...Object.fromEntries(entries), hasNext: groups.hasOpen() })
  }
  const hasBegun = groups.begin({ objects: [root, makeObject(["a"], rootUses), makeObject(["list", 0], rootUses), makeObject(["list", 1], rootUses)], lists: [] }, data)
  if (!hasBegun) return { payloads, fields, lists, hasBegun }
  send(data)
  const makeFields = ({ groups: needed, object: { path }, selected }: FieldsTask<never>): PartResult<never> => {
    const key = selected[0]?.responseKey ?? ""
    if (random() < share) return { data: null, errors: [{ message: "It failed", path: [...path, key] }], unfinished: { objects: [], lists: [] } }
    const given = [...needed].map(({ label }) => label)
    // An object has the uses that are in those of its field.
    const inherited = (objects.get(selected) ?? []).filter((use) => given.includes(use.label) || given.some((label) => {
      for (let around = use.around; around !== undefined; around = around.around) if (around.label === label) return true
      return false
    }))
    const [value, unfinished] = makeValue([...path, key], inherited, true)
    return { data: { [key]: value }, errors: [], unfinished }
  }
  while (groups.hasOpen()) {
    for (let task = groups.next(); task !== undefined; task = groups.next()) {
      if (all.has(task)) throw new Error("A task starts twice")
      all.add(task)
      started.push(task)
    }
    for (const task of groups.takeDropped()) if (started.includes(task)) started.splice(started.indexOf(task), 1)
    const [task] = started.splice(below(started.length), 1)
    if (task === undefined) throw new Error("Something is open, and nothing runs")
    const canGoOn = task.kind === "items" ? groups.finishItems(task, makeItems(task.list, task.group)) : groups.finish(task, makeFields(task))
    if (!canGoOn) groups.stop([{ message: "It is too much" }])
    // Others can be ready in the same turn.
    if (!canGoOn || random() < 0.7 || !groups.hasOpen()) send()
  }
  return { payloads, fields, lists, hasBegun }
}

const seeds = Array.from({ length: 2_000 }, (_, seed) => seed)
const has = (data: Json, path: Path): boolean => {
  let value: unknown = data
  for (const step of path) {
    if (typeof value !== "object" || value === null || !(step in value)) return false
    value = (value as Record<string | number, unknown>)[step]
  }
  return true
}

it.each([
  ["when all of them succeed", {}],
  ["when some of them fail", { share: 0.15 }],
  ["when the request may not do all of it", { most: 12 }]
])("the groups of a response follow the protocol in any order of events, and a field only misses when no part has it, %s", (_name, options) => {
  let shared = 0
  let streamed = 0
  for (const seed of seeds) {
    const { fields, hasBegun, lists, payloads } = respond(seed, options)
    if (!hasBegun || payloads.length < 2) continue
    const { merged: { data, parts }, problems } = mergePayloads(`${seed}`, payloads as unknown as ReadonlyArray<Json>)
    expect({ seed, problems }).toEqual({ seed, problems: [] })
    const hasFailed = new Map(parts.map(({ errors, label, path }) => [JSON.stringify([label, path]), errors !== undefined]))
    /** How the part of one use ended for an object, or undefined when it was never announced. */
    const endOf = ({ depth, label }: DeferUse, object: Path) => {
      const steps = object.flatMap((step, index) => typeof step === "string" ? [index] : [])
      return hasFailed.get(JSON.stringify([label, object.slice(0, steps[depth] ?? object.length)]))
    }
    const isLost = (use: DeferUse, object: Path): boolean => endOf(use, object) ?? (use.around !== undefined && isLost(use.around, object))
    const streams = new Map(parts.flatMap(({ errors, kind, path }) => kind === "stream" ? [[JSON.stringify(path), errors !== undefined]] : []))
    /** Whether the place is in an item that its list never got. */
    const isInLostItem = (path: Path) => path.some((step, index) => typeof step === "number" && streams.get(JSON.stringify(path.slice(0, index))) === true && !has(data, path.slice(0, index + 1)))
    for (const { length, path } of lists) {
      if (!has(data, path)) continue
      streamed++
      const isWhole = has(data, [...path, length - 1])
      const items = path.reduce<unknown>((value, step) => (value as Record<string | number, unknown>)[step], data) as ReadonlyArray<unknown>
      expect({ seed, path, misplaced: items.filter((item, index) => typeof item === "number" && item !== index) }).toEqual({ seed, path, misplaced: [] })
      expect({ seed, path, hasFailed: streams.get(JSON.stringify(path)) }).toEqual({ seed, path, hasFailed: !isWhole })
    }
    for (const { path, uses } of fields) {
      if (isInLostItem(path)) continue
      if (uses.length > 1) shared++
      const object = path.slice(0, -1)
      const found = { seed, path, isThere: has(data, path), hasArrived: uses.some((use) => endOf(use, object) === false), isLost: uses.every((use) => isLost(use, object)) }
      expect(found).toEqual({ ...found, hasArrived: found.isThere, isLost: !found.isThere })
    }
  }
  expect(shared).toBeGreaterThan(1_000)
  expect(streamed).toBeGreaterThan(500)
})

it("a result can leave more lists for later than a call can have arguments", () => {
  const length = 200_000
  const groups = makeGroups<never>({ canAnnounce: () => true, canShare: () => true })
  const lists = Array.from({ length }, (_, index): LaterList<never> => ({ path: ["all", index], start: 0, length: 1, together: 1, complete: () => Effect.die(new Error("Nothing runs here")) }))
  expect(groups.begin({ objects: [], lists }, { all: Array.from({ length }, () => []) })).toBe(true)
  expect(groups.takeUpdate().pending).toHaveLength(length)
})
