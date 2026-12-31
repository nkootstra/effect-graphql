import { Clock, Duration, Effect, Exit, Metric } from "effect"
import type { InvalidRequestError } from "../Execution.ts"
import type { OperationType } from "./language/ast.ts"

// A registry keeps every combination of labels that it has seen, so no label has a text that a client can choose.

/** `failed` left no data, and `stopped` needed more work than its limit. */
export type Outcome = "success" | "partial" | "failed" | "stopped"

const duration = Metric.timer("graphql_operation_duration", { description: "How long the operations took that ran" })
const refused = Metric.counter("graphql_requests_refused", { description: "Documents and variables that were refused before a resolver ran", incremental: true })
const batchSize = Metric.histogram("graphql_batch_size", {
  description: "How many requests a loader gave to its resolver together",
  boundaries: Metric.exponentialBoundaries({ start: 1, factor: 2, count: 12 })
})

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
      attributes: { "graphql.operation.type": type, ...(name === undefined ? {} : { "graphql.operation.name": name }) }
    })
  )
