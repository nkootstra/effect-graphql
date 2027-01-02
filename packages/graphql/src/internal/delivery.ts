import { Clock, Duration, Effect, Exit, Option, Queue, Scope } from "effect"
import type { ExecutionResult, ResponseError, ResponseMap, ResponseValue } from "./execution.ts"
import type { Part, Selection } from "./operation.ts"
import type { Outcome } from "./telemetry.ts"

type Path = ReadonlyArray<string | number>

/** Says that a part of the response will come, and where. */
export interface PendingPart {
  readonly id: string
  readonly path: Path
  readonly label?: string
}

/** Fields for the object at the path of a part. */
export interface PartData {
  readonly id: string
  readonly data: ResponseMap
  readonly errors?: ReadonlyArray<ResponseError>
}

/** Says that nothing more comes for a part. Without `errors` all of it has arrived, and otherwise none of it. */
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
  /** The parts that are announced when another one arrives, or with the object itself when there is none around them. */
  readonly later: ReadonlyMap<Part | undefined, ReadonlyArray<PartFields>>
}

const known = new WeakMap<ReadonlyArray<Selection>, DividedFields>()

/** Divides fields once, however many objects have them. A document can have many parts, so no object may look for its own. */
export const divideFields = (selected: ReadonlyArray<Selection>): DividedFields => {
  const found = known.get(selected)
  if (found !== undefined) return found
  const fields = new Map<Part, Array<Selection>>()
  for (const selection of selected) {
    if (selection.later === undefined) continue
    const same = fields.get(selection.later)
    if (same === undefined) fields.set(selection.later, [selection])
    else same.push(selection)
  }
  const later = new Map<Part | undefined, Array<PartFields>>()
  for (const [part, own] of fields) {
    const siblings = later.get(part.around) ?? []
    later.set(part.around, siblings)
    siblings.push({ part, selected: own })
  }
  const divided = { now: selected.filter((selection) => selection.later === undefined), later }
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

/** One part of an object. */
interface Task extends PartFields {
  readonly id: string
  readonly object: LaterObject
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
  /** Gives the message when the request has needed too much work. With a path it first counts that a part is announced there. */
  readonly findStopped: (label?: string, path?: Path) => string | undefined
}

/** Whether an object of this result is still there. A null can have replaced it, or a value around it. */
const isPresent = (data: ResponseMap, path: Path): boolean => {
  let value: ResponseValue | undefined = data
  for (const step of path) {
    if (typeof value !== "object" || value === null) return false
    value = (value as Readonly<Record<string | number, ResponseValue>>)[step]
  }
  return typeof value === "object" && value !== null
}

const withErrors = (errors: ReadonlyArray<ResponseError>) => errors.length === 0 ? {} : { errors }

/**
 * Sends the first result and then the parts, each when all of it is there. A
 * part inside another one is announced when that one arrives. Parts that are
 * ready at the same time come together, and no part starts while the client
 * has not taken what was sent before.
 */
export const deliver = Effect.fnUntraced(function*<R>(
  { complete, concurrency, findStopped, first, left, scope, send, stoppedByTime, unfinished }: DeliverOptions<R>
): Effect.fn.Return<readonly [Outcome, ExecutionResult], never, R> {
  const end = (yield* Clock.currentTimeMillis) + Duration.toMillis(left)
  const inTime = <A, R2>(effect: Effect.Effect<A, never, R2>) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.timeoutOption(effect, Math.max(0, end - now)))

  let ids = 0
  const open = new Map<string, Task>()
  const waiting = new Set<Task>()
  let stopped: string | undefined
  /** Finds the parts of these objects, as far as the objects are in `data`, which is at `base`, and counts what it takes to announce them. */
  const findParts = (objects: ReadonlyArray<LaterObject>, data: ResponseMap, base: Path, around?: Part): ReadonlyArray<Task> => {
    const found: Array<Task> = []
    for (const object of objects) {
      const { later, path } = object
      if (!isPresent(data, path.slice(base.length))) continue
      for (const fields of later.get(around) ?? []) {
        stopped ??= findStopped(fields.part.label, path)
        // None of these is announced then.
        if (stopped !== undefined) return found
        found.push({ ...fields, id: String(ids++), object })
      }
    }
    return found
  }
  const announce = (tasks: ReadonlyArray<Task>): ReadonlyArray<PendingPart> =>
    tasks.map((task) => {
      const { id, object: { path }, part: { label } } = task
      open.set(id, task)
      waiting.add(task)
      return { id, path, ...(label === undefined ? {} : { label }) }
    })
  // TypeScript does not see that `findParts` changes it.
  const hasStopped = () => stopped !== undefined
  const sendOnly = (outcome: Outcome, result: ExecutionResult) => Effect.as(send(result), [outcome, result] as const)

  const begun = yield* inTime(first)
  if (Option.isNone(begun)) return yield* sendOnly("stopped", { errors: [{ message: stoppedByTime }], data: null })
  const [firstOutcome, result] = begun.value
  const { data, errors = [] } = result
  const parts = data === null || data === undefined ? [] : findParts(unfinished, data, [])
  if (stopped !== undefined) return yield* sendOnly("stopped", { errors: [...errors, { message: stopped }], data: null })
  if (data === null || data === undefined || parts.length === 0) return yield* sendOnly(firstOutcome, result)
  yield* send({ ...withErrors(errors), data, pending: announce(parts), hasNext: true })

  const running = yield* Scope.fork(scope)
  const results = yield* Queue.unbounded<readonly [Task, Exit.Exit<PartResult>]>()
  let outcome = firstOutcome
  let count = 0
  const start = (task: Task) => {
    count++
    waiting.delete(task)
    return Effect.forkIn(Effect.flatMap(
      Effect.exit(complete(task.object, task.selected)),
      (exit) => Queue.offer(results, [task, exit])
    ), running)
  }
  while (open.size > 0) {
    for (const task of waiting) {
      if (count >= concurrency) break
      yield* start(task)
    }
    const ready = yield* inTime(Queue.take(results))
    // Others can be ready in the same turn.
    yield* Effect.yieldNow
    const done = [...Option.toArray(ready), ...yield* Queue.clear(results)]
    stopped = findStopped() ?? (Option.isNone(ready) ? stoppedByTime : undefined)
    const announced: Array<PendingPart> = []
    const incremental: Array<PartData> = []
    const completed: Array<CompletedPart> = []
    for (const [{ id, object, part }, exit] of done) {
      count--
      // A defect of the library ends the response, as it does for one that comes at once.
      const { data: fields, errors: found, unfinished: inside } = yield* exit
      if (stopped !== undefined) continue
      const nested = fields === null ? [] : [...findParts([object], fields, object.path, part), ...findParts(inside, fields, object.path)]
      // The limit is reached by what is inside this part. It stays open then and fails, because a client would otherwise not learn what it misses.
      if (hasStopped()) continue
      open.delete(id)
      if (found.length > 0) outcome = "partial"
      completed.push({ id, ...(fields === null ? { errors: found } : {}) })
      if (fields === null) continue
      incremental.push({ id, data: fields, ...withErrors(found) })
      for (const notice of announce(nested)) announced.push(notice)
    }
    if (stopped !== undefined) {
      const message = stopped
      yield* Scope.close(running, Exit.void)
      for (const id of open.keys()) completed.push({ id, errors: [{ message }] })
      yield* send({
        ...(announced.length === 0 ? {} : { pending: announced }),
        ...(incremental.length === 0 ? {} : { incremental }),
        completed,
        hasNext: false
      })
      return ["stopped", result]
    }
    yield* send({
      ...(announced.length === 0 ? {} : { pending: announced }),
      ...(incremental.length === 0 ? {} : { incremental }),
      completed,
      hasNext: open.size > 0
    })
  }
  return [outcome, result]
})
