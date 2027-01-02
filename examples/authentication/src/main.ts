/** The host: the only file that knows about Node and starts a runtime. */
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Config, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { createServer } from "node:http"
import { app } from "./app.ts"
import { Sessions, Users } from "./users.ts"

const server = NodeHttpServer.layerConfig(createServer, {
  host: Config.succeed("127.0.0.1"),
  port: Config.Int("PORT").pipe(Config.withDefault(4000))
})

app.pipe(
  // Built once, when the server starts, and shared by all requests.
  HttpRouter.provideRequest(Layer.merge(Users.layer, Sessions.layer)),
  HttpRouter.serve,
  Layer.provide(server),
  Layer.launch,
  NodeRuntime.runMain
)
