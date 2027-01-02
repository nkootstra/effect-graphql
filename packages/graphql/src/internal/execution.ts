import { Array as Arr, Cause, Deferred, Duration, Effect, Exit, Fiber, identity, Option, Result, type Scope, Semaphore, Stream } from "effect"
import type { CompiledSchema } from "../Schema.ts"
import { decodeDefault, type InputBudget, describeProblem } from "./coercion.ts"
import {
  definition,
  type InstanceDefinition,
  type NullableDefinition,
  type OutputDefinition,
  type PublicError,
  type Report
} from "./definition.ts"
import { extensionsOf, logField, toPublicError } from "./failure.ts"
import { deliver, divideFields, type InitialResult, type ItemsResult, type LaterList, type LaterObject, type PartResult, type UpdateResult } from "./delivery.ts"
import { stoppedByTime } from "./lifetime.ts"
import type { Check, Location, Operation, Selection } from "./operation.ts"
import { absentIn, argumentsOf, emptyRecord } from "./record.ts"
import { type FieldPlan, type NamedPlan, resolvedField, rootNames } from "./registry.ts"
import { encodedAtOnce, leafPlaceOf } from "./scalars.ts"
import { type Group, type ItemPlace, scanGroup } from "./scan.ts"
import { observeOperation, type Outcome } from "./telemetry.ts"
import { workOfError, workOfField, workOfLeaf, workOfPart } from "./work.ts"

export type ResponseValue = null | string | number | boolean | ReadonlyArray<ResponseValue> | ResponseMap
export interface ResponseMap {
  readonly [responseKey: string]: ResponseValue
}

export interface ResponseError {
  readonly message: string
  /** Where the field is in `data`. Absent when the request did not run, or when the error is about all of `data`. */
  readonly path?: ReadonlyArray<string | number>
  /** Where the cause is in the document. */
  readonly locations?: ReadonlyArray<Location>
  /** Present when the `errors` policy of the field gave a code. An error of the library itself has none. */
  readonly extensions?: { readonly code: string }
}

/** An error of a request that did not run, or of a source of events. No place in `data` belongs to it. */
export type RequestError = Omit<ResponseError, "path">

/** What a client receives. It has the shape and the order of keys that the GraphQL specification describes. */
export interface ExecutionResult {
  /** Absent when nothing failed. */
  readonly errors?: ReadonlyArray<ResponseError>
  /** Absent when the request did not run, and `null` when an error left nothing of the data. */
  readonly data?: ResponseMap | null
}

export interface ExecutionOptions {
  /** What the client calls the operation, for its span. */
  readonly name?: string | undefined
  /** How many resolvers of one request may run at the same time, at least 1. */
  readonly concurrency: number
  /** Shared with the decoding of the variables and arguments of the same request. */
  readonly inputs: InputBudget
  /** How much work the operation may need, as `limits.work` counts it. */
  readonly work: number
}

/** Where a response in parts goes. */
export interface PartsOptions {
  /** Hands over a result, and gives an effect that ends when the client has taken it. */
  readonly send: (result: ExecutionResult | InitialResult | UpdateResult) => Effect.Effect<Effect.Effect<void>>
  /** How long the whole response may take. */
  readonly timeout: Duration.Duration
  /** How much of that is left when the operation starts. */
  readonly left: Duration.Duration
  /** Whether nobody wants what comes after the first result. */
  readonly onlyFirst: boolean
}

/**
 * The failure of a value that may not be null. Its error is already recorded,
 * so the nearest nullable value that catches this becomes null and adds none.
 */
const propagated: unique symbol = Symbol("Propagated")
type Propagated = typeof propagated

/** Every value on this path belongs to `selection`; a path into a list ends with an index. */
interface Position {
  readonly path: ReadonlyArray<string | number>
  readonly selection: Selection
  /** The object type that `selection` is selected from. */
  readonly parent: string
  /** The work of this value that its list has counted already. */
  readonly counted?: number
}

const fieldOf = ({ parent, selection }: Position) => `${parent}.${selection.field}`

/** Effect turns a failure into a defect when a sibling that it cancelled adds one, by a finalizer that dies. */
const isPropagated = (reason: Cause.Reason<Propagated>) =>
  Cause.isFailReason(reason) || (Cause.isDieReason(reason) && reason.defect === propagated)

/** Gives a failure to `next`. The response has its error already, and the log gets the defects of cancelled siblings. */
const catchPropagated = <A, E, R>(completion: Effect.Effect<A, Propagated, R>, next: Effect.Effect<null, E>): Effect.Effect<A | null, E, R> =>
  Effect.catchCause(completion, (cause) => {
    const others = Cause.fromReasons<never>(
      cause.reasons.flatMap((reason) => Cause.isFailReason(reason) || isPropagated(reason) ? [] : [reason])
    )
    if (!cause.reasons.some(isPropagated)) return Effect.failCause(others)
    return Effect.andThen(Cause.hasDies(others) ? Effect.logError("A cancelled GraphQL field failed to clean up", others) : Effect.void, next)
  })

/**
 * After how much work of one request other requests, deadlines and interruptions get a turn, counted in selections,
 * objects and items of lists. The values in arguments have the same number of their own.
 */
const workPerTurn = 1_000
/** As many values of a field are free. So fields with a few small arguments take no more turns than those without. */
const freeValues = 10
/** Items of a list start in groups of this size. Less work than this waits only when the turn is full, because waiting costs more. */
const workTogether = 50

/** Something that goes on in a later turn. */
interface Waiting {
  readonly work: number
  readonly resume: () => void
}

/**
 * What waits for a turn, the deepest first and then in the order of arrival. So
 * the objects of a list are finished before more of them start, and a large
 * response does not have all its objects unfinished in memory at once.
 */
const makeWaiting = () => {
  const levels: Array<{ readonly items: Array<Waiting>; taken: number }> = []
  const take = (): Waiting | undefined => {
    for (let level = levels.at(-1); level !== undefined; level = levels.at(-1)) {
      const item = level.items[level.taken++]
      if (item !== undefined) return item
      levels.pop()
    }
    return undefined
  }
  const add = (depth: number, item: Waiting) => {
    while (levels.length <= depth) levels.push({ items: [], taken: 0 })
    levels[depth]?.items.push(item)
  }
  return { add, take }
}

/** What a request did since its turn started. */
interface Turn {
  /** Selections, objects and items of lists. */
  work: number
  readonly inputs: InputBudget
  /** When fewer values than this are left for arguments, those of this turn were enough. Nothing has to count them, because decoding takes them from `inputs`. */
  inputsAfter: number
  /** What was left when the last field with arguments started to decode them. */
  inputsAtField: number
}

// These are not inside `run`, where each request would make them again, also without arguments.
const isFull = ({ inputs, inputsAfter, work }: Turn) => work >= workPerTurn || inputs.left < inputsAfter

/** Decodes the arguments of a field in a turn that did not decode too much yet. What they cost is only known after that. */
const whenInputsFit = <A, E>(turn: Turn, takeTurn: (depth: number, work: number) => Effect.Effect<void>, depth: number, decode: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.suspend(() => {
    const { left } = turn.inputs
    // What the field before this one took is known now. It only gets as many free values as it used, so that fields
    // without values do not make a large one beside them free.
    turn.inputsAfter -= Math.min(freeValues, turn.inputsAtField - left)
    turn.inputsAtField = left
    // The turn is then full, so `takeTurn` waits, and a new turn has room for at least this field.
    return left < turn.inputsAfter ? Effect.andThen(takeTurn(depth, 0), whenInputsFit(turn, takeTurn, depth, decode)) : decode
  })

const groupsOf = (length: number): ReadonlyArray<Group> =>
  Array.from({ length: Math.ceil(length / workTogether) }, (_, index) => {
    const start = index * workTogether
    return { start, length: Math.min(workTogether, length - start) }
  })

/** Interrupting a fiber drops the defects of its finalizers. This raises them in the fiber that interrupted it. */
const onlyDefects = <A, E>(exit: Exit.Exit<A, E>): Effect.Effect<void> => {
  const defects = Exit.isFailure(exit) ? exit.cause.reasons.filter(Cause.isDieReason) : []
  return defects.length === 0 ? Effect.void : Effect.failCause(Cause.fromReasons<never>(defects))
}

/** Whether values at this depth start on a new stack, and therefore in a later turn. */
const hasFreshStack = (depth: number): boolean => depth % 32 === 0

/**
 * The fibers of nested values start, end and are interrupted inside each other,
 * so depth uses up the stack of JavaScript. Every so many levels this continues
 * on a new one, for each of the three.
 */
const withFreshStack = <A, E, R>(path: Position["path"], completion: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  !hasFreshStack(path.length) ? completion : Effect.uninterruptibleMask((restore) =>
    // The scheduler starts the fiber later, and not inside this one.
    Effect.flatMap(Effect.forkChild(restore(completion)), (fiber) =>
      restore(Fiber.join(fiber)).pipe(
        Effect.onInterrupt(() => Effect.yieldNow.pipe(Effect.andThen(Fiber.interrupt(fiber)), Effect.andThen(Fiber.await(fiber)), Effect.flatMap(onlyDefects))),
        Effect.ensuring(Effect.yieldNow)
      ))
  )

/**
 * Runs this in a child fiber. What a resolver forks belongs to the fiber that
 * the resolver runs in, and Effect interrupts it when that fiber ends.
 *
 * `Effect.forEach` starts the fiber at once, makes it as interruptible as this
 * one, and raises the defects of its finalizers here.
 */
const inOwnFiber = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.map(Effect.forEach(Arr.of(effect), identity, { concurrency: "unbounded" }), ([value]) => value)

/** The object for these selections. It has the order of the document, and not the one in which the values came. */
const objectOf = (selected: ReadonlyArray<Selection>, values: ReadonlyArray<ResponseValue>): ResponseMap => {
  const object = emptyRecord<ResponseValue>()
  values.forEach((value, index) => {
    // Each value has its selection at the same place. The types do not know that.
    const selection = selected[index]
    if (selection !== undefined) object[selection.responseKey] = value
  })
  return object
}

/** The items as they are now. A list that cannot be read as a whole stays itself, so that only the item that fails is an error. */
const copyOf = (list: ReadonlyArray<unknown>): ReadonlyArray<unknown> => {
  try {
    return Array.prototype.slice.call(list) as Array<unknown>
  } catch {
    return list
  }
}

/** Something in a response, such as an error. One without a path is about all of it. */
interface Placed {
  readonly path?: Position["path"]
}

/** In which item of the list at `list` it is. */
const indexIn = (list: Position["path"], { path = [] }: Placed): number => Number(path[list.length])

/** The errors that are at none of these places or below them. */
const outside = (errors: ReadonlyArray<ResponseError>, places: ReadonlyArray<Position["path"]>): ReadonlyArray<ResponseError> => {
  const known = new Set(places.map((place) => JSON.stringify(place)))
  return errors.filter(({ path = [] }) => !path.some((_, index) => known.has(JSON.stringify(path.slice(0, index + 1)))))
}

/** Decodes the arguments of a selected field, or fails with what to tell the client about the first one that is wrong. */
const decodeArguments = Effect.fnUntraced(function*<R>(schema: CompiledSchema<R>, field: FieldPlan<R>, selection: Selection, inputs: InputBudget): Effect.fn.Return<Readonly<Record<string, unknown>>, RequestError> {
  const { types } = schema[definition]
  const decoded: Array<readonly [string, unknown]> = []
  const { args = new Map<string, never>() } = selection
  // A query can select a field in very many places, and each of these has the same arguments. All of them for each object would multiply the response.
  const refuse = (message: string, location: Location | undefined = selection.locations?.[0]): RequestError => ({ message, ...(location === undefined ? {} : { locations: [location] }) })
  for (const [name, given] of args) {
    const value = yield* Effect.mapError(given, (problem) => refuse(`Argument ${describeProblem(name, problem)}`, problem.location))
    decoded.push([name, value])
  }
  const { defaulted, required } = absentIn(field.args)
  for (const [name] of required) if (!args.has(name)) return yield* Effect.fail(refuse(`Argument "${name}" is required`))
  for (const [name, { defaultInput, type }] of defaulted) {
    if (args.has(name)) continue
    // Compilation decoded it once, but a codec of the application may change its mind.
    decoded.push([name, yield* Effect.mapError(decodeDefault(types, type, defaultInput, inputs), (problem) => refuse(`Argument ${describeProblem(name, problem)}`))])
  }
  return argumentsOf(field.args, decoded)
})

/**
 * Creates the source of a subscription. The result has the errors for the
 * client when that fails, and the stream fails with one when the source does.
 *
 * An operation that does not fit the schema is a defect, as it is for `execute`.
 */
export const createSource = Effect.fnUntraced(function*<R>(
  schema: CompiledSchema<R>,
  operation: Operation,
  inputs: InputBudget
): Effect.fn.Return<Result.Result<Stream.Stream<unknown, RequestError, R>, ReadonlyArray<RequestError>>, never, R | Scope.Scope> {
  const root = schema[definition].types.get(rootNames.subscription)
  // Validation makes sure that there is one, and the first is the one that the events are for.
  const [first, second] = operation.selections
  const guard = first?.guard
  const selection = guard === undefined ? first : second
  const field = root?.kind === "Object" && selection !== undefined ? root.fields.get(selection.field) : undefined
  if (selection === undefined || field?.subscribe === undefined) return yield* Effect.die(new Error("The operation has no source of events"))
  const located = (error: PublicError): RequestError => ({ message: error.message, ...(selection.locations === undefined ? {} : { locations: selection.locations }), ...extensionsOf(error) })
  // What it would add is what the effect or the stream fails with.
  const report: Report = { add: () => {}, field: () => `${rootNames.subscription}.${selection.field}` }
  for (const check of [guard, selection.check]) {
    const checked = yield* Effect.result(check ?? Effect.void)
    if (Result.isFailure(checked)) return Result.fail([{ message: checked.failure.message, locations: [checked.failure.location] }])
  }
  const args = yield* Effect.result(decodeArguments(schema, field, selection, inputs))
  if (Result.isFailure(args)) return Result.fail([args.failure])
  const source = yield* Effect.result(field.subscribe(args.success, report))
  return Result.isFailure(source) ? Result.fail([located(source.failure)]) : Result.succeed(Stream.mapError(source.success, located))
})

/**
 * Runs an operation. The result has every field error that occurred, up to
 * the one that says that the operation was stopped. The Effect itself never fails.
 *
 * Siblings run concurrently, except the root fields of a mutation. Each of
 * these ends, with everything below it, before the next one starts. A failure
 * ends the siblings that it makes useless, because they are below the value
 * that becomes null, and no others. More work than the limit ends all of them.
 * That is the fail-fast behavior of `Effect.forEach`, which also awaits the
 * finalizers of what it interrupts.
 *
 * Every resolver of a root field runs in a fiber of its own, and all below it
 * in that one or its children. So a fiber that a resolver leaves ends with its
 * root field, at the latest, and not when the caller ends, who may run many
 * operations.
 *
 * An operation that does not fit the schema is a mistake of its author, not of
 * the client, and therefore a defect.
 */
export const execute = <R>(schema: CompiledSchema<R>, operation: Operation, options: ExecutionOptions): Effect.Effect<ExecutionResult, never, R> =>
  observeOperation({ name: options.name, type: operation.type }, Effect.scopedWith((scope) => run(schema, operation, options, scope)))

/**
 * Runs an operation that can have fields and items in later parts. Nothing of these
 * starts before the client has the first result, and then they share the
 * permits, the turns and the limit of work of the request.
 */
export const executeInParts = <R>(schema: CompiledSchema<R>, operation: Operation, options: ExecutionOptions, parts: PartsOptions): Effect.Effect<void, never, R> =>
  observeOperation({ name: options.name, type: operation.type }, Effect.scopedWith((scope) =>
    Effect.map(run(schema, operation, options, scope, parts), ([outcome]) => [outcome, undefined] as const)))

/** What an operation in parts remembers while it completes values. */
const makeKept = <R>() => ({
  /** What has more in a later part. Some of it can still be lost, when a null replaces a value around it. */
  unfinished: { objects: [] as Array<LaterObject>, lists: [] as Array<LaterList<R>> },
  /** Where a null stops a failure, also when another failure interrupts it before that. An error at or below one of these is not why a part fails. */
  nulls: [] as Array<Position["path"]>
})
type Kept<R> = ReturnType<typeof makeKept<R>>

/** What the `@stream` of a field asks for. It is about the list of the field, and not about lists in that one. */
const streamOf = ({ path, selection }: Position) => typeof path.at(-1) === "string" ? selection.stream : undefined

const undoneBy = (type: Operation["type"]) => type === "mutation" ? ". What it wrote before that is not undone" : ""
const tooMuch = (type: Operation["type"], work: number) => `The operation was stopped, because it needs more work than the limit of ${work}${undoneBy(type)}`

const outcomeOf = (data: ResponseMap | null, errors: ReadonlyArray<ResponseError>, stopped: string | undefined): readonly [Outcome, ExecutionResult] =>
  stopped !== undefined ? ["stopped", { errors: [...errors, { message: stopped }], data: null }]
    : errors.length === 0 ? ["success", { data }] : [data === null ? "failed" : "partial", { errors, data }]

const run = Effect.fnUntraced(function*<R>(
  schema: CompiledSchema<R>,
  operation: Operation,
  options: ExecutionOptions,
  /** Ends with the request. */
  scope: Scope.Scope,
  parts?: PartsOptions
): Effect.fn.Return<readonly [Outcome, ExecutionResult], never, R> {
  const { types } = schema[definition]
  // One request cannot use the permits of another.
  const permits = yield* Semaphore.make(options.concurrency)
  /** How many fields wait for a permit. One that is interrupted is never taken off. Later lists of this request are then completed one by one, which is slower and not wrong. */
  let waitingForPermit = 0
  /** Runs `resolve` with a permit. It counts as waiting from this call on, so the result has to run at once. */
  const withPermit = <A, E>(resolve: () => Effect.Effect<A, E, R>) => {
    waitingForPermit++
    return permits.withPermit(Effect.suspend(() => {
      waitingForPermit--
      return resolve()
    }))
  }
  /**
   * Runs `scan` when a property would get a permit at once, and gives nothing otherwise. Each property that is read
   * one by one needs one, so a scan neither runs beside as many resolvers as may run, nor goes before those that wait.
   */
  const whenFree = <A>(scan: () => A): Effect.Effect<Option.Option<A>> =>
    Effect.suspend(() => waitingForPermit > 0 ? Effect.succeedNone : permits.withPermitsIfAvailable(1)(Effect.sync(scan)))

  // Lists have as many items as resolvers return, so the work is counted when it comes. When it is too much,
  // the failure does not stop at a nullable value but ends the whole request, and that interrupts all that still runs.
  // Written so that a limit that is not a number refuses everything, instead of nothing.
  let left = options.work
  const isStopped = () => !(left >= 0)
  const spend = (work: number): Effect.Effect<void, Propagated> => {
    left -= work
    return isStopped() ? Effect.fail<Propagated>(propagated) : Effect.void
  }
  const nullUnlessStopped = Effect.suspend(() => isStopped() ? Effect.fail<Propagated>(propagated) : Effect.succeed(null))
  /** Turns a failure below a nullable type into `null`, and lets it pass a type that is not nullable. */
  const catchAtNullable = (type: OutputDefinition<R>, completion: Effect.Effect<ResponseValue, Propagated, R>) =>
    type.kind === "NonNull" ? completion : catchPropagated(completion, nullUnlessStopped)

  // Siblings that are ready to continue may fail in the same turn of the
  // scheduler. They get to record that before this failure interrupts them.
  // A sibling that needs another turn is cancelled, which the specification allows.
  const propagate = Effect.andThen(Effect.yieldNow, Effect.fail<Propagated>(propagated))

  /** How to scan the items of a list, or nothing when none of its groups can be. */
  const itemPlaceOf = (item: OutputDefinition<R>, { path, selection }: Position): ItemPlace | undefined => {
    if (hasFreshStack(path.length + 1)) return undefined
    const type = item.kind === "NonNull" ? item.inner : item
    if (type.kind !== "Object") return leafPlaceOf(item)
    // Objects with more selections than this take turns of their own.
    if (selection.most === undefined || selection.most() >= workTogether || hasFreshStack(path.length + 2)) return undefined
    const properties = selection.properties?.(type.name)
    return properties && { kind: "Object", name: type.name, isNullable: item.kind !== "NonNull", properties }
  }

  /** Completes values into one result, and records its errors. All that is outside of this belongs to the request, also the work that the errors count for. */
  const makeCompletion = (kept: Kept<R> | undefined) => {
    const errors: Array<ResponseError> = []
    // Every request comes here, so one without parts does not make the functions that only parts need.
    const catchNull = kept === undefined ? catchAtNullable
      : (type: OutputDefinition<R>, completion: Effect.Effect<ResponseValue, Propagated, R>, position: Position) =>
        catchAtNullable(type, type.kind === "NonNull" ? completion : Effect.onError(completion, () => Effect.sync(() => kept.nulls.push(position.path))))

    const record = ({ path, selection }: Position, places?: ReadonlyArray<Location>) => (error: PublicError) => {
      const locations = places ?? selection.locations
      left -= workOfError(error, path, locations?.length ?? 0)
      if (isStopped()) return
      errors.push({ message: error.message, ...(path.length === 0 ? {} : { path }), ...(locations === undefined ? {} : { locations }), ...extensionsOf(error) })
    }

    const reportOf = (position: Position): Report => ({ add: record(position), field: () => fieldOf(position) })

    const fail = (position: Position, message: string, locations?: ReadonlyArray<Location>): Effect.Effect<never, Propagated> =>
      Effect.suspend(() => {
        record(position, locations)({ message })
        return propagate
      })

    /** Reads a part of a value that a resolver returned. That can run code of the application, such as a getter. */
    const read = <A>(part: () => A, position: Position) =>
      Effect.sync(part).pipe(
        Effect.catchCause(toPublicError(undefined, reportOf(position))),
        Effect.catch(() => propagate)
      )

    /** Gives how to complete a group of items of a list. With `onLost`, an item that an error left nothing of does not end the others. */
    const itemsOf = (type: OutputDefinition<R>, list: ReadonlyArray<unknown>, position: Position, onLost?: (index: number) => void) => {
      // An object that selects more than this waits for a turn of its own.
      const counted = Math.min(1 + (position.selection.most?.() ?? 0), workTogether)
      const completeEach = ({ length: size, start }: Group, readItem: (index: number) => unknown): Effect.Effect<ReadonlyArray<ResponseValue>, Propagated, R> =>
        Effect.forEach(Array.from({ length: size }, (_, offset) => start + offset), (index) => {
          const itemPosition = { ...position, path: [...position.path, index], counted }
          const item = read(() => readItem(index), itemPosition).pipe(
            Effect.flatMap((value) => completeUncaught(type, value, itemPosition)),
            (completion) => catchNull(type, completion, itemPosition)
          )
          return onLost === undefined ? item : catchPropagated(item, Effect.suspend(() => {
            onLost(index)
            return nullUnlessStopped
          }))
        }, { concurrency: "unbounded" })
      const readAnew = (index: number): unknown => list[index]
      const place = itemPlaceOf(type, position)
      /** Also counts what it reads, before another fiber can run. That one would count the same selections again. */
      const scan = (group: Group, known: ItemPlace): Effect.Effect<ReadonlyArray<ResponseValue>, Propagated, R> => {
        const { hasObjects, items, readNext, work } = scanGroup(list, group, known, left)
        if (hasObjects && known.kind === "Object") known.properties.use()
        // Nulls spend nothing, also when an error of another field has just used up what was left.
        const complete = work === 0 ? Effect.succeed(items) : Effect.as(spend(work), items)
        if (readNext === undefined) return complete
        const next = group.start + items.length
        const others = completeEach({ start: next, length: group.length - items.length }, (index) => index === next ? readNext() : list[index])
        return Effect.flatMap(complete, () => Effect.map(others, (rest) => [...items, ...rest]))
      }
      return (group: Group) =>
        Effect.flatMap(takeTurn(position.path.length, group.length * counted), () => {
          if (place === undefined) return completeEach(group, readAnew)
          // The items themselves need no permit, but properties do.
          return place.kind === "Leaf" ? scan(group, place)
            : Effect.flatMap(whenFree(() => scan(group, place)), Option.getOrElse(() => completeEach(group, readAnew)))
        })
    }

    const completeValue = (
      type: NullableDefinition<R>,
      value: unknown,
      position: Position
    ): Effect.Effect<ResponseValue, Propagated, R> => {
      switch (type.kind) {
        case "Scalar":
        case "Enum": {
          const encoded = type.encode(value)
          const valid = encodedAtOnce(encoded)
          if (valid !== undefined) return Effect.suspend(() => Effect.as(spend(workOfLeaf(valid)), valid))
          return Effect.matchEffect(encoded, {
            onFailure: (issue) =>
              logField(fieldOf(position), `A resolver returned a value that is not a valid ${type.name}`, issue).pipe(
                Effect.andThen(fail(position, `The value of this field is not a valid ${type.name}`))
              ),
            onSuccess: (json) => Effect.as(spend(workOfLeaf(json)), json)
          })
        }
        case "List":
          return Effect.flatMap(
            // Counts to the length, because a value may have its own `keys` or iterator.
            read(() => Arr.isArray(value) ? { list: value, length: value.length } : undefined, position),
            (found) => {
              if (found === undefined) return fail(position, "The value of this field is not a list")
              const { length, list } = found
              const stream = streamOf(position)
              if (stream?.problem !== undefined) return fail(position, stream.problem.message, stream.problem.location && [stream.problem.location])
              const now = stream === undefined ? length : Math.min(stream.initialCount, length)
              // The application goes on after the first result, and can change the list that it gave.
              const items = now === length ? list : copyOf(list)
              const completeItems = itemsOf(type.item, items, position)
              const completion = Effect.flatMap(spend(now), () => {
                const groups = groupsOf(now)
                const [only, ...others] = groups
                return only !== undefined && others.length === 0 ? completeItems(only)
                  : Effect.map(Effect.forEach(groups, completeItems, { concurrency: "unbounded" }), Arr.flatten)
              })
              if (now === length) return completion
              return Effect.map(completion, (firstItems) => {
                kept?.unfinished.lists.push({
                  path: position.path,
                  label: stream?.label,
                  start: now,
                  length,
                  // Items that are not scanned can wait for resolvers, so each comes when it is ready.
                  together: itemPlaceOf(type.item, position) === undefined ? 1 : workTogether,
                  complete: (group) => completeLater(type.item, items, position, group)
                })
                return firstItems
              })
            }
          )
        case "Object":
          return executeSelections(type.name, value, position)
        case "Interface":
        case "Union":
          return Effect.flatMap(
            read(() => {
              const { type: object, value: inner } = (value as { readonly [definition]?: InstanceDefinition })[definition] ?? {}
              return { object, name: object?.name, inner }
            }, position),
            (instance) => {
              const [abstract, object] = [types.get(type.name), types.get(instance.name ?? "")]
              const isMember = object?.kind === "Object" && object.definition === instance.object
                && (abstract?.kind === "Interface" || abstract?.kind === "Union") && abstract.possible.has(object.name)
              if (isMember) return executeSelections(object.name, instance.inner, position)
              return logField(fieldOf(position), `A resolver returned a value that is not a valid ${type.name}`, instance.name ?? "It was not made with `as`").pipe(
                Effect.andThen(fail(position, `The value of this field is not a valid ${type.name}`))
              )
            }
          )
      }
    }

    const completeUncaught = (type: OutputDefinition<R>, value: unknown, position: Position) => {
      if (value !== null && value !== undefined) {
        return withFreshStack(position.path, completeValue(type.kind === "NonNull" ? type.inner : type, value, position))
      }
      return type.kind === "NonNull" ? fail(position, "The value of this field may not be null") : Effect.succeed(null)
    }

    const executeField = (field: FieldPlan<R>, parent: unknown, position: Position) => {
      // A type only selects from values that its fields accept. The permit
      // covers the resolver and not its children, which need permits too.
      const resolve = (args: Readonly<Record<string, unknown>>) =>
        Effect.matchEffect(withPermit(() => field.resolve(parent as never, args, reportOf(position))), {
          onFailure: () => propagate,
          onSuccess: (value) => completeUncaught(field.output, value, position)
        })
      // Without declared arguments there is nothing to decode. The resolver owns its object, so none is shared.
      const completion = field.args.size === 0 ? resolve({}) : Effect.matchEffect(whenInputsFit(turn, takeTurn, position.path.length, decodeArguments(schema, field, position.selection, options.inputs)), {
        onFailure: ({ locations, message }) => fail(position, message, locations),
        onSuccess: resolve
      })
      return catchNull(field.output, completion, position)
    }

    const passes = (check: Check, position: Position) => Effect.catch(check, ({ location, message }) => fail(position, message, [location]))

    const completeField = (type: NamedPlan<R> | undefined, typeName: string, parent: unknown, position: Position, selection: Selection): Effect.Effect<ResponseValue, Propagated, R> => {
      if (selection.field === "__typename") return Effect.succeed(typeName)
      const field = type?.kind === "Object" ? resolvedField(type, selection.field) : undefined
      if (field === undefined) return Effect.die(new Error(`${typeName} has no field ${selection.field}`))
      return executeField(field, parent, { path: [...position.path, selection.responseKey], selection, parent: typeName })
    }

    // Outside `completeFields`, because a function in there that uses the selection makes each field take memory for it, also without a check.
    const completeChecked = (check: Check, type: NamedPlan<R> | undefined, typeName: string, parent: unknown, position: Position, selection: Selection): Effect.Effect<ResponseValue, Propagated, R> => {
      const output = type?.kind === "Object" ? resolvedField(type, selection.field)?.output : undefined
      const fieldPosition = { path: [...position.path, selection.responseKey], selection, parent: typeName }
      const checked = Effect.flatMap(passes(check, fieldPosition), () => completeField(type, typeName, parent, position, selection))
      // `__typename` has no declaration, and may not be null.
      return output === undefined ? checked : catchNull(output, checked, fieldPosition)
    }

    /** Runs these fields of an object, and gives an object with only them. */
    const completeFields = (
      typeName: string,
      parent: unknown,
      position: Position,
      selected: ReadonlyArray<Selection>,
      isSerial = false
    ): Effect.Effect<ResponseMap, Propagated, R> => {
      const type = types.get(typeName)
      const complete = (selection: Selection) =>
        selection.check === undefined ? completeField(type, typeName, parent, position, selection)
          : completeChecked(selection.check, type, typeName, parent, position, selection)
      // Only fields that run at the same time get a fiber each from `Effect.forEach`.
      return Effect.map(isSerial ? Effect.forEach(selected, (selection) => inOwnFiber(complete(selection)))
        : Effect.forEach(selected, complete, { concurrency: "unbounded" }), (values) => objectOf(selected, values))
    }

    /** Leaves out the fields that come later, and remembers the object for them. */
    const completeSelected: typeof completeFields = kept === undefined ? completeFields : (typeName, parent, position, selected, isSerial) => {
      const { later, now } = divideFields(selected)
      const completion = completeFields(typeName, parent, position, now, isSerial)
      if (later.length === 0) return completion
      return Effect.map(completion, (object) => {
        kept.unfinished.objects.push({ typeName, value: parent, path: position.path, later })
        return object
      })
    }

    const executeSelections = (
      typeName: string,
      parent: unknown,
      position: Position,
      isSerial = false
    ): Effect.Effect<ResponseMap, Propagated, R> => {
      const work = Effect.flatMap(select(typeName, position), (selected) => {
        const guard = selected[0]?.guard
        return guard === undefined ? completeSelected(typeName, parent, position, selected, isSerial)
          : Effect.andThen(passes(guard, position), completeSelected(typeName, parent, position, selected.slice(1), isSerial))
      })
      return position.selection.using?.(typeName, work) ?? work
    }

    return { completeFields, errors, executeSelections, itemsOf }
  }

  // The fibers of nested values start inside each other, so none of them runs long enough for Effect to let others go first.
  // The work of a request is therefore counted, and what comes when a turn is full waits for a later one.
  const turn: Turn = { work: 0, inputs: options.inputs, inputsAfter: options.inputs.left - workPerTurn, inputsAtField: options.inputs.left }
  const waiting = makeWaiting()
  let isReleasing = false
  const release = Effect.gen(function*() {
    for (;;) {
      turn.work = 0
      turn.inputsAfter = options.inputs.left - workPerTurn
      // Each of them can start more work before the next one gets here.
      while (!isFull(turn)) {
        const next = waiting.take()
        if (next === undefined) {
          isReleasing = false
          return
        }
        turn.work += next.work
        next.resume()
      }
      yield* Effect.yieldNow
    }
  })
  // What waits can be interrupted while the rest of the request goes on, so `release` is a child of the request,
  // and an interruption cannot come between the flag and the start.
  const startRelease = Effect.uninterruptible(Effect.suspend(() => {
    if (isReleasing) return Effect.void
    isReleasing = true
    return Effect.asVoid(Effect.forkIn(release, scope))
  }))
  const takeTurn = (depth: number, work: number) =>
    Effect.suspend(() => {
      if (!isFull(turn)) {
        turn.work += work
        return Effect.void
      }
      // It waits before anything else can run, so that `release` cannot end without it.
      // One that is interrupted stays, and continues nothing when its turn comes.
      const released = Deferred.makeUnsafe<void>()
      waiting.add(depth, { work, resume: () => Deferred.doneUnsafe(released, Effect.void) })
      return isReleasing ? Deferred.await(released) : Effect.andThen(startRelease, Deferred.await(released))
    })
  const select = (typeName: string, { counted = 0, path, selection: { selections = () => [], unread = () => 0 } }: Position) =>
    Effect.suspend(() => {
      const toRead = unread(typeName)
      const work = 1 + (toRead || selections(typeName).length) - counted
      const selected = Effect.suspend(() => {
        let planned = 0
        const all = selections(typeName, (count) => {
          planned = count
        })
        // Reading the selections of the document for the first time is work too, for which these fields then do not count again.
        // `scanGroup` in scan.ts has to count the same for an object.
        return Effect.as(spend(Math.max(planned, all.reduce((sum, { guard, responseKey }) => guard === undefined ? sum + workOfField(responseKey) : sum, 0))), all)
      })
      if (work > workTogether || (work > 0 && isFull(turn))) return Effect.andThen(takeTurn(path.length, work), selected)
      turn.work += Math.max(work, 0)
      return selected
    })

  const keptFirst = parts && makeKept<R>()
  const { errors, executeSelections } = makeCompletion(keptFirst)
  const first = catchPropagated(executeSelections(
    rootNames[operation.type],
    operation.event,
    { path: [], parent: "", selection: { responseKey: "", field: "", selections: () => operation.selections } },
    operation.type === "mutation"
  ), Effect.succeed(null))
  if (parts === undefined || keptFirst === undefined) return outcomeOf(yield* first, errors, isStopped() ? tooMuch(operation.type, options.work) : undefined)

  const findStopped = () => isStopped() ? tooMuch(operation.type, options.work) : undefined
  /** Completes the fields of one part, which arrive together or not at all. */
  const completePart = ({ path, typeName, value }: LaterObject, selected: ReadonlyArray<Selection>): Effect.Effect<PartResult<R>, never, R> => {
    const kept = makeKept<R>()
    const completion = makeCompletion(kept)
    // The object counted its fields for the limit of work, but they run in this turn.
    const fields = Effect.andThen(
      takeTurn(path.length, selected.length),
      completion.completeFields(typeName, value, { path, parent: "", selection: { responseKey: "", field: "" } }, selected)
    )
    return Effect.map(catchPropagated(fields, Effect.succeed(null)), (data) => ({
      data,
      errors: data === null ? outside(completion.errors, kept.nulls) : completion.errors,
      unfinished: kept.unfinished
    }))
  }
  /** Completes items of a list that came without them. The client gets those before the first that an error left nothing of. */
  const completeLater = (type: OutputDefinition<R>, list: ReadonlyArray<unknown>, position: Position, group: Group): Effect.Effect<ItemsResult<R>, never, R> => {
    const kept = makeKept<R>()
    const completion = makeCompletion(kept)
    const end = group.start + group.length
    let lost = end
    const completeItems = completion.itemsOf(type, list, position, (index) => {
      lost = Math.min(lost, index)
    })
    const items = Effect.flatMap(spend(group.length), () => completeItems(group))
    return Effect.map(catchPropagated(items, Effect.succeed(null)), (found) => {
      const isBefore = (place: Placed) => indexIn(position.path, place) < lost
      const { lists, objects } = kept.unfinished
      return {
        items: (found ?? []).slice(0, lost - group.start),
        errors: completion.errors.filter(isBefore),
        ...(lost === end ? {} : { failure: outside(completion.errors.filter((error) => indexIn(position.path, error) === lost), kept.nulls) }),
        unfinished: { objects: objects.filter(isBefore), lists: lists.filter(isBefore) }
      }
    })
  }
  return yield* deliver({
    send: parts.send,
    left: parts.left,
    first: Effect.map(first, (data) => outcomeOf(data, errors, findStopped())),
    unfinished: keptFirst.unfinished,
    complete: completePart,
    concurrency: options.concurrency,
    scope,
    onlyFirst: parts.onlyFirst,
    stoppedByTime: stoppedByTime(operation.type, parts.timeout),
    findStopped,
    countPart: (label, path) => {
      left -= workOfPart(label, path)
    }
  })
})
