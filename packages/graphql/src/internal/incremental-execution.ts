import { Cause, Clock, Duration, Effect, Exit, identity, Layer, Option, Queue, Result, Stream } from "effect"
import { bindInParts, type ExecutionResult, readRequest, refuseType, type Request, type Variables } from "../Execution.ts"
import type { CompiledSchema } from "../Schema.ts"
import { definition } from "./definition.ts"
import type { InitialResult, UpdateResult } from "./delivery.ts"
import { buildServices } from "./lifetime.ts"
import type { OnDecided } from "./plan.ts"
import { copyJson } from "./scalars.ts"

export interface IncrementalOptions<Services = never, E = never, Needs = never> {
  /** The services that belong to this request, such as the viewer and its loaders. They live until the last part, and no other request shares them. */
  readonly services?: Layer.Layer<Services, E, Needs> | undefined
  /** How long the whole response may take, with the building of the services. It ends nothing while the client has a result that it did not take yet. By default there is no limit. */
  readonly timeout?: Duration.Input | undefined
  /** Learns for each `@defer` and `@stream` that is planned whether it is ignored. A test needs it to compare with another engine. */
  readonly onDecided?: OnDecided | undefined
}

/**
 * Runs a query or a mutation, and gives the parts that `@defer` and `@stream`
 * ask for when they are ready. The first element is the only one when nothing
 * comes later, and has no `hasNext` then. Each run of the stream is a new
 * execution, and ending it interrupts what still runs and releases the services.
 *
 * Not public: the library does not promise parts before clients can get them
 * over HTTP.
 */
export const executeIncrementally = <R, Services = never, E = never, Needs = never>(
  schema: CompiledSchema<unknown, R>,
  request: Request,
  options: IncrementalOptions<Services, E, Needs> = {}
): Stream.Stream<ExecutionResult | InitialResult | UpdateResult, E, Exclude<R, Services> | Needs> =>
  Stream.unwrap(Effect.gen(function*() {
    const timeout = Duration.fromInputUnsafe(options.timeout ?? Duration.infinity)
    // As for `subscribe`. A number that is not a number becomes zero.
    if (Duration.toMillis(timeout) <= 0) return yield* Effect.die(new Error("The `timeout` of `executeIncrementally` is not longer than zero"))
    const prepared = yield* readRequest(schema, request)
    if (Result.isFailure(prepared)) return Stream.succeed<ExecutionResult>({ errors: prepared.failure })
    const operation = prepared.success
    if (operation[definition].type === "subscription") {
      return Result.match(yield* refuseType(operation, "Subscriptions are not available here"), {
        onFailure: (errors) => Stream.succeed<ExecutionResult>({ errors }),
        onSuccess: () => Stream.empty
      })
    }
    // The application goes on between two results, and may not change a variable that a later part reads.
    const variables = copyJson(request.variables, identity) as Variables | null | undefined
    const bound = yield* bindInParts(schema, operation, variables, options.onDecided)
    if (Result.isFailure(bound)) return Stream.succeed<ExecutionResult>({ errors: bound.failure })

    // Without room, so that each result waits for the client, and what comes after it waits too.
    const queue = yield* Queue.bounded<ExecutionResult | InitialResult | UpdateResult, E | Cause.Done>(0)
    const send = (result: ExecutionResult | InitialResult | UpdateResult) => Effect.asVoid(Queue.offer(queue, result))
    const services = options.services ?? (Layer.empty as unknown as Layer.Layer<Services, E, Needs>)
    const start = yield* Clock.currentTimeMillis
    const response = Effect.scoped(Effect.gen(function*() {
      const context = yield* Effect.timeoutOption(buildServices(services), timeout)
      const left = Duration.toMillis(timeout) - ((yield* Clock.currentTimeMillis) - start)
      if (Option.isNone(context) || left <= 0) return yield* send({ errors: [{ message: `The operation was stopped, because it took longer than ${Duration.format(timeout)}` }], data: null })
      yield* Effect.provideContext(bound.success({ send, timeout, left: Duration.millis(left) }), context.value)
    }))
    // It is interrupted when the stream ends, and releases its own services then.
    yield* Effect.forkScoped(Effect.onExit(response, (exit) => Exit.isSuccess(exit) ? Queue.end(queue) : Queue.failCause(queue, exit.cause)))
    return Stream.fromQueue(queue)
  }))
