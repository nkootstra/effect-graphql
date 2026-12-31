import { Effect, type Scope, Stream } from "effect"
import { annotationsOf, type DeprecableAnnotations } from "./Directive.ts"
import { type Arguments, type DecodedArguments, type ErrorPolicy, mask, readArguments } from "./Field.ts"
import { definition, type SubscriptionDefinition } from "./internal/definition.ts"
import { toPublicError } from "./internal/failure.ts"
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
