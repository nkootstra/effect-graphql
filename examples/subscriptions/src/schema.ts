import * as Gql from "@nkootstra/effect-graphql"
import { Effect } from "effect"
import { Message, Messages } from "./messages.ts"

const MessageType = Gql.object("Message", Message, {
  room: Gql.property("room", Gql.nonNull(Gql.ID)),
  text: Gql.property("text", Gql.nonNull(Gql.String))
})

export const schema = Gql.schema({
  query: {
    messages: Gql.field({
      args: { room: Gql.nonNull(Gql.ID) },
      output: Gql.nonNull(Gql.list(Gql.nonNull(MessageType))),
      resolve: (_, { room }) => Messages.use((messages) => messages.inRoom(room))
    })
  },
  mutation: {
    sendMessage: Gql.field({
      args: { room: Gql.nonNull(Gql.ID), text: Gql.nonNull(Gql.String) },
      output: Gql.nonNull(MessageType),
      resolve: (_, message) => Effect.as(Messages.use((messages) => messages.send(message)), message)
    })
  },
  subscription: {
    messageAdded: Gql.subscription({
      args: { room: Gql.nonNull(Gql.ID) },
      output: Gql.nonNull(MessageType),
      // Runs once, when a client subscribes, and gives the events.
      subscribe: ({ room }) => Messages.use((messages) => messages.added(room)),
      // Runs for each event.
      resolve: (message) => Effect.succeed(message)
    })
  }
})
