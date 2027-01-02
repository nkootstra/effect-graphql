import * as GqlHttp from "@nkootstra/effect-graphql/http"
import { schema } from "./schema.ts"

/** A client has to subscribe again after an hour, so that none stays for ever. */
export const app = GqlHttp.route(schema, { path: "/graphql", maxSubscriptionDuration: "1 hour" })
