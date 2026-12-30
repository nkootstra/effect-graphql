import { Deferred, Effect } from "effect"
import type { Selection } from "./operation.ts"

/**
 * How much the plans of one request may keep for later objects, and how much
 * the objects that are not finished may use at each depth. Both are counted in
 * selections of the document. Without these limits, a small document could make
 * a request keep as many as it has objects times selections.
 */
const mostKept = 50_000

/** The plan for the objects with one type and the same selections at one depth. */
export interface SharedPlan {
  readonly forget: () => void
  readonly level: Level
  /** Absent when no object uses the plan and the request dropped it. */
  selections: ReadonlyArray<Selection> | undefined
  isKept: boolean
  /** How many objects use it or wait for it. */
  objects: number
  /** How much it counts for its depth while objects use it. */
  size: number
  isInUse: boolean
  /** Ends when there is room for it. */
  wait: Deferred.Deferred<void> | undefined
}

interface Level {
  used: number
  /** Those that wait, from `next` on. */
  waiting: Array<SharedPlan>
  next: number
  isStarting: boolean
}

/** The plans of one request. */
export const makeSharedPlans = () => {
  const known = new Map<string, Map<string, SharedPlan>>()
  const levels = new Map<number, Level>()
  const kept = new Map<SharedPlan, number>()
  let total = 0

  const levelAt = (depth: number) => {
    const level = levels.get(depth) ?? { used: 0, waiting: [], next: 0, isStarting: false }
    levels.set(depth, level)
    return level
  }

  /** Finds the plan of a type for the selection sets that `id` names. */
  const find = (id: string, type: string, depth: number): SharedPlan => {
    const types = known.get(id) ?? new Map<string, SharedPlan>()
    const found = types.get(type)
    if (found !== undefined) return found
    const plan: SharedPlan = {
      forget: () => {
        types.delete(type)
        if (types.size === 0) known.delete(id)
      },
      level: levelAt(depth),
      selections: undefined,
      isKept: false,
      objects: 0,
      size: 0,
      isInUse: false,
      wait: undefined
    }
    known.set(id, types)
    types.set(type, plan)
    return plan
  }
  const has = (id: string, type: string) => known.get(id)?.get(type)?.selections !== undefined

  /** Drops what no object uses and the request does not keep. What an object uses is there for others too. */
  const clean = (plan: SharedPlan) => {
    if (plan.isKept) return
    if (!plan.isInUse) plan.selections = undefined
    if (plan.objects === 0) plan.forget()
  }

  /** Keeps a plan for later objects, and drops the oldest ones when there are too many. */
  const keep = (plan: SharedPlan, size: number) => {
    plan.isKept = true
    kept.set(plan, size)
    total += size
    for (const [old, oldSize] of kept) {
      if (total <= mostKept) return
      if (old === plan) continue
      kept.delete(old)
      total -= oldSize
      old.isKept = false
      clean(old)
    }
  }

  const enter = (plan: SharedPlan, size: number) => {
    plan.objects++
    if (plan.isInUse || plan.wait !== undefined) return plan.wait
    // One that is larger than all that fits comes when it is the only one.
    plan.size = Math.min(size, mostKept)
    if (plan.level.used + plan.size <= mostKept) {
      plan.isInUse = true
      plan.level.used += plan.size
      return undefined
    }
    plan.wait = Deferred.makeUnsafe<void>()
    plan.level.waiting.push(plan)
    return plan.wait
  }

  const leave = (plan: SharedPlan) => {
    const { level } = plan
    if (--plan.objects > 0) return
    if (plan.isInUse) level.used -= plan.size
    plan.isInUse = false
    clean(plan)
    // An object that starts here can finish before the next one starts, and then gets here again.
    if (level.isStarting) return
    level.isStarting = true
    for (let next = level.waiting[level.next]; next !== undefined; next = level.waiting[level.next]) {
      const { wait } = next
      if (next.objects > 0 && level.used + next.size > mostKept) break
      level.next++
      next.wait = undefined
      if (next.objects === 0 || wait === undefined) continue
      next.isInUse = true
      level.used += next.size
      Deferred.doneUnsafe(wait, Effect.void)
    }
    if (level.next === level.waiting.length) {
      level.waiting = []
      level.next = 0
    }
    level.isStarting = false
  }

  /**
   * Runs the work for one object, which uses the plan until it ends. It first
   * waits until there is room at its depth.
   *
   * Objects cannot wait for each other in a circle: one that has room waits
   * only for what is below it, and that takes room at a greater depth. So the
   * deepest ones with room always finish, and then those above them.
   *
   * A semaphore for each depth does not fit. Objects with the same plan take
   * its room once, and the last of them gives it back, whichever that is. One
   * that is interrupted while it waits must leave the place to the others.
   * `enter` and `leave` run without a pause, so no wake-up can get lost.
   */
  const using = <A, E, R>(findPlan: () => SharedPlan, size: () => number, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const plan = findPlan()
        return { plan, wait: enter(plan, size()) }
      }),
      ({ wait }) => wait === undefined ? work : Effect.andThen(Deferred.await(wait), work),
      ({ plan }) => Effect.sync(() => leave(plan))
    )

  return { find, has, keep, using }
}
