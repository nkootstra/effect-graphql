import { Array as Arr, Cause, Effect, Exit, Fiber, Semaphore } from "effect"
import type { CompiledSchema } from "../Schema.ts"
import { decodeDefault, type InputBudget, describeProblem } from "./coercion.ts"
import {
  definition,
  type NullableDefinition,
  type OutputDefinition,
  type PublicError
} from "./definition.ts"
import { toPublicError } from "./failure.ts"
import type { Location, Operation, Selection } from "./operation.ts"
import { absentIn, argumentsOf, recordOf } from "./record.ts"
import type { FieldPlan } from "./registry.ts"

export type ResponseValue = null | string | number | boolean | ReadonlyArray<ResponseValue> | ResponseMap
export interface ResponseMap {
  readonly [responseKey: string]: ResponseValue
}

export interface ResponseError extends PublicError {
  /** Where the field is in `data`. Absent when the request did not run. */
  readonly path?: ReadonlyArray<string | number>
  /** Where the cause is in the document. */
  readonly locations?: ReadonlyArray<Location>
}

/** What a client receives. It has the shape and the order of keys that the GraphQL specification describes. */
export interface ExecutionResult {
  /** Absent when nothing failed. */
  readonly errors?: ReadonlyArray<ResponseError>
  /** Absent when the request did not run, and `null` when an error left nothing of the data. */
  readonly data?: ResponseMap | null
}

export interface ExecutionOptions {
  /** How many resolvers of one request may run at the same time, at least 1. */
  readonly concurrency: number
  /** Shared with the decoding of the variables and arguments of the same request. */
  readonly inputs: InputBudget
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
}

/** Effect turns a failure into a defect when a sibling that it cancelled adds one, by a finalizer that dies. */
const isPropagated = (reason: Cause.Reason<Propagated>) =>
  Cause.isFailReason(reason) || (Cause.isDieReason(reason) && reason.defect === propagated)

/** Turns a failure into `null`. The response has its error already, and the log gets the defects of cancelled siblings. */
const propagatedToNull = <A, R>(completion: Effect.Effect<A, Propagated, R>): Effect.Effect<A | null, never, R> =>
  Effect.catchCause(completion, (cause) => {
    const others = Cause.fromReasons<never>(
      cause.reasons.flatMap((reason) => Cause.isFailReason(reason) || isPropagated(reason) ? [] : [reason])
    )
    if (!cause.reasons.some(isPropagated)) return Effect.failCause(others)
    return Effect.as(
      Cause.hasDies(others) ? Effect.logError("A cancelled GraphQL field failed to clean up", others) : Effect.void,
      null
    )
  })

/** Turns a failure below a nullable type into `null`, and lets it pass a type that is not nullable. */
const catchAtNullable = <R>(
  type: OutputDefinition<R>,
  completion: Effect.Effect<ResponseValue, Propagated, R>
): Effect.Effect<ResponseValue, Propagated, R> => type.kind === "NonNull" ? completion : propagatedToNull(completion)

/** Interrupting a fiber drops the defects of its finalizers. This raises them in the fiber that interrupted it. */
const onlyDefects = <A, E>(exit: Exit.Exit<A, E>): Effect.Effect<void> => {
  const defects = Exit.isFailure(exit) ? exit.cause.reasons.filter(Cause.isDieReason) : []
  return defects.length === 0 ? Effect.void : Effect.failCause(Cause.fromReasons<never>(defects))
}

/**
 * The fibers of nested values start, end and are interrupted inside each other,
 * so depth uses up the stack of JavaScript. Every so many levels this continues
 * on a new one, for each of the three.
 */
const withFreshStack = <A, E, R>(path: Position["path"], completion: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  path.length % 32 !== 0 ? completion : Effect.uninterruptibleMask((restore) =>
    // The scheduler starts the fiber later, and not inside this one.
    Effect.flatMap(Effect.forkChild(restore(completion)), (fiber) =>
      restore(Fiber.join(fiber)).pipe(
        Effect.onInterrupt(() => Effect.yieldNow.pipe(Effect.andThen(Fiber.interrupt(fiber)), Effect.andThen(Fiber.await(fiber)), Effect.flatMap(onlyDefects))),
        Effect.ensuring(Effect.yieldNow)
      ))
  )

/**
 * Runs an operation. The result has every field error that occurred; the
 * Effect itself never fails.
 *
 * Siblings run concurrently. A failure ends the siblings that it makes useless,
 * because they are below the value that becomes null, and no others. That is
 * the fail-fast behavior of `Effect.forEach`, which also awaits the finalizers
 * of what it interrupts.
 *
 * An operation that does not fit the schema is a mistake of its author, not of
 * the client, and therefore a defect.
 */
export const execute = Effect.fnUntraced(function*<R>(
  schema: CompiledSchema<R>,
  operation: Operation,
  options: ExecutionOptions
): Effect.fn.Return<ExecutionResult, never, R> {
  const types = schema[definition]
  // One request cannot use the permits of another.
  const permits = yield* Semaphore.make(options.concurrency)
  const errors: Array<ResponseError> = []

  const record = ({ path, selection }: Position, locations = selection.locations) => ({ message }: PublicError) => {
    errors.push({ message, path, ...(locations === undefined ? {} : { locations }) })
  }

  // Siblings that are ready to continue may fail in the same turn of the
  // scheduler. They get to record that before this failure interrupts them.
  // A sibling that needs another turn is cancelled, which the specification allows.
  const propagate = Effect.andThen(Effect.yieldNow, Effect.fail<Propagated>(propagated))

  const fail = (position: Position, message: string, locations?: ReadonlyArray<Location>): Effect.Effect<never, Propagated> =>
    Effect.suspend(() => {
      record(position, locations)({ message })
      return propagate
    })

  const decodeArguments = (field: FieldPlan<R>, position: Position) =>
    Effect.gen(function*() {
      const decoded: Array<readonly [string, unknown]> = []
      const { args = new Map<string, never>(), locations } = position.selection
      // A query can select a field in very many places, and each of these has the same arguments. All of them for each object would multiply the response.
      const first = locations?.slice(0, 1)
      for (const [name, given] of args) {
        const value = yield* Effect.catch(given, (problem) =>
          fail(position, `Argument ${describeProblem(name, problem)}`, problem.location === undefined ? first : [problem.location]))
        decoded.push([name, value])
      }
      const { defaulted, required } = absentIn(field.args)
      for (const [name] of required) if (!args.has(name)) return yield* fail(position, `Argument "${name}" is required`, first)
      for (const [name, { defaultInput, type }] of defaulted) {
        if (args.has(name)) continue
        // Compilation decoded it once, but a codec of the application may change its mind.
        decoded.push([name, yield* Effect.catch(decodeDefault(types, type, defaultInput, options.inputs), (problem) => fail(position, `Argument ${describeProblem(name, problem)}`, first))])
      }
      return argumentsOf(field.args, decoded)
    })

  /** Reads a part of a value that a resolver returned. That can run code of the application, such as a getter. */
  const read = <A>(part: () => A, position: Position) =>
    Effect.sync(part).pipe(
      Effect.catchCause(toPublicError(undefined, record(position))),
      Effect.catch(() => propagate)
    )

  const completeValue = (
    type: NullableDefinition<R>,
    value: unknown,
    position: Position
  ): Effect.Effect<ResponseValue, Propagated, R> => {
    switch (type.kind) {
      case "Scalar":
      case "Enum":
        return Effect.catch(type.encode(value), (issue) =>
          Effect.logError(`A resolver returned a value that is not a valid ${type.name}`, issue).pipe(
            Effect.andThen(fail(position, `The value of this field is not a valid ${type.name}`))
          ))
      case "List":
        return Effect.flatMap(
          // Counts to the length, because a value may have its own `keys` or iterator.
          read(() => Arr.isArray(value) ? { list: value, indexes: Array.from({ length: value.length }, (_, index) => index) } : undefined, position),
          (found) =>
            found === undefined
              ? fail(position, "The value of this field is not a list")
              : Effect.forEach(found.indexes, (index) => {
                const itemPosition = { ...position, path: [...position.path, index] }
                return read((): unknown => found.list[index], itemPosition).pipe(
                  Effect.flatMap((item) => completeUncaught(type.item, item, itemPosition)),
                  (completion) => catchAtNullable(type.item, completion)
                )
              }, { concurrency: "unbounded" })
        )
      case "Object":
        return executeSelections(type.name, value, position.selection.selections ?? [], position.path)
    }
  }

  const completeUncaught = (type: OutputDefinition<R>, value: unknown, position: Position) => {
    if (value !== null && value !== undefined) {
      return withFreshStack(position.path, completeValue(type.kind === "NonNull" ? type.inner : type, value, position))
    }
    return type.kind === "NonNull" ? fail(position, "The value of this field may not be null") : Effect.succeed(null)
  }

  const executeField = (field: FieldPlan<R>, parent: unknown, position: Position) =>
    decodeArguments(field, position).pipe(
      Effect.flatMap((args) =>
        // A type only selects from values that its fields accept. The permit
        // covers the resolver and not its children, which need permits too.
        permits.withPermit(field.resolve(parent as never, args, record(position))).pipe(Effect.catch(() => propagate))
      ),
      Effect.flatMap((value) => completeUncaught(field.output, value, position)),
      (completion) => catchAtNullable(field.output, completion)
    )

  const executeSelections = (
    typeName: string,
    parent: unknown,
    selections: ReadonlyArray<Selection>,
    path: Position["path"]
  ): Effect.Effect<ResponseMap, Propagated, R> => {
    const type = types.get(typeName)
    return Effect.forEach(
      selections,
      (selection) => {
        const field = type?.kind === "Object" ? type.fields.get(selection.field) : undefined
        if (field === undefined) return Effect.die(new Error(`${typeName} has no field ${selection.field}`))
        return Effect.map(
          executeField(field, parent, { path: [...path, selection.responseKey], selection }),
          (value) => [selection.responseKey, value] as const
        )
      },
      { concurrency: "unbounded" }
    ).pipe(Effect.map(recordOf))
  }

  const data = yield* propagatedToNull(executeSelections("Query", undefined, operation.selections, []))
  return errors.length === 0 ? { data } : { errors, data }
})
