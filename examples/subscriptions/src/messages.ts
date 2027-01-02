/** The application: messages in rooms. This file knows nothing about GraphQL or HTTP. */
import { Context, Effect, Layer, PubSub, Schema, type Scope, Stream } from "effect"

export const Message = Schema.Struct({ room: Schema.String, text: Schema.String })
export interface Message extends Schema.Schema.Type<typeof Message> {}

export class Messages extends Context.Service<Messages, {
  readonly inRoom: (room: string) => Effect.Effect<ReadonlyArray<Message>>
  readonly send: (message: Message) => Effect.Effect<void>
  /** The messages that are sent to a room from now on, until the scope closes. */
  readonly added: (room: string) => Effect.Effect<Stream.Stream<Message>, never, Scope.Scope>
}>()("example/Messages") {
  static readonly layer = Layer.effect(Messages, Effect.gen(function*() {
    // Keeps the last 100 of all rooms for each subscriber that is slow, and drops older ones. Without a limit, one of these could fill the memory.
    const added = yield* PubSub.sliding<Message>(100)
    const sent: Array<Message> = []
    return Messages.of({
      inRoom: (room) => Effect.sync(() => sent.filter((message) => message.room === room)),
      send: (message) =>
        Effect.suspend(() => {
          sent.push(message)
          return PubSub.publish(added, message)
        }),
      added: (room) =>
        Effect.map(PubSub.subscribe(added), (events) => Stream.filter(Stream.fromSubscription(events), (message) => message.room === room))
    })
  }))
}
