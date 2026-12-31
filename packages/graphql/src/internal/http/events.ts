import { type Cause, type Duration, Effect, Option, Queue, Schedule, Schema, Stream } from "effect"
import { Sse } from "effect/encoding"
import { SubscriptionError } from "../../Subscription.ts"
import type { ExecutionResult } from "../execution.ts"

// The wire format is that of the GraphQL over Server-Sent Events Protocol, in its mode of distinct connections:
// https://github.com/enisdenjo/graphql-sse/blob/master/PROTOCOL.md

export const eventStream = "text/event-stream" as const

const encode = (event: "next" | "complete", data: string): string => Sse.encoder.write({ _tag: "Event", event, id: undefined, data })
const next = (result: ExecutionResult): string => encode("next", JSON.stringify(result))
/** Tells a client that nothing comes after this. One that does not get it subscribes again. */
const complete = encode("complete", "")
/** A line that clients ignore. */
const comment = ":\n\n"

/** The events for a client that gets one result. */
export const single = (result: ExecutionResult): string => next(result) + complete

interface Times {
  /** Between two lines that only show that the connection works. */
  readonly keepAlive: Duration.Duration
  /** How long a client may not read what is ready for it. */
  readonly patience: Duration.Duration
  /** How long the whole stream may take. */
  readonly lifetime: Duration.Duration
}

/**
 * Writes the results of a subscription as events. The subscription runs in the
 * scope of the request, and hands over an event when the connection takes it.
 * So the source is released when the client disconnects, and also when a
 * client stays and does not read.
 *
 * The body never fails, because a server can no longer change the response. It
 * ends without `complete` when the client can subscribe again.
 */
export const streamEvents = Effect.fnUntraced(function*<E, R>(
  results: Stream.Stream<ExecutionResult, SubscriptionError | E, R>,
  { keepAlive, lifetime, patience }: Times
) {
  // Without room for an event, so none waits here while the source goes on.
  const queue = yield* Queue.bounded<string, Cause.Done>(0)
  const send = (text: string) => Effect.timeoutOption(Queue.offer(queue, text), patience)
  // The first comment makes the server send the headers, before there is an event.
  yield* Effect.forkScoped(Effect.repeat(Queue.offer(queue, comment), { schedule: Schedule.spaced(keepAlive), while: (isOpen) => isOpen }))
  yield* results.pipe(
    Stream.map(next),
    Stream.concat(Stream.succeed(complete)),
    Stream.catchIf(Schema.is(SubscriptionError), ({ errors }) => Stream.succeed(single({ errors }))),
    Stream.mapEffect(send),
    Stream.takeWhile(Option.isSome),
    Stream.runDrain,
    Effect.timeoutOption(lifetime),
    // The error of the services is for the next request of this client, whose response can have a status for it.
    Effect.tapError((error) => Effect.logDebug("The services of a GraphQL subscription failed", error)),
    Effect.tapDefect((defect) => Effect.logError("A GraphQL subscription failed", defect)),
    Effect.exit,
    Effect.andThen(Queue.end(queue)),
    Effect.forkScoped
  )
  return Stream.encodeText(Stream.fromQueue(queue))
})
