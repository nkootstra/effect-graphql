import * as GqlHttp from "@nkootstra/effect-graphql/http"
import { schema } from "./schema.ts"
import { Viewer } from "./viewer.ts"

/** Builds a viewer for each request. */
export const app = GqlHttp.route(schema, { path: "/graphql", services: Viewer.layer })
