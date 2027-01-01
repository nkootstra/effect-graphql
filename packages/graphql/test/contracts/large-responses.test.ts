import { describe, expect, it, vi } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, References, Result, Schema } from "effect"
import * as Gql from "../../src/index.ts"
import type { SelectionNode, SelectionSetNode } from "../../src/internal/language/ast.ts"
import { definition } from "../../src/internal/definition.ts"
import { parseDocument } from "../../src/internal/language/parser.ts"
import { makeLocator } from "../../src/internal/language/source.ts"
import type { Selection } from "../../src/internal/operation.ts"
import { planOperation } from "../../src/internal/plan.ts"

const limits = { bytes: 10_000_000, tokens: 1_000_000, depth: 64, errors: 100, selections: 10_000 }

/**
 * A short document that asks for much work: `same` selections, and on each of
 * `levels` levels a few more for only one of the two types in the list. So each
 * combination of types around an object is planned on its own.
 */
const combinationsOfTypes = (levels: number, same: number, innermost = "__typename ".repeat(same), each = "", ofOneType = "__typename") => {
  let selections = innermost
  for (let level = 0; level < levels; level++) selections = `${each} both { ${selections} } ... on A { ${"both { ".repeat(level + 1)} ${ofOneType} ${"} ".repeat(level + 1)} }`
  return `{ both { ${selections} } }`
}

const Sized = Gql.interface("Sized", { size: Gql.signature({ output: Gql.Int }) })
const size = Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) })
const Item = Gql.object("Item", Schema.Struct({}), { size }, { implements: [Sized] })
const Other = Gql.object("Other", Schema.Struct({}), { size }, { implements: [Sized] })

const fields = (count: number) => Array.from({ length: count }, (_, index) => `k${index}: size`).join(" ")

/** The interface has a list with an object of each of its two types, and these have that list again. */
const declare = (onResolve: () => void = () => {}) => {
  const Both: Gql.InterfaceType<"Both"> = Gql.interface("Both", () => ({ both: Gql.signature({ output: Gql.list(Both) }), near: Gql.signature({ output: Near }) }))
  const Near: Gql.ObjectType<object, never> = Gql.object("Near", Schema.Struct({}), () => ({ both }))
  const near = Gql.field({ output: Near, resolve: () => Effect.succeed({}) })
  const [A, B] = ["A", "B"].map((name): Gql.ObjectType<object, never, "Both"> => Gql.object(name, Schema.Struct({}), () => ({ both, near }), { implements: [Both] }))
  const both: Gql.Field<unknown, never> = Gql.field({
    output: Gql.list(Both),
    resolve: () => Effect.sync(() => {
      onResolve()
      return A === undefined || B === undefined ? null : [Gql.as(A, {}), Gql.as(B, {})]
    })
  })
  const sized = Gql.field({ output: Gql.list(Sized), resolve: () => Effect.sync(() => Array.from({ length: 5_000 }, () => Gql.as(Item, {}))) })
  return Gql.schema({ query: { both, one: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }), sized }, types: A === undefined || B === undefined ? [] : [A, B, Item, Other] })
}

/** Plans an operation, and counts what that reads of the document. */
const planCounted = Effect.fn(function*(document: string) {
  const { directives, types } = (yield* Gql.compile(declare()))[definition]
  const parsed = parseDocument(document, limits)
  if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
  const [operation] = parsed.success.operations
  if (operation === undefined) throw new Error("There is no operation")
  let written = 0
  let reads = 0
  const counted = (node: SelectionSetNode): SelectionSetNode => {
    const selections = node.selections.map((selection): SelectionNode =>
      selection.kind === "FragmentSpread" || selection.selectionSet === undefined ? selection : { ...selection, selectionSet: counted(selection.selectionSet) })
    written += selections.length
    return { ...node, get selections() {
      reads += selections.length
      return selections
    } }
  }
  const fragments = new Map(parsed.success.fragments.map((fragment) => [fragment.name, { ...fragment, selectionSet: counted(fragment.selectionSet) }]))
  const { bind } = planOperation({ ...operation, selectionSet: counted(operation.selectionSet) }, fragments, { directives, types }, makeLocator(document))
  return { planned: bind(new Map(), { left: 0 }), readsSoFar: () => reads, written }
})

/** The same for a response in which every list has both types. */
const readsOf = Effect.fn(function*(document: string) {
  const { planned, readsSoFar, written } = yield* planCounted(document)
  let objects = 1
  const visit = (selections: ReadonlyArray<Selection>): void => {
    for (const { selections: below } of selections) {
      if (below === undefined) continue
      objects += 2
      visit(below("A"))
      visit(below("B"))
    }
  }
  visit(planned)
  // Looking for conditions reads each selection once, which is not for an object.
  return { objects, reads: readsSoFar() - written, written }
})

// Effect lets other fibers go first after a number of steps. Tests with this let that happen after each step in turn.
const steps = (count: number) => Effect.forEach(Array.from({ length: count }), () => Effect.void, { discard: true })
const endsWithin = Effect.fn(function*<A, E>(turns: number, effect: Effect.Effect<A, E>) {
  const fiber = yield* Effect.forkChild(effect)
  for (let turn = 0; turn < turns && fiber.pollUnsafe() === undefined; turn++) yield* Effect.yieldNow
  return fiber.pollUnsafe()
})

const listOfOnes = (length: number, before: Effect.Effect<void>) => Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.as(before, Array.from({ length }, () => 1)) })

describe("a small document with a large response", () => {
  it.effect.each([[2, 100], [4, 100], [6, 100], [6, 1_000]] as const)("reads at most all selections for each object: %i levels, %i selections", ([levels, same]) =>
    Effect.gen(function*() {
      const { objects, reads, written } = yield* readsOf(combinationsOfTypes(levels, same))
      expect(reads).toBeGreaterThan(written)
      expect(reads).toBeLessThanOrEqual(objects * written)
    }))

  it.effect("reads each selection set once for a type when all objects select the same", () =>
    Effect.gen(function*() {
      const { objects, reads } = yield* readsOf(`{ ${"both { ".repeat(6)} __typename ${"} ".repeat(6)} }`)
      expect(objects).toBe(1 + 2 + 4 + 8 + 16 + 32 + 64)
      expect(reads).toBe(1 + 6 * 2)
    }))

  it.effect.each([
    ["of the objects themselves", "both { __typename } ".repeat(2_000), "__typename"],
    ["of an object below them", `near { ${"both { __typename } ".repeat(2_000)} }`, "near { __typename }"]
  ] as const)("keeps at most 50,000 selections for a request, and plans what it dropped again: %s", ([, innermost, ofOneType]) =>
    Effect.gen(function*() {
      const levels = 7
      const { planned } = yield* planCounted(combinationsOfTypes(levels, 0, innermost, "", ofOneType))
      const last: Array<{ readonly list: Selection; readonly type: string }> = []
      const visit = (selections: ReadonlyArray<Selection>, level: number): void => {
        const list = selections.find(({ responseKey }) => responseKey === "both")
        for (const type of ["A", "B"]) {
          const below = list?.selections?.(type) ?? []
          if (level < levels) visit(below, level + 1)
          else if (list !== undefined) {
            const near = below.find(({ field }) => field === "near")
            near?.selections?.("Near")
            last.push(near === undefined ? { list, type } : { list: near, type: "Near" })
          }
        }
      }
      visit(planned, 0)
      expect(last).toHaveLength(256)
      // Two types around the same selections share a plan.
      const plansOf = (lists: typeof last) => new Set(lists.map(({ list, type }) => list.selections?.(type))).size
      const kept = last.filter(({ list, type }) => list.unread?.(type) === 0)
      expect(kept.length).toBeGreaterThan(12)
      expect(plansOf(kept)).toBeLessThanOrEqual(25)
      for (const { list, type } of last) expect(list.selections?.(type).map(({ responseKey }) => responseKey)).toContain("both")
      const keptAgain = last.filter(({ list, type }) => list.unread?.(type) === 0)
      expect(keptAgain.length).toBeGreaterThan(12)
      expect(plansOf(keptAgain)).toBeLessThanOrEqual(25)
    }), 30_000)

  it.effect.each([
    ["one long list below", combinationsOfTypes(7, 0, "both { __typename } ".repeat(2_000)), [8]],
    ["a fragment at every depth", `${combinationsOfTypes(7, 0, "...Many", "...Many")} fragment Many on Both { ${"both { __typename } ".repeat(2_000)} }`, [7, 8]]
  ] as const)("lets few objects use long selections at once while resolvers wait, and finishes all of them: %s", ([, document, depths]) =>
    Effect.gen(function*() {
      const pending = new Map<number, number>()
      const most = new Map<number, number>()
      const waits = Effect.fnUntraced(function*(depth: number) {
        const now = (pending.get(depth) ?? 0) + 1
        pending.set(depth, now)
        most.set(depth, Math.max(most.get(depth) ?? 0, now))
        for (let turn = 0; turn < 300; turn++) yield* Effect.yieldNow
        pending.set(depth, (pending.get(depth) ?? 0) - 1)
      })
      const Both: Gql.InterfaceType<"Both"> = Gql.interface("Both", () => ({ both: Gql.signature({ output: Gql.list(Both) }) }))
      const Level = Schema.Struct({ depth: Schema.Number })
      const [A, B] = ["A", "B"].map((name): Gql.ObjectType<{ readonly depth: number }, never, "Both"> => Gql.object(name, Level, () => ({ both: below }), { implements: [Both] }))
      const listAt = (depth: number) => A === undefined || B === undefined ? null : [Gql.as(A, { depth }), Gql.as(B, { depth })]
      const below: Gql.Field<{ readonly depth: number }, never> = Gql.field({ output: Gql.list(Both), resolve: ({ depth }: { readonly depth: number }) => Effect.as(waits(depth), listAt(depth + 1)) })
      const both = Gql.field({ output: Gql.list(Both), resolve: () => Effect.sync(() => listAt(1)) })
      const schema = yield* Gql.compile(Gql.schema({ query: { both }, types: A === undefined || B === undefined ? [] : [A, B] }), { concurrency: 10_000, limits: { selections: 100_000, work: Number.MAX_SAFE_INTEGER } })
      const { data, errors } = yield* Gql.execute(schema, { document })
      expect(errors).toBeUndefined()
      expect(JSON.stringify(data).match(/"__typename"/g)?.length).toBeGreaterThan(256)
      // Each of these objects has its own plan, which counts for 2,000 of the 50,000 or more.
      for (const depth of depths) {
        expect(most.get(depth)).toBeGreaterThan(4)
        expect(most.get(depth)).toBeLessThanOrEqual(25)
      }
    }), 30_000)


  it.effect("goes on with what waits for room after an interruption at any step", () =>
    Effect.gen(function*() {
      const stuck: Array<number> = []
      const { planned } = yield* planCounted(combinationsOfTypes(4, 0, "both { __typename } ".repeat(20_000)))
      const visit = (list: Selection, level: number): ReadonlyArray<readonly [Selection, string]> =>
        ["A", "B"].flatMap((type) => level === 0 ? [[list, type] as const] : (list.selections?.(type) ?? []).filter(({ responseKey }) => responseKey === "both").flatMap((below) => visit(below, level - 1)))
      const all = planned.flatMap((list) => visit(list, 4))
      for (let turns = 0; turns < 30; turns++) {
        const work = Effect.repeat(Effect.yieldNow, { times: 3 })
        const start = ([list, type]: readonly [Selection, string]) => Effect.forkChild(list.using?.(type, work) ?? work)
        const interrupted = yield* Effect.forEach(all.filter((_, index) => index % 2 === 0), start)
        const others = yield* Effect.forEach(all.filter((_, index) => index % 2 === 1), start)
        // Some of the same plans again, so that some wait for one that others leave.
        const again = yield* Effect.forEach(all.filter((_, index) => index % 4 > 1), start)
        for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow
        yield* Fiber.interruptAll(interrupted)
        for (let turn = 0; turn < 500; turn++) yield* Effect.yieldNow
        if ([...others, ...again].some((fiber) => fiber.pollUnsafe() === undefined)) stuck.push(turns)
      }
      expect(stuck).toEqual([])
    }), 30_000)

  it.effect("keeps a plan as long as an object uses it, and shares it with others", () =>
    Effect.gen(function*() {
      const { planned: [root], readsSoFar } = yield* planCounted(`{ both { ${"both { __typename } ".repeat(30_000)} } }`)
      const done = yield* Deferred.make<void>()
      const object = yield* Effect.forkChild(root?.using?.("A", Effect.andThen(Effect.sync(() => root.selections?.("A")), Deferred.await(done))) ?? Effect.void)
      yield* Effect.yieldNow
      // Together these are too large to keep.
      root?.selections?.("B")
      const reads = readsSoFar()
      expect(root?.unread?.("A")).toBe(0)
      expect(root?.selections?.("A")).toHaveLength(1)
      expect(readsSoFar()).toBe(reads)
      yield* Deferred.succeed(done, undefined)
      yield* Fiber.join(object)
      expect(root?.unread?.("A")).toBe(30_000)
    }))

  it.effect("makes room for a plan that is larger than all that fits", () =>
    Effect.gen(function*() {
      const { planned: [root] } = yield* planCounted(`{ both { ${"both { __typename } ".repeat(60_000)} } }`)
      const objects = yield* Effect.forEach(["A", "B"], (type) => Effect.forkChild(root?.using?.(type, Effect.yieldNow) ?? Effect.void))
      for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow
      expect(objects.map((fiber) => fiber.pollUnsafe())).toEqual([Exit.void, Exit.void])
    }))

  it.effect("does not let an object wait for one above it that has the same selections", () =>
    Effect.gen(function*() {
      const { planned: [root] } = yield* planCounted(`{ both { ... on A { ...F } ... on B { both { ...F } } } } fragment F on Both { both { ${"both { __typename } ".repeat(30_000)} } }`)
      const [above] = root?.selections?.("A") ?? []
      const [between] = root?.selections?.("B") ?? []
      const [deeper] = between?.selections?.("A") ?? []
      expect([deeper?.most?.(), above?.most?.()]).toEqual([30_000, 30_000])
      const done = yield* Deferred.make<void>()
      const first = yield* Effect.forkChild(deeper?.using?.("A", Deferred.await(done)) ?? Effect.void)
      yield* Effect.yieldNow
      // The one above plans what is below it, and that is as deep as the first one.
      const planAndUse = Effect.suspend(() => above?.selections?.("A")[0]?.using?.("A", Effect.yieldNow) ?? Effect.die("There is nothing below"))
      const second = yield* Effect.forkChild(above?.using?.("A", planAndUse) ?? Effect.void)
      yield* Effect.yieldNow
      yield* Deferred.succeed(done, undefined)
      for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow
      expect([first, second].map((fiber) => fiber.pollUnsafe())).toEqual([Exit.void, Exit.void])
    }))

  it.effect("counts a fragment once for a plan, however often it is spread", () =>
    Effect.gen(function*() {
      const depth = 40
      const chain = Array.from({ length: depth }, (_, index) => `fragment F${index + 1} on Both { ...F${index} ... on Both { ...F${index} ...F${index} } }`).join(" ")
      const { planned: [root], readsSoFar } = yield* planCounted(`{ both { ...F${depth} } both { ...F${depth} __typename } } fragment F0 on Both { __typename } ${chain}`)
      const before = readsSoFar()
      // Four selections and an inline fragment in each of the chain, one in the last, and three in the query.
      expect(root?.most?.()).toBe(depth * 4 + 1 + 3)
      expect(root?.unread?.("A")).toBe(depth * 4 + 1 + 3)
      expect(readsSoFar() - before).toBeLessThan(1_000)
    }))

  it.effect("reads at most all selections for each object when it goes round more plans than it keeps", () =>
    Effect.gen(function*() {
      const levels = 5
      const { planned, readsSoFar, written } = yield* planCounted(combinationsOfTypes(levels, 0, "both { __typename } ".repeat(2_000)))
      const listsBelow = (list: Selection, level: number): ReadonlyArray<Selection> =>
        level === 0 ? [list] : ["A", "B"].flatMap((type) => (list.selections?.(type) ?? []).filter(({ responseKey }) => responseKey === "both").flatMap((below) => listsBelow(below, level - 1)))
      const lists = planned.flatMap((list) => listsBelow(list, levels))
      const before = readsSoFar()
      const rounds = 5
      for (let round = 0; round < rounds; round++) for (const list of lists) for (const type of ["A", "B"]) list.selections?.(type)
      const objects = rounds * lists.length * 2
      expect(objects).toBe(320)
      expect(readsSoFar() - before).toBeGreaterThan(64 * written / 2)
      expect(readsSoFar() - before).toBeLessThanOrEqual(objects * written)
    }))

  it.effect("keeps the last plan, also when it is larger than all that a request keeps", () =>
    Effect.gen(function*() {
      const { planned: [root], readsSoFar, written } = yield* planCounted(`{ both { ${"both { __typename } ".repeat(60_000)} } }`)
      // Both types have the same selections below them, so these share one plan.
      const [ofA, ofB] = ["A", "B"].map((type) => root?.selections?.(type)[0])
      expect(ofA?.selections?.("A")).toHaveLength(1)
      const reads = readsSoFar()
      expect(reads).toBeLessThanOrEqual(3 * written)
      expect(ofB?.selections?.("A")).toHaveLength(1)
      expect(readsSoFar()).toBe(reads)
    }))

  it.effect("keeps no list of the fields of each plan, and reads them again for the first error", () =>
    Effect.gen(function*() {
      const { planned: [root], readsSoFar } = yield* planCounted("{ both { __typename a: __typename __typename } }")
      const [first, other] = root?.selections?.("A") ?? []
      const before = readsSoFar()
      expect(first?.locations?.map(({ column }) => column)).toEqual([10, 35])
      expect(readsSoFar()).toBe(before + 3)
      expect(first?.locations).toHaveLength(2)
      expect(other?.locations?.map(({ column }) => column)).toEqual([21])
      expect(readsSoFar()).toBe(before + 3)
    }))

  it.effect.each([
    ["selections that differ for each combination of types", combinationsOfTypes(6, 1_000)],
    ["many objects with few selections", `{ ${"both { ".repeat(11)} __typename ${"} ".repeat(11)} }`]
  ] as const)("lets other requests go first, and stops when it is interrupted: %s", ([, document]) =>
    Effect.gen(function*() {
      let resolved = 0
      const schema = yield* Gql.compile(declare(() => {
        resolved++
      }), { limits: { work: Number.MAX_SAFE_INTEGER } })
      yield* Gql.execute(schema, { document })
      const all = resolved
      resolved = 0

      const large = yield* Effect.forkChild(Gql.execute(schema, { document }))
      yield* Effect.yieldNow
      expect(resolved).toBeGreaterThan(0)
      expect(yield* Gql.execute(schema, { document: "{ one }" })).toEqual({ data: { one: 1 } })
      expect(large.pollUnsafe()).toBeUndefined()
      expect(resolved).toBeLessThan(all / 2)

      yield* Fiber.interrupt(large)
      const atInterruption = resolved
      for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow
      expect(resolved).toBe(atInterruption)
      expect(resolved).toBeLessThan(all / 2)
    }))

  it.effect("is refused before it runs, or stopped when its lists are longer than expected", () =>
    Effect.gen(function*() {
      const document = combinationsOfTypes(11, 8_000)
      expect(document.length).toBeLessThan(131_072)
      let resolved = 0
      const count = () => {
        resolved++
      }
      const { data, errors } = yield* Gql.execute(yield* Gql.compile(declare(count)), { document })
      expect([data, errors?.[0]?.message, resolved]).toEqual([undefined, "The operation can need more work than the limit of 100000, if each list has 10 items", 0])

      const expectsOneItem = yield* Gql.compile(declare(count), { limits: { listSize: 1 } })
      const stopped = yield* Gql.execute(expectsOneItem, { document })
      expect(stopped).toEqual({ errors: [{ message: "The operation was stopped, because it needs more work than the limit of 100000" }], data: null })
      // Every object at the end reads the 8,000 selections, and there are 4,096 of these objects.
      expect(resolved).toBeLessThan(200)
    }))

  it.effect("finishes the objects of a list before it starts many more, so that they are not all in memory", () =>
    Effect.gen(function*() {
      const length = 30
      let started = 0
      let ended = 0
      let most = 0
      const Tag = Gql.object("Tag", Schema.Struct({}), { last: Gql.field({ output: Gql.Int, resolve: () => Effect.sync(() => ++ended) }) })
      const Book = Gql.object("Book", Schema.Struct({}), {
        first: Gql.field({ output: Gql.Int, resolve: () => Effect.sync(() => {
          started++
          most = Math.max(most, started - ended / length)
          return started
        }) }),
        tags: Gql.field({ output: Gql.list(Tag), resolve: () => Effect.succeed(Array.from({ length }, () => ({}))) })
      })
      const books = Gql.field({ output: Gql.list(Book), resolve: () => Effect.succeed(Array.from({ length: 1_000 }, () => ({}))) })
      const schema = yield* Gql.compile(Gql.schema({ query: { books } }))
      yield* Gql.execute(schema, { document: "{ books { first tags { last } } }" })
      expect([started, ended]).toEqual([1_000, 1_000 * length])
      expect(most).toBeLessThanOrEqual(100)
    }))

  it.effect("waits for turns again after a time without work", () =>
    Effect.gen(function*() {
      const ones = Array.from({ length: 3_000 }, () => 1)
      const field = (turns: number) => Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.as(Effect.repeat(Effect.yieldNow, { times: turns }), ones) })
      const schema = yield* Gql.compile(Gql.schema({ query: { first: field(0), later: field(50) } }))
      expect(yield* Gql.execute(schema, { document: "{ first later }" })).toEqual({ data: { first: ones, later: ones } })
    }))

  it.effect("wakes what starts to wait just when nothing else does", () =>
    Effect.gen(function*() {
      const stuck: Array<number> = []
      for (let before = 0; before < 100; before++) {
        const schema = yield* Gql.compile(Gql.schema({ query: { first: listOfOnes(1_000, Effect.void), later: listOfOnes(10, steps(before)) } }))
        const exit = yield* endsWithin(500, Gql.execute(schema, { document: "{ first later }" }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 64)))
        if (exit === undefined || Exit.isFailure(exit)) stuck.push(before)
      }
      expect(stuck).toEqual([])
    }))

  it.effect("wakes what waits after an interruption at any step", () =>
    Effect.gen(function*() {
      const stuck: Array<readonly [inList: number, before: number, operations: number]> = []
      for (const inList of [1, 2]) {
        for (let before = 0; before < 2; before++) {
          for (const operations of [3, 4, 5, 6]) {
            const breaking = yield* Deferred.make<void>()
            const Part = Gql.object("Part", Schema.Struct({}), {
              list: listOfOnes(10, steps(inList)),
              broken: Gql.field({ output: Gql.nonNull(Gql.Int), resolve: () => Effect.andThen(steps(before), Effect.as(Deferred.succeed(breaking, undefined), 1.5)) })
            })
            const part = Gql.field({ output: Part, resolve: () => Effect.succeed({}) })
            // Starts to wait just after `broken` has ended the list. Many turns would do too, but take seconds when other processes use the CPU.
            const later = listOfOnes(10, Effect.andThen(Deferred.await(breaking), Effect.repeat(Effect.yieldNow, { times: 2 })))
            const schema = yield* Gql.compile(Gql.schema({ query: { first: listOfOnes(1_000, Effect.void), part, later } }))
            const exit = yield* endsWithin(1_000, Gql.execute(schema, { document: "{ first part { list broken } later }" }).pipe(Effect.provideService(References.MaxOpsBeforeYield, operations)))
            if (exit === undefined || Exit.isFailure(exit)) stuck.push([inList, before, operations])
          }
        }
      }
      expect(stuck).toEqual([])
    }))

  it.effect("goes on when what waited first is no longer needed", () =>
    Effect.gen(function*() {
      const length = 3_000
      const ones = Array.from({ length }, () => 1)
      const query = {
        broken: Gql.field({ output: Gql.list(Gql.nonNull(Gql.Int)), resolve: () => Effect.succeed([1.5, ...ones]) }),
        whole: Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed(ones) })
      }
      const schema = yield* Gql.compile(Gql.schema({ query }))
      const { data, errors } = yield* Gql.execute(schema, { document: "{ broken whole }" })
      expect(data).toEqual({ broken: null, whole: ones })
      expect(errors).toHaveLength(1)
    }))

  it.effect("copies a long list only a few times", () =>
    Effect.gen(function*() {
      const length = 10_000
      const numbers = Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed(Array.from({ length }, (_, index) => index)) })
      const schema = yield* Gql.compile(Gql.schema({ query: { numbers } }))
      const slice = vi.spyOn(Array.prototype, "slice")
      const { data } = yield* Gql.execute(schema, { document: "{ numbers }" })
      const copied = slice.mock.results.reduce((sum, { value }) => sum + (value as ReadonlyArray<unknown>).length, 0)
      slice.mockRestore()
      expect(data).toEqual({ numbers: Array.from({ length }, (_, index) => index) })
      expect(copied).toBeLessThan(5 * length)
    }))

  it.effect("adds up the size of repeated selections once, and not for each list of a response", () =>
    Effect.gen(function*() {
      const document = `{ ${"sized { size } ".repeat(200)} }`
      const { directives, types } = (yield* Gql.compile(declare()))[definition]
      const parsed = parseDocument(document, limits)
      const [operation] = Result.isSuccess(parsed) ? parsed.success.operations : []
      if (operation === undefined) throw new Error("There is no operation")
      const [selection] = planOperation(operation, new Map(), { directives, types }, makeLocator(document)).bind(new Map(), { left: 0 })
      expect(selection?.most?.()).toBe(200)
      const get = vi.spyOn(WeakMap.prototype, "get")
      for (let list = 0; list < 100; list++) selection?.most?.()
      const reads = get.mock.calls.length
      get.mockRestore()
      expect(reads).toBe(0)
    }))

  /** Runs a document that never waits, next to a fiber that ends in the second turn. */
  const isStillRunning = Effect.fn(function*<R>(declared: Gql.SchemaDefinition<R>, document: string) {
    const schema = yield* Gql.compile(declared)
    const large = yield* Effect.forkChild(Gql.execute(schema, { document }))
    yield* Effect.yieldNow
    yield* Effect.yieldNow
    const isRunning = large.pollUnsafe() === undefined
    yield* Fiber.interrupt(large)
    return isRunning
  })

  it.effect("gives a turn for objects that select nothing, values without fields, objects with many fields, and objects outside a list", () =>
    Effect.gen(function*() {
      expect(yield* isStillRunning(declare(), "{ sized { ... on Other { size } } }")).toBe(true)
      const numbers = Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed(Array.from({ length: 5_000 }, () => 1)) })
      expect(yield* isStillRunning(Gql.schema({ query: { numbers } }), "{ numbers }")).toBe(true)
      // Fewer items than one turn has, with many fields each.
      const items = Gql.field({ output: Gql.list(Item), resolve: () => Effect.succeed(Array.from({ length: 900 }, () => ({}))) })
      expect(yield* isStillRunning(Gql.schema({ query: { items } }), `{ items { ${fields(40)} } }`)).toBe(true)
      // No list at all, with large objects and with small ones.
      const item = Gql.field({ output: Item, resolve: () => Effect.succeed({}) })
      expect(yield* isStillRunning(Gql.schema({ query: { item } }), `{ ${Array.from({ length: 45 }, (_, index) => `o${index}: item { ${fields(60)} }`).join(" ")} }`)).toBe(true)
      expect(yield* isStillRunning(Gql.schema({ query: { item } }), `{ ${Array.from({ length: 1_100 }, (_, index) => `o${index}: item { ${fields(1)} }`).join(" ")} }`)).toBe(true)
      const few = Gql.field({ output: Gql.list(Gql.Int), resolve: () => Effect.succeed([1, 2, 3]) })
      expect(yield* isStillRunning(Gql.schema({ query: { few } }), "{ few }")).toBe(false)
    }))
})
