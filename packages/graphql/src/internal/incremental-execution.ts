import { type Cause, Clock, Deferred, Duration, Effect, Exit, identity, Layer, Option, Queue, Result, Stream } from "effect"
import { bindInParts, type ExecutionResult, readRequest, type Request, type Variables } from "../Execution.ts"
import type { IncrementalOptions } from "../Incremental.ts"
import type { CompiledSchema } from "../Schema.ts"
import type { InitialResult, UpdateResult } from "./delivery.ts"
import type { PartsOptions } from "./execution.ts"
import type { OperationType } from "./language/ast.ts"
import { buildServices, stopped } from "./lifetime.ts"
import type { OnDecided } from "./plan.ts"
import { copyJson } from "./scalars.ts"

type AnyResult = ExecutionResult | InitialResult | UpdateResult

/**
 * Runs an operation that is checked, and gives its results when they are ready.
 * Each run of the stream is a new execution, and ending it interrupts what
 * still runs and releases the services.
 *
 * A client that does not take a result holds up nothing after the `timeout`.
 * The execution has ended then, and the stream only has that result and the
 * last one, which says that the time was over.
 */
export const respond = <R, Services = never, E = never, Needs = never>(
  run: (parts: PartsOptions) => Effect.Effect<void, never, R>,
  { onlyFirst = false, services, timeout, type }: {
    readonly type: OperationType
    readonly services: Layer.Layer<Services, E, Needs> | undefined
    readonly timeout: Duration.Duration
    /** Whether nobody wants what comes after the first result. Ending the stream there would count as an interruption. */
    readonly onlyFirst?: boolean
  }
): Stream.Stream<AnyResult, E, Exclude<R, Services> | Needs> =>
  Stream.unwrap(Effect.gen(function*() {
    // It never has more than two results, because the execution waits until the client has taken one.
    const queue = yield* Queue.unbounded<readonly [AnyResult, Deferred.Deferred<void>], E | Cause.Done>()
    const send = Effect.fnUntraced(function*(result: AnyResult) {
      const taken = yield* Deferred.make<void>()
      yield* Queue.offer(queue, [result, taken])
      return Deferred.await(taken)
    })
    // Without the option there are no `Services`, and this layer has none.
    const layer = services ?? (Layer.empty as unknown as Layer.Layer<Services, E, Needs>)
    const start = yield* Clock.currentTimeMillis
    const execution = Effect.scoped(Effect.gen(function*() {
      const context = yield* Effect.timeoutOption(buildServices(layer), timeout)
      const left = Duration.toMillis(timeout) - ((yield* Clock.currentTimeMillis) - start)
      if (Option.isNone(context) || left <= 0) {
        yield* send(stopped(type, timeout))
        return
      }
      yield* Effect.provideContext(run({ send, timeout, left: Duration.millis(left), onlyFirst }), context.value)
    }))
    // It is interrupted when the stream ends, and releases its own services then.
    yield* Effect.forkScoped(Effect.onExit(execution, (exit) => Exit.isSuccess(exit) ? Queue.end(queue) : Queue.failCause(queue, exit.cause)))
    return Stream.mapEffect(Stream.fromQueue(queue), ([result, taken]) => Effect.as(Deferred.succeed(taken, undefined), result))
  }))

/** `executeIncrementally` of the library, with what only a test needs. */
export const executeIncrementally = <R, Services = never, E = never, Needs = never>(
  schema: CompiledSchema<unknown, R>,
  request: Request,
  options: IncrementalOptions<Services, E, Needs> & {
    /** Learns for each `@defer` and `@stream` that is planned whether it is ignored, to compare with another engine. */
    readonly onDecided?: OnDecided | undefined
  } = {}
): Stream.Stream<AnyResult, E, Exclude<R, Services> | Needs> =>
  Stream.unwrap(Effect.gen(function*() {
    const timeout = Duration.fromInputUnsafe(options.timeout ?? Duration.infinity)
    // As for `subscribe`. A number that is not a number becomes zero.
    if (Duration.toMillis(timeout) <= 0) return yield* Effect.die(new Error("The `timeout` of `executeIncrementally` is not longer than zero"))
    const prepared = yield* readRequest(schema, request)
    if (Result.isFailure(prepared)) return Stream.succeed<ExecutionResult>({ errors: prepared.failure })
    // The application goes on between two results, and may not change a variable that a later part reads.
    const variables = copyJson(request.variables, identity) as Variables | null | undefined
    const bound = yield* bindInParts(schema, prepared.success, variables, options.onDecided)
    return Result.isFailure(bound) ? Stream.succeed<ExecutionResult>({ errors: bound.failure }) : respond(bound.success, { type: prepared.success.type, services: options.services, timeout })
  }))
