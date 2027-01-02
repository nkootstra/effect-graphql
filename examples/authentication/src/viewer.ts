/** Authentication: finds out who sent a request. */
import { Context, Effect, Layer, Schema } from "effect"
import { HttpServerRequest, HttpServerRespondable, HttpServerResponse } from "effect/http"
import { Sessions, type User, Users } from "./users.ts"

/** Who sent the request. Each request has its own. */
export class Viewer extends Context.Service<Viewer, User>()("example/Viewer") {
  /** Reads the token of the request. The route answers with the error when there is no session for it, and no resolver runs. */
  static readonly layer = Layer.effect(Viewer, Effect.gen(function*() {
    const { headers } = yield* HttpServerRequest.HttpServerRequest
    const token = /^Bearer (\S+)$/i.exec(headers["authorization"] ?? "")?.[1]
    if (token === undefined) return yield* new NotSignedIn()
    const id = yield* Sessions.use((sessions) => sessions.find(token))
    const user = id === null ? null : yield* Users.use((users) => users.find(id))
    return user ?? (yield* new NotSignedIn())
  }))
}

export class NotSignedIn extends Schema.TaggedError<NotSignedIn>()("NotSignedIn", {}) {
  /** What a client gets over HTTP. */
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.json({ errors: [{ message: "Sign in first" }] }, {
      status: 401,
      contentType: "application/graphql-response+json",
      headers: { "www-authenticate": "Bearer" }
    })
  }
}
