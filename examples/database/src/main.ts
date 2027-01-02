/** The host: the only file that knows about Node and starts a runtime. */
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import * as GqlHttp from "@nkootstra/effect-graphql/http"
import { Config, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { createServer } from "node:http"
import { Accounts } from "./accounts.ts"
import { Database } from "./database.ts"
import { schema, UserLoader } from "./schema.ts"

const server = NodeHttpServer.layerConfig(createServer, {
  host: Config.succeed("127.0.0.1"),
  port: Config.Int("PORT").pipe(Config.withDefault(4000))
})

// Each request has a loader of its own.
GqlHttp.route(schema, { path: "/graphql", services: UserLoader.layer }).pipe(
  // Built once, when the server starts, and shared by all requests.
  HttpRouter.provideRequest(Accounts.layer.pipe(Layer.provide(Database))),
  HttpRouter.serve,
  Layer.provide(server),
  Layer.launch,
  NodeRuntime.runMain
)
