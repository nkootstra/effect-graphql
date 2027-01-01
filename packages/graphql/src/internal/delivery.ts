import { Clock, Duration, Effect, Exit, Fiber, Option, Queue, Scope } from "effect"
import type { ExecutionResult, ResponseError, ResponseMap } from "./execution.ts"
import { makeGroups, type Task } from "./groups.ts"
import type { Part, Selection } from "./operation.ts"
import type { Outcome } from "./telemetry.ts"

export type Path = ReadonlyArray<string | number>

/** Says that a part of the response will come, and where. */
export interface PendingPart {
  readonly id: string
  readonly path: Path
  readonly label?: string
}

/** Fields for the object at the path of a part, or for one below it. */
export interface PartData {
  readonly id: string
  /** Where the object is below the path of the part. */
  readonly subPath?: Path
  readonly data: ResponseMap
  readonly errors?: ReadonlyArray<ResponseError>
}

/** Says that nothing more comes for a part. Without `errors` all of it has arrived. With them, only fields that other parts also have can come, with one of those or earlier with this one. */
export interface CompletedPart {
  readonly id: string
  readonly errors?: ReadonlyArray<ResponseError>
}

/** The first result, when more comes after it. */
export interface InitialResult {
  readonly errors?: ReadonlyArray<ResponseError>
  readonly data: ResponseMap
  readonly pending: ReadonlyArray<PendingPart>
  readonly hasNext: true
}

/** What comes after the first result. */
export interface UpdateResult {
  readonly pending?: ReadonlyArray<PendingPart>
  readonly incremental?: ReadonlyArray<PartData>
  readonly completed?: ReadonlyArray<CompletedPart>
  readonly hasNext: boolean
}

/** The fields of one part of an object. */
export interface PartFields {
  readonly part: Part
  readonly selected: ReadonlyArray<Selection>
}

/** The fields of an object, divided by when they come. */
export interface DividedFields {
  readonly now: ReadonlyArray<Selection>
  readonly later: ReadonlyArray<PartFields>
}

const known = new WeakMap<ReadonlyArray<Selection>, DividedFields>()

/** Divides fields once, however many objects have them. A document can have many parts, so no object may look for its own. */
export const divideFields = (selected: ReadonlyArray<Selection>): DividedFields => {
  const found = known.get(selected)
  if (found !== undefined) return found
  const parts = new Map<Part, Array<Selection>>()
  for (const selection of selected) {
    if (selection.later === undefined) continue
    const same = parts.get(selection.later)
    if (same === undefined) parts.set(selection.later, [selection])
    else same.push(selection)
  }
  const divided = { now: selected.filter((selection) => selection.later === undefined), later: [...parts].map(([part, own]) => ({ part, selected: own })) }
  known.set(selected, divided)
  return divided
}

/** An object with fields that come later. */
export interface LaterObject {
  readonly typeName: string
  /** What a resolver returned for it. */
  readonly value: unknown
  readonly path: Path
  readonly later: DividedFields["later"]
}

/** The fields of a part, or `null` when an error left nothing of them. */
export interface PartResult {
  readonly data: ResponseMap | null
  readonly errors: ReadonlyArray<ResponseError>
  readonly unfinished: ReadonlyArray<LaterObject>
}

interface DeliverOptions<R> {
  readonly first: Effect.Effect<readonly [Outcome, ExecutionResult], never, R>
  /** The objects of the first result that have parts. It is complete when `first` has ended. */
  readonly unfinished: ReadonlyArray<LaterObject>
  readonly complete: (object: LaterObject, selected: ReadonlyArray<Selection>) => Effect.Effect<PartResult, never, R>
  readonly send: (result: ExecutionResult | InitialResult | UpdateResult) => Effect.Effect<void>
  /** How many parts may run at the same time. */
  readonly concurrency: number
  readonly scope: Scope.Scope
  /** How long the response may still take. */
  readonly left: Duration.Duration
  readonly stoppedByTime: string
  /** Gives the message when the request has needed too much work. */
  readonly findStopped: () => string | undefined
  /** Counts the work of saying where a part will come, and that nothing more comes for it. */
  readonly countPart: (label: string | undefined, path: Path) => void
}

const withErrors = (errors: ReadonlyArray<ResponseError>) => errors.length === 0 ? {} : { errors }

/**
 * Sends the first result and then the parts, each when all of it is there.
 * Parts that are ready at the same time come together, and nothing starts
 * while the client has not taken what was sent before. `makeGroups` knows what
 * is in each part.
 */
export const deliver = Effect.fnUntraced(function*<R>(
  { complete, concurrency, countPart, findStopped, first, left, scope, send, stoppedByTime, unfinished }: DeliverOptions<R>
): Effect.fn.Return<readonly [Outcome, ExecutionResult], never, R> {
  const end = (yield* Clock.currentTimeMillis) + Duration.toMillis(left)
  const inTime = <A, R2>(effect: Effect.Effect<A, never, R2>) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.timeoutOption(effect, Math.max(0, end - now)))
  const sendOnly = (outcome: Outcome, result: ExecutionResult) => Effect.as(send(result), [outcome, result] as const)

  const begun = yield* inTime(first)
  if (Option.isNone(begun)) return yield* sendOnly("stopped", { errors: [{ message: stoppedByTime }], data: null })
  const [firstOutcome, result] = begun.value
  const { data, errors = [] } = result
  if (data === null || data === undefined) return yield* sendOnly(firstOutcome, result)
  const countAndCheck = (label: string | undefined, path: Path) => {
    countPart(label, path)
    return findStopped() === undefined
  }
  const groups = makeGroups({
    canAnnounce: countAndCheck,
    canShare: (subPath, others) => {
      for (let other = 0; other < others; other++) countPart(undefined, [])
      return countAndCheck(undefined, subPath)
    }
  })
  if (!groups.begin(unfinished, data)) return yield* sendOnly("stopped", { errors: [...errors, { message: findStopped() ?? "" }], data: null })
  if (!groups.hasOpen()) return yield* sendOnly(firstOutcome, result)
  yield* send({ ...withErrors(errors), data, pending: groups.takeUpdate().pending, hasNext: true })

  const running = yield* Scope.fork(scope)
  const results = yield* Queue.unbounded<readonly [Task, Exit.Exit<PartResult>]>()
  const fibers = new Map<Task, Fiber.Fiber<unknown>>()
  let outcome = firstOutcome
  while (groups.hasOpen()) {
    while (fibers.size < concurrency) {
      const task = groups.next()
      if (task === undefined) break
      fibers.set(task, yield* Effect.forkIn(Effect.flatMap(
        Effect.exit(complete(task.object, task.selected)),
        (exit) => Queue.offer(results, [task, exit])
      ), running))
    }
    const ready = yield* inTime(Queue.take(results))
    // Others can be ready in the same turn.
    yield* Effect.yieldNow
    const done = [...Option.toArray(ready), ...yield* Queue.clear(results)]
    let stopped = findStopped() ?? (Option.isNone(ready) ? stoppedByTime : undefined)
    for (const [task, exit] of done) {
      fibers.delete(task)
      // Nothing needs it any more, so it can be interrupted.
      if (task.groups.size === 0) continue
      // A defect of the library ends the response, as it does for one that comes at once.
      const part = yield* exit
      if (stopped !== undefined) continue
      if (part.errors.length > 0) outcome = "partial"
      // When what follows is too much, its part stays open and fails, because a client would otherwise not learn what it misses.
      if (!groups.finish(task, part)) stopped = findStopped()
    }
    if (stopped !== undefined) {
      yield* Scope.close(running, Exit.void)
      groups.stop([{ message: stopped }])
    }
    for (const task of groups.takeDropped()) {
      const fiber = fibers.get(task)
      // Its place is free when it has ended, and nothing waits for that here.
      if (fiber !== undefined) yield* Effect.forkIn(Effect.andThen(Fiber.interrupt(fiber), Queue.offer(results, [task, Exit.interrupt()])), running)
    }
    const { completed, incremental, pending } = groups.takeUpdate()
    // A part can be ready while the groups that need it still wait for another one.
    if (pending.length + incremental.length + completed.length > 0) {
      yield* send({
        ...(pending.length === 0 ? {} : { pending }),
        ...(incremental.length === 0 ? {} : { incremental }),
        ...(completed.length === 0 ? {} : { completed }),
        hasNext: groups.hasOpen()
      })
    }
    if (stopped !== undefined) return ["stopped", result]
  }
  return [outcome, result]
})
