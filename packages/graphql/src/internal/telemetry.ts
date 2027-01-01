import { Cause, Clock, Duration, Effect, Exit, Metric, Scope } from "effect"
import type { InvalidRequestError } from "../Execution.ts"
import type { OperationType } from "./language/ast.ts"

// A registry keeps every combination of labels that it has seen, so no label has a text that a client can choose.

/** `failed` left no data, and `stopped` needed more work than its limit. `interrupted` is for a response in parts whose time was over. */
export type Outcome = "success" | "partial" | "failed" | "stopped" | "interrupted"

const duration = Metric.timer("graphql_operation_duration", { description: "How long the operations took that ran" })
const refused = Metric.counter("graphql_requests_refused", { description: "Documents and variables that were refused before a resolver ran", incremental: true })
const batchSize = Metric.histogram("graphql_batch_size", {
  description: "How many requests a loader gave to its resolver together",
  boundaries: Metric.exponentialBoundaries({ start: 1, factor: 2, count: 12 })
})

const open = Metric.gauge("graphql_subscriptions_open", { description: "Subscriptions whose source is open" })
const subscriptionDuration = Metric.timer("graphql_subscription_duration", { description: "How long the subscriptions were open that ended" })

export const countRefused = (reason: InvalidRequestError["phase"] | "operation" | "variables" | "work"): Effect.Effect<void> =>
  Metric.update(Metric.withAttributes(refused, { reason }), 1)

export const recordBatch = (size: number): Effect.Effect<void> => Metric.update(batchSize, size)

/** Runs an operation in a span of its own, and records how long it took and how it ended. */
export const observeOperation = <A, E, R>(
  { name, type }: { readonly name: string | undefined; readonly type: OperationType },
  operation: Effect.Effect<readonly [Outcome, A], E, R>
): Effect.Effect<A, E, R> =>
  Effect.flatMap(Clock.currentTimeNanos, (start) =>
    Effect.onExit(operation, (exit) =>
      Effect.flatMap(Clock.currentTimeNanos, (end) => {
        const outcome = Exit.isSuccess(exit) ? exit.value[0] : Exit.hasInterrupts(exit) ? "interrupted" : "defect"
        return Effect.andThen(
          Effect.annotateCurrentSpan("graphql.operation.outcome", outcome),
          Metric.update(Metric.withAttributes(duration, { type, outcome }), Duration.nanos(end - start))
        )
      }))).pipe(
    Effect.map(([, result]) => result),
    Effect.withSpan("GraphQL.operation", {
      // It would name this line for each operation. When `execute` runs it, the span of `execute` has the line of the caller.
      captureStackTrace: false,
      attributes: { "graphql.operation.type": type, ...(name === undefined ? {} : { "graphql.operation.name": name }) }
    })
  )

/**
 * Counts a subscription as open until its scope closes, and then records how
 * long it was open and why it ended. The effect in the result says that the
 * source has no more events, which the exit of the scope cannot tell apart
 * from a consumer that has enough.
 *
 * An interruption between counting it and adding the finalizer would leave it
 * open for good, so there is none here.
 */
export const observeSubscription = Effect.fnUntraced(function*(scope: Scope.Scope) {
  let isComplete = false
  // Whoever closes the scope can have other attributes for metrics, and then the number would go down in another series.
  const context = yield* Effect.context()
  const start = yield* Clock.currentTimeNanos
  yield* Metric.modify(open, 1)
  yield* Scope.addFinalizerExit(scope, (exit) =>
    Effect.flatMap(Clock.currentTimeNanos, (end) => {
      const outcome = Exit.isSuccess(exit) ? isComplete ? "complete" : "interrupted"
        : Cause.hasInterrupts(exit.cause) ? "interrupted" : Cause.hasDies(exit.cause) ? "defect" : "failed"
      return Effect.andThen(
        Metric.modify(open, -1),
        Metric.update(Metric.withAttributes(subscriptionDuration, { outcome }), Duration.nanos(end - start))
      )
    }).pipe(Effect.provideContext(context)))
  return Effect.sync(() => {
    isComplete = true
  })
}, Effect.uninterruptible)
