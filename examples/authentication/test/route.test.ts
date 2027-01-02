/** Tests of the route with a real server: who a request is from, and what a client gets without a session. */
import { NodeHttpServer } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpBody, HttpClient, HttpRouter } from "effect/http"
import { app } from "../src/app.ts"
import { Sessions, Users } from "../src/users.ts"

/** The application on a free port, and a client that sends its requests there. */
const Server = app.pipe(
  HttpRouter.provideRequest(Layer.merge(Users.layer, Sessions.layer)),
  (route) => HttpRouter.serve(route, { disableLogger: true, disableListenLog: true }),
  Layer.provideMerge(NodeHttpServer.layerTest)
)

const send = (headers: Readonly<Record<string, string>>) =>
  HttpClient.post("/graphql", { headers, body: HttpBody.jsonUnsafe({ query: "{ viewer { name } }" }) })

describe("a request", () => {
  it.effect.each([
    { token: "token-of-ada", name: "Ada" },
    { token: "token-of-grace", name: "Grace" }
  ])("with the $token is from $name", ({ name, token }) =>
    Effect.gen(function*() {
      const response = yield* send({ authorization: `Bearer ${token}` })

      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ data: { viewer: { name } } })
    }).pipe(Effect.provide(Server)))

  it.effect.each([
    { what: "no token", headers: {} },
    { what: "a token without a session", headers: { authorization: "Bearer token-of-nobody" } },
    { what: "another kind of authorization", headers: { authorization: "Basic YWRhOg==" } }
  ])("with $what gets status 401 and no data", ({ headers }) =>
    Effect.gen(function*() {
      const response = yield* send(headers)

      expect([response.status, response.headers["www-authenticate"], yield* response.json]).toEqual([401, "Bearer", { errors: [{ message: "Sign in first" }] }])
    }).pipe(Effect.provide(Server)))
})
