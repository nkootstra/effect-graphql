import type { Duration, Layer, Stream } from "effect"
import type { DirectiveType } from "./Directive.ts"
import type { ExecutionResult, Request } from "./Execution.ts"
import { definition } from "./internal/definition.ts"
import type { InitialResult, UpdateResult } from "./internal/delivery.ts"
import * as directives from "./internal/directives.ts"
import { executeIncrementally as run } from "./internal/incremental-execution.ts"
import type { CompiledSchema } from "./Schema.ts"

export type { CompletedPart, InitialResult, PartData, PartItems, PendingPart, UpdateResult } from "./internal/delivery.ts"

/**
 * `@defer`, with which a client allows the fields of a fragment to come later
 * than the rest of the response. Clients can use it when `directives` of
 * `schema` has it.
 *
 * `executeIncrementally` sends these fields later, and so does the HTTP route
 * to a client that asks for parts. `execute` gives one complete result, which
 * the proposal allows.
 *
 * It is not in the GraphQL specification yet, and can change in a minor version
 * with [the proposal](https://github.com/graphql/graphql-spec/pull/1110).
 *
 * @experimental
 */
export const defer: DirectiveType<"FRAGMENT_SPREAD" | "INLINE_FRAGMENT"> = { [definition]: directives.defer }

/**
 * `@stream`, with which a client allows the items of a list to come later than
 * the rest of the response. Clients can use it when `directives` of `schema`
 * has it.
 *
 * `executeIncrementally` sends these items later, and so does the HTTP route
 * to a client that asks for parts. `execute` gives one complete result, which
 * the proposal allows.
 *
 * It is not in the GraphQL specification yet, and can change in a minor version
 * with [the proposal](https://github.com/graphql/graphql-spec/pull/1110).
 *
 * @experimental
 */
export const stream: DirectiveType<"FIELD"> = { [definition]: directives.stream }

/**
 * How a response in parts runs.
 *
 * @experimental
 */
export interface IncrementalOptions<Services = never, E = never, Needs = never> {
  /**
   * The services that belong to this request, such as the viewer and its loaders. They live until the last part, and no
   * other request shares them. An error of the layer fails the stream before its first result.
   */
  readonly services?: Layer.Layer<Services, E, Needs> | undefined
  /**
   * How long the whole response may take, with the building of the services and the time in which nobody takes a result.
   * After that, what still runs is interrupted, and the last result says so. By default there is no limit, as for `execute`.
   * A time that is not longer than zero is a mistake in the program, so it is a defect.
   */
  readonly timeout?: Duration.Input | undefined
}

/**
 * Runs a query or a mutation, and gives the parts that `@defer` and `@stream`
 * ask for when they are ready. The first result has the other fields and says
 * which parts will come. It is the only one, without `hasNext`, when nothing
 * comes later or the request cannot run.
 *
 * Each run of the stream is a new execution with its own services. Ending it
 * interrupts what still runs, and then releases these. Nothing new starts
 * while a result waits for whoever reads the stream. The stream ends when these
 * services are released, which is not in the `timeout`. When that fails, it
 * fails with the defect after its last result.
 *
 * Give the services of the request as an option. `Stream.provide` would share
 * them with another request when the application has built the same layer.
 *
 * This is not in the GraphQL specification yet, and can change in a minor version
 * with [the proposal](https://github.com/graphql/graphql-spec/pull/1110).
 *
 * @experimental
 */
export const executeIncrementally = <R, Services = never, E = never, Needs = never>(
  schema: CompiledSchema<unknown, R>,
  request: Request,
  options?: IncrementalOptions<Services, E, Needs>
): Stream.Stream<ExecutionResult | InitialResult | UpdateResult, E, Exclude<R, Services> | Needs> => run(schema, request, options)
