import * as GqlHttp from "@nkootstra/effect-graphql/http"
import { Effect, Layer } from "effect"
import { HttpServerRequest } from "effect/http"
import { schema, UserLoader, Viewer } from "./schema.ts"

/** Believes what the client says, to keep the example short. A real application has to authenticate the request. */
const viewerFromHeader = Layer.effect(
  Viewer,
  Effect.map(HttpServerRequest.HttpServerRequest, ({ headers }) => ({ id: headers["x-user-id"] }))
)

/** The services of one request. */
export const requestLayer = Layer.merge(viewerFromHeader, UserLoader.layer)

export const app = GqlHttp.route(schema, { path: "/graphql", services: requestLayer })
