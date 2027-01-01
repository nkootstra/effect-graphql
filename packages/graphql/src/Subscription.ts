import { Duration, Effect, Exit, Fiber, identity, Layer, Result, Schema, Scope, Stream } from "effect"
import { annotationsOf, type DeprecableAnnotations } from "./Directive.ts"
import { bind, type Checked, type ExecutionResult, readRequest, refuseType, type Request, runBound, type Variables } from "./Execution.ts"
import { type Arguments, type DecodedArguments, type ErrorPolicy, mask, readArguments } from "./Field.ts"
import { definition, type Executes, marked, type SubscriptionDefinition } from "./internal/definition.ts"
import { createSource } from "./internal/execution.ts"
import { toPublicError } from "./internal/failure.ts"
import { buildServices, runInTime } from "./internal/lifetime.ts"
import type { VariableValues } from "./internal/literal.ts"
import { copyJson } from "./internal/scalars.ts"
import { observeSubscription } from "./internal/telemetry.ts"
import type { CompiledSchema } from "./Schema.ts"
import type { OutputType } from "./Type.ts"

/**
 * A root field of a subscription. `R` has the services of its source, of its resolver and of what it returns. `Q` has
 * only those of what it returns, because a query can reach the same types.
 */
export interface SubscriptionField<out R = never, out Q = R> {
  readonly [definition]: SubscriptionDefinition<R> & Executes<Q>
}

/** `args` can only be left out when `subscribe` and `resolve` expect no arguments. */
export type SubscriptionOptions<Args extends Arguments, Event, A, OutputServices, SourceError, Source, StreamError, StreamServices, E, R> =
  & DeprecableAnnotations<"FIELD_DEFINITION">
  & {
    readonly args?: Args | undefined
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

// As for `field`, arguments that are undefined have overloads of their own.
export function subscription<A, OutputServices, Event = unknown, Source = never, StreamServices = never, R = never>(
  options: SubscriptionOptions<{}, Event, A, OutputServices, never, Source, never, StreamServices, never, R> & { readonly args: undefined; readonly errors?: typeof mask | undefined }
): SubscriptionField<AllServices<OutputServices, Source, StreamServices, R>, OutputServices>
export function subscription<A, OutputServices, Event = unknown, SourceError = never, Source = never, StreamError = never, StreamServices = never, E = never, R = never>(
  options: SubscriptionOptions<{}, Event, A, OutputServices, SourceError, Source, StreamError, StreamServices, E, R> & {
    readonly args: undefined
    readonly errors: ErrorPolicy<NoInfer<SourceError | StreamError | E>>
  }
): SubscriptionField<AllServices<OutputServices, Source, StreamServices, R>, OutputServices>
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
): SubscriptionField<AllServices<OutputServices, Source, StreamServices, R>, OutputServices>
export function subscription<A, OutputServices, Event = unknown, Source = never, StreamServices = never, R = never, Args extends Arguments = {}>(
  options: SubscriptionOptions<Args, Event, A, OutputServices, never, Source, never, StreamServices, never, R> & { readonly errors: typeof mask | undefined }
): SubscriptionField<AllServices<OutputServices, Source, StreamServices, R>, OutputServices>
export function subscription<A, OutputServices, Event = unknown, Source = never, StreamServices = never, R = never, Args extends Arguments = {}>(
  options: SubscriptionOptions<Args, Event, A, OutputServices, never, Source, never, StreamServices, never, R>
): SubscriptionField<AllServices<OutputServices, Source, StreamServices, R>, OutputServices>
export function subscription<A, OutputServices, Event, SourceError, Source, StreamError, StreamServices, E, R, Args extends Arguments = {}>(
  options: SubscriptionOptions<Args, Event, A, OutputServices, SourceError, Source, StreamError, StreamServices, E, R> & {
    readonly errors?: ErrorPolicy<SourceError | StreamError | E> | undefined
  }
): SubscriptionField<AllServices<OutputServices, Source, StreamServices, R>, OutputServices> {
  const { args, errors, output, resolve, subscribe } = options
  const expose = errors === mask ? undefined : errors
  return {
    [definition]: marked({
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
    } as SubscriptionDefinition<AllServices<OutputServices, Source, StreamServices, R>>)
  }
}

/** The source of a subscription failed after the client had subscribed. No event comes after this, and `errors` is safe to send to the client. */
export class SubscriptionError extends Schema.TaggedError<SubscriptionError>()("SubscriptionError", {
  errors: Schema.Array(Schema.Struct({
    message: Schema.String,
    locations: Schema.optionalKey(Schema.Array(Schema.Struct({ line: Schema.Number, column: Schema.Number }))),
    /** The code that the `errors` policy gave. */
    extensions: Schema.optionalKey(Schema.Struct({ code: Schema.String }))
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
   * interrupted, and the result says so. By default there is no limit, as for `execute`. A time that is not longer than
   * zero is a mistake in the program, so it is a defect.
   */
  readonly timeout?: Duration.Input | undefined
}

/**
 * A copy that nobody can change. It leaves alone what is not JSON, such as an
 * instance of a class that a codec made.
 */
const freeze = (value: unknown) => copyJson(value, identity, true)

const freezeValues = (values: VariableValues): VariableValues =>
  new Map(Array.from(values, ([name, { decoded, size, source }]) => [
    name,
    { decoded: freeze(decoded), size, source: source.kind === "Variable" ? { ...source, value: freeze(source.value) } : source }
  ]))

/**
 * Runs an effect that ends with a scope. Closing the scope interrupts it, and
 * waits for that. Whoever waits for the effect is then interrupted too.
 */
const runIn = <A, E, R>(effect: Effect.Effect<A, E, R>, scope: Scope.Scope): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(Effect.forkIn(effect, scope), (fiber) =>
      Effect.onInterrupt(restore(Fiber.join(fiber)), () => Fiber.interrupt(fiber)))
  )

/**
 * Subscribes to the events that a client asks for. The success is a failed
 * `Result` with the response for the client when the subscription cannot
 * start, and otherwise a stream with one result for each event.
 *
 * The source is created once, before this returns. It is released when the
 * stream ends, for whatever reason, or when the scope closes, which interrupts
 * a stream that still runs. So the stream can only run once, while the scope is
 * open.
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
  const timeout = Duration.fromInputUnsafe(options.timeout ?? Duration.infinity)
  // Such a time would stop every subscription at once. A number that is not a number becomes zero.
  if (Duration.toMillis(timeout) <= 0) return yield* Effect.die(new Error("The `timeout` of `subscribe` is not longer than zero"))
  const prepared = yield* readRequest(schema, request)
  if (Result.isFailure(prepared)) return Result.fail({ errors: prepared.failure })
  const operation = prepared.success
  if (operation[definition].type !== "subscription") return Result.mapError(yield* refuseType(operation, "Only subscriptions are available here"), (errors) => ({ errors }))
  // The variables are decoded once, so all events have the same values. A resolver that changes one may not change it for
  // the next event, and neither may the application. A copy for each event would cost as much as the variables are large,
  // for each event of a request that the client sent once. So they share one that is frozen.
  // What a codec makes can keep a part of its input, also where nothing is frozen, so this decodes a copy too.
  const variables = copyJson(request.variables, identity) as Variables | null | undefined
  const bound = yield* bind(schema, operation, variables, freezeValues)
  if (Result.isFailure(bound)) return Result.fail({ errors: bound.failure })
  const makeOperation = bound.success

  // Without the option there are no `Services`, and this layer has none.
  const services = options.services ?? (Layer.empty as unknown as Layer.Layer<Services, E, Needs>)
  const scope = yield* Scope.fork(yield* Effect.scope)
  const start = makeOperation()
  const created = yield* Effect.flatMap(buildServices(services), (context) =>
    createSource(schema, start, start.inputs).pipe(Effect.map(Result.map(Stream.provideContext(context))), Effect.provideContext(context))).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.succeed<Checked<never>>(Result.fail([{ message: `The subscription did not start, because that took longer than ${Duration.format(timeout)}` }]))
    }),
    Scope.provide(scope),
    // Another end than a source leaves nothing that a stream could release.
    Effect.onExit((exit) => Exit.isSuccess(exit) && Result.isSuccess(exit.value) ? Effect.void : Scope.close(scope, exit))
  )
  if (Result.isFailure(created)) return Result.fail({ errors: created.failure })
  const onComplete = yield* observeSubscription(scope)

  const runEvent = (event: unknown) =>
    Effect.scoped(runInTime("subscription", Effect.flatMap(buildServices(services), (context) =>
      Effect.provideContext(runBound(schema, { ...makeOperation(), event }), context)), timeout))
  const results = created.success.pipe(
    Stream.onEnd(onComplete),
    Stream.mapError((error) => new SubscriptionError({ errors: [error] })),
    Stream.mapEffect(runEvent)
  )

  let isReady = true
  yield* Scope.addFinalizer(scope, Effect.sync(() => {
    isReady = false
  }))
  return Result.succeed(Stream.unwrap(Effect.gen(function*() {
    if (!isReady) return yield* Effect.die(new Error("The stream of a subscription can run once, while the scope of `subscribe` is open"))
    isReady = false
    yield* Effect.addFinalizer((exit) => Scope.close(scope, exit))
    // What the source acquires while it runs is added to the scope later, and therefore released first.
    const pull = yield* Scope.provide(Stream.toPull(results), scope)
    // The scope can close while the stream runs. An event may not go on with a source that is released.
    return Stream.fromPull(Effect.succeed(runIn(pull, scope)))
  })))
})
