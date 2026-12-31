import { Duration, Effect, Exit, identity, Layer, Result, Schema, Scope, Stream } from "effect"
import { annotationsOf, type DeprecableAnnotations } from "./Directive.ts"
import { bind, type Checked, type ExecutionResult, readRequest, refuseType, type Request, runBound, type Variables } from "./Execution.ts"
import { type Arguments, type DecodedArguments, type ErrorPolicy, mask, readArguments } from "./Field.ts"
import { definition, type SubscriptionDefinition } from "./internal/definition.ts"
import { createSource } from "./internal/execution.ts"
import { toPublicError } from "./internal/failure.ts"
import { buildServices, runInTime } from "./internal/lifetime.ts"
import { copyJson } from "./internal/scalars.ts"
import type { CompiledSchema } from "./Schema.ts"
import type { OutputType } from "./Type.ts"

/** A root field of a subscription. `R` has the services of its source, of its resolver and of what it returns. */
export interface SubscriptionField<out R = never> {
  readonly [definition]: SubscriptionDefinition<R>
}

/** `args` can only be left out when `subscribe` and `resolve` expect no arguments. */
export type SubscriptionOptions<Args extends Arguments, Event, A, OutputServices, SourceError, Source, StreamError, StreamServices, E, R> =
  & DeprecableAnnotations<"FIELD_DEFINITION">
  & {
    readonly args?: Args
    readonly output: OutputType<A, OutputServices>
    /**
     * Creates the source of the events, once for each subscription. What it
     * acquires in its scope is released when the subscription ends.
     */
    readonly subscribe: (args: DecodedArguments<Args>) => Effect.Effect<Stream.Stream<Event, StreamError, StreamServices>, SourceError, Source>
    /** Gives the value of the field for one event. An error is in the result of that event, and the next event still comes. */
    readonly resolve: (event: Event, args: DecodedArguments<Args>) => Effect.Effect<A, E, R>
  }
  & ({} extends Args ? unknown : { readonly args: Args })

/** The services of a subscription. The library provides the scope of its source. */
type AllServices<OutputServices, Source, StreamServices, R> = OutputServices | Exclude<Source, Scope.Scope> | StreamServices | R

/**
 * A field that a client can subscribe to. `subscribe` creates a `Stream` of
 * events, and `resolve` runs for each of them, as the root of an operation of
 * its own.
 *
 * When any of the three can fail, `errors` says what clients learn: `mask` for
 * nothing, or a function that returns the public error.
 */
export function subscription<A, OutputServices, Event = unknown, SourceError = never, Source = never, StreamError = never, StreamServices = never, E = never, R = never, Args extends Arguments = {}>(
  options: SubscriptionOptions<Args, Event, A, OutputServices, SourceError, Source, StreamError, StreamServices, E, R> & {
    readonly errors: ErrorPolicy<NoInfer<SourceError | StreamError | E>>
  }
): SubscriptionField<AllServices<OutputServices, Source, StreamServices, R>>
export function subscription<A, OutputServices, Event = unknown, Source = never, StreamServices = never, R = never, Args extends Arguments = {}>(
  options: SubscriptionOptions<Args, Event, A, OutputServices, never, Source, never, StreamServices, never, R>
): SubscriptionField<AllServices<OutputServices, Source, StreamServices, R>>
export function subscription<A, OutputServices, Event, SourceError, Source, StreamError, StreamServices, E, R, Args extends Arguments = {}>(
  options: SubscriptionOptions<Args, Event, A, OutputServices, SourceError, Source, StreamError, StreamServices, E, R> & {
    readonly errors?: ErrorPolicy<SourceError | StreamError | E>
  }
): SubscriptionField<AllServices<OutputServices, Source, StreamServices, R>> {
  const { args, errors, output, resolve, subscribe } = options
  const expose = errors === mask ? undefined : errors
  return {
    [definition]: {
      args: readArguments(args),
      output: output?.[definition],
      ...annotationsOf(options),
      // The executor decodes each argument with the type declared here, and gives `resolve` only events of `subscribe`.
      // TypeScript can follow neither.
      resolve: (event, decoded, report) =>
        Effect.suspend(() => resolve(event, decoded as DecodedArguments<Args>)).pipe(Effect.catchCause(toPublicError(expose, report))),
      subscribe: (decoded, report) =>
        Effect.suspend(() => subscribe(decoded as DecodedArguments<Args>)).pipe(
          Effect.map(Stream.catchCause((cause) => Stream.fromEffect(toPublicError(expose, report)(cause)))),
          Effect.catchCause(toPublicError(expose, report))
        )
    } as SubscriptionDefinition<AllServices<OutputServices, Source, StreamServices, R>>
  }
}

/** The source of a subscription failed after the client had subscribed. No event comes after this, and `errors` is safe to send to the client. */
export class SubscriptionError extends Schema.TaggedError<SubscriptionError>()("SubscriptionError", {
  errors: Schema.Array(Schema.Struct({
    message: Schema.String,
    locations: Schema.optionalKey(Schema.Array(Schema.Struct({ line: Schema.Number, column: Schema.Number })))
  }))
}) {
  override get message(): string {
    return this.errors.map(({ message }) => message).join("\n")
  }
}

/** How the operations of a subscription run. */
export interface SubscribeOptions<Services = never, E = never, Needs = never> {
  /**
   * The services that belong to one operation, such as the viewer and its loaders. The layer is built once for the
   * source, which keeps these services until the subscription ends, and again for each event. So nothing that a loader
   * remembers of one event reaches the next. An error for the source fails `subscribe`, and one for an event ends the stream.
   */
  readonly services?: Layer.Layer<Services, E, Needs> | undefined
  /**
   * How long the source may take to be created, and then how long the operation of each event may run. After that it is
   * interrupted, and the result says so. By default there is no limit, as for `execute`.
   */
  readonly timeout?: Duration.Input | undefined
}

/** It leaves alone what is not JSON, which only a program can give. */
const copyVariables = (variables: Request["variables"]) => copyJson(variables, identity) as Variables

/**
 * Subscribes to the events that a client asks for. The success is a failed
 * `Result` with the response for the client when the subscription cannot
 * start, and otherwise a stream with one result for each event.
 *
 * The source is created once, before this returns. It is released when the
 * stream ends, for whatever reason, or else when the scope closes. So the
 * stream can only run once, while the scope is open.
 *
 * Each event runs as an operation of its own, with its own limits. An error of
 * one event is in its result, and the stream goes on. It asks the source for
 * the next event when the result of the last one is taken, so a slow consumer
 * slows down the source.
 *
 * The stream ends when the source ends. It fails with a `SubscriptionError`
 * when the source fails.
 */
export const subscribe = Effect.fn("GraphQL.subscribe")(function*<R, Services = never, E = never, Needs = never>(
  schema: CompiledSchema<R>,
  request: Request,
  options: SubscribeOptions<Services, E, Needs> = {}
): Effect.fn.Return<
  Result.Result<Stream.Stream<ExecutionResult, SubscriptionError | E, Exclude<R, Services> | Needs>, ExecutionResult>,
  E,
  Exclude<R, Services> | Needs | Scope.Scope
> {
  const prepared = yield* readRequest(schema, request)
  if (Result.isFailure(prepared)) return Result.fail({ errors: prepared.failure })
  const operation = prepared.success
  if (operation[definition].type !== "subscription") return Result.mapError(yield* refuseType(operation, "Only subscriptions are available here"), (errors) => ({ errors }))
  // The codec of a custom scalar can return a part of a variable itself. A resolver that changes it may not change it for
  // the next event, and neither may the application, so each run gets a copy of what the client sent.
  const variables = copyVariables(request.variables)
  const bindCopy = Effect.suspend(() => bind(schema, operation, copyVariables(variables)))
  const bound = yield* bindCopy
  if (Result.isFailure(bound)) return Result.fail({ errors: bound.failure })

  const timeout = Duration.fromInputUnsafe(options.timeout ?? Duration.infinity)
  // Without the option there are no `Services`, and this layer has none.
  const services = options.services ?? (Layer.empty as unknown as Layer.Layer<Services, E, Needs>)
  const scope = yield* Scope.fork(yield* Effect.scope)
  const created = yield* Effect.flatMap(buildServices(services), (context) =>
    createSource(schema, bound.success, bound.success.inputs).pipe(Effect.map(Result.map(Stream.provideContext(context))), Effect.provideContext(context))).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.succeed<Checked<never>>(Result.fail([{ message: `The subscription did not start, because that took longer than ${Duration.format(timeout)}` }]))
    }),
    Scope.provide(scope),
    // Another end than a source leaves nothing that a stream could release.
    Effect.onExit((exit) => Exit.isSuccess(exit) && Result.isSuccess(exit.value) ? Effect.void : Scope.close(scope, exit))
  )
  if (Result.isFailure(created)) return Result.fail({ errors: created.failure })
  const events = created.success

  let isReady = true
  yield* Scope.addFinalizer(scope, Effect.sync(() => {
    isReady = false
  }))
  const source = Stream.unwrap(Effect.gen(function*() {
    if (!isReady) return yield* Effect.die(new Error("The stream of a subscription can run once, while the scope of `subscribe` is open"))
    isReady = false
    // What the source acquires while it runs is added later, and therefore released before this.
    yield* Effect.addFinalizer((exit) => Scope.close(scope, exit))
    return events
  }))
  const runEvent = (event: unknown) =>
    Effect.scoped(runInTime("subscription", Effect.gen(function*() {
      const context = yield* buildServices(services)
      const again = yield* bindCopy
      if (Result.isFailure(again)) return { errors: again.failure }
      return yield* Effect.provideContext(runBound(schema, { ...again.success, event }), context)
    }), timeout))
  return Result.succeed(source.pipe(
    Stream.mapError((error) => new SubscriptionError({ errors: [error] })),
    Stream.mapEffect(runEvent)
  ))
})
