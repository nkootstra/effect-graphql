import { Context, Effect, Layer, Schema, Stream } from "effect"
import type { HttpRouter, HttpServerRequest } from "effect/http"
import * as GqlHttp from "../../src/http.ts"
import * as Gql from "../../src/index.ts"

// Each `@ts-expect-error` below has a neighbor that compiles and differs only
// in what the comment names, so an unrelated error cannot satisfy it.

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
declare const is: <T>() => <A>(value: A, same: Equal<A, T>) => void

class Users extends Context.Service<Users, { readonly count: Effect.Effect<number> }>()("Users") {}
class Viewer extends Context.Service<Viewer, { readonly id: string }>()("Viewer") {}
class Config extends Context.Service<Config, { readonly secret: string }>()("Config") {}
class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {}) {}

const path = "/graphql"
const plain = Gql.schema({ query: { one: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) } })
const needing = Gql.schema({
  query: {
    users: Gql.field({ output: Gql.Int, resolve: () => Users.use(({ count }) => count) }),
    me: Gql.field({ output: Gql.String, resolve: () => Viewer.use(({ id }) => Effect.succeed(id)) })
  }
})
type Requires<A> = HttpRouter.Request.From<"Requires", A>

// ---------------------------------------------------------------------------
// What the layer of a route needs
// ---------------------------------------------------------------------------

is<Layer.Layer<never, Gql.InvalidSchemaError, HttpRouter.HttpRouter>>()(GqlHttp.route(plain, { path }), true)

// Services that the request does not have stay a requirement, by name.
is<Layer.Layer<never, Gql.InvalidSchemaError, HttpRouter.HttpRouter | Requires<Users | Viewer>>>()(GqlHttp.route(needing, { path }), true)

declare const viewer: Layer.Layer<Viewer, never, HttpServerRequest.HttpServerRequest>
is<Layer.Layer<never, Gql.InvalidSchemaError, HttpRouter.HttpRouter | Requires<Users>>>()(GqlHttp.route(needing, { path, services: viewer }), true)

// So do the services that the layer of the request needs itself, and its errors.
declare const authenticated: Layer.Layer<Viewer, Unauthorized, HttpServerRequest.HttpServerRequest | Config>
is<Layer.Layer<never, Gql.InvalidSchemaError, HttpRouter.HttpRouter | Requires<Users | Config> | HttpRouter.Request.From<"Error", Unauthorized>>>()(
  GqlHttp.route(needing, { path, services: authenticated }),
  true
)

// The source, the resolver and the fields of a subscription are no different.
const live = Gql.schema({
  query: { one: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) },
  subscription: {
    count: Gql.subscription({
      output: Gql.Int,
      subscribe: () => Effect.succeed(Stream.fromEffect(Users.use(({ count }) => count))),
      resolve: (count) => Viewer.use(() => Effect.succeed(count))
    })
  }
})
is<Layer.Layer<never, Gql.InvalidSchemaError, HttpRouter.HttpRouter | Requires<Users | Viewer>>>()(GqlHttp.route(live, { path }), true)
is<Layer.Layer<never, Gql.InvalidSchemaError, HttpRouter.HttpRouter | Requires<Users | Config> | HttpRouter.Request.From<"Error", Unauthorized>>>()(
  GqlHttp.route(live, { path, services: authenticated }),
  true
)

// @ts-expect-error The type of a route is not `any`, so another one does not match.
is<Layer.Layer<never>>()(GqlHttp.route(plain, { path }), true)

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

GqlHttp.route(plain, { path, partialSuccessStatus: 200, concurrency: 4, limits: { work: 1_000 } })
GqlHttp.route(plain, { path, timeout: "5 seconds", allowedOrigins: ["https://app.example"], allowCredentials: true })
GqlHttp.route(plain, { path, timeout: "5 seconds", allowedOrigins: "*" })
GqlHttp.route(plain, { path, keepAlive: "10 seconds", maxSubscriptionDuration: "1 hour" })
// @ts-expect-error One origin is a list too, so that it is not mistaken for a pattern.
GqlHttp.route(plain, { path, timeout: "5 seconds", allowedOrigins: "https://app.example" })
// @ts-expect-error A response with data has the status 200 or 294.
GqlHttp.route(plain, { path, partialSuccessStatus: 207, concurrency: 4, limits: { work: 1_000 } })
// @ts-expect-error A path starts with a slash.
GqlHttp.route(plain, { path: "graphql", partialSuccessStatus: 200, concurrency: 4, limits: { work: 1_000 } })
// @ts-expect-error The endpoint needs a path.
GqlHttp.route(plain, { partialSuccessStatus: 200, concurrency: 4, limits: { work: 1_000 } })
