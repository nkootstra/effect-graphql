import { type Context, Duration, Effect, Layer, type Scope } from "effect"
import type { ExecutionResult } from "./execution.ts"
import type { OperationType } from "./language/ast.ts"

/**
 * Builds the services of one operation in the scope of the caller. They get a
 * memo map of their own. The one of the context would give this operation what
 * the application built from the same layer, and then two users could share it.
 */
export const buildServices = <Services, E, Needs>(layer: Layer.Layer<Services, E, Needs>): Effect.Effect<Context.Context<Services>, E, Needs | Scope.Scope> =>
  Effect.gen(function*() {
    return yield* Layer.buildWithMemoMap(layer, yield* Layer.makeMemoMap, yield* Effect.scope)
  })

/** Says that a deadline ended an operation. */
export const stoppedByTime = (type: OperationType, timeout: Duration.Duration): string =>
  `The operation was stopped, because it took longer than ${Duration.format(timeout)}${type === "mutation" ? ". What it wrote before that is not undone" : ""}`

/** A deadline ends an operation in the same way as `limits.work`: some of it has run, so there is `data`. */
export const stopped = (type: OperationType, timeout: Duration.Duration): ExecutionResult => ({ errors: [{ message: stoppedByTime(type, timeout) }], data: null })

/** Interrupts an operation after some time. The result then says so, and waits for its finalizers. */
export const runInTime = <E, R>(type: OperationType, operation: Effect.Effect<ExecutionResult, E, R>, timeout: Duration.Duration): Effect.Effect<ExecutionResult, E, R> =>
  Effect.timeoutOrElse(operation, { duration: timeout, orElse: () => Effect.succeed(stopped(type, timeout)) })
