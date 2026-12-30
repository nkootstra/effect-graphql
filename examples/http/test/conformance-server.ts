import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import * as Gql from "@nkootstra/effect-graphql"
import { ByteSize, Data, Effect, Layer, ManagedRuntime } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { graphqlRoute } from "../src/route.ts"

const errors = () => ({ message: "This field always fails" })

class Broken extends Data.TaggedError("Broken") {}

/** Serves the schema of the shared HTTP cases with the route of this example, as far as the library can declare it. */
export const startConformanceServer = async (bodyLimit: number) => {
  const calls: Array<"query" | "mutation"> = []
  const answer = <A, E>(result: Effect.Effect<A, E>, operation: "query" | "mutation" = "query") => Effect.suspend(() => {
    calls.push(operation)
    return result
  })
  const fail = answer(Effect.fail(new Broken()))
  const schema = Gql.schema({
    query: {
      health: Gql.field({ output: Gql.nonNull(Gql.String), resolve: () => answer(Effect.succeed("ok")) }),
      broken: Gql.field({ output: Gql.String, resolve: () => fail, errors }),
      required: Gql.field({ output: Gql.nonNull(Gql.String), resolve: () => fail, errors }),
      echo: Gql.field({ args: { text: Gql.nonNull(Gql.String) }, output: Gql.String, resolve: (_, { text }) => answer(Effect.succeed(text)) })
    },
    mutation: {
      touch: Gql.field({ output: Gql.nonNull(Gql.Boolean), resolve: () => answer(Effect.succeed(true), "mutation") })
    }
  })
  const runtime = ManagedRuntime.make(
    HttpRouter.serve(graphqlRoute(schema, { path: "/graphql", request: Layer.empty, maxBodySize: ByteSize.bytes(bodyLimit) }), {
      disableLogger: true,
      disableListenLog: true
    }).pipe(Layer.provideMerge(NodeHttpServer.layerTest))
  )
  const { address } = await runtime.runPromise(HttpServer.HttpServer)
  return { url: `${HttpServer.formatAddress(address)}/graphql`, calls: () => calls, close: () => runtime.dispose() }
}
