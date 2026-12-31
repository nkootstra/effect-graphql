/**
 * Serve a schema over HTTP, with the router of Effect:
 *
 * ```ts
 * import * as GqlHttp from "@nkootstra/effect-graphql/http"
 * ```
 *
 * It follows the September 2026 edition of GraphQL over HTTP. The application
 * chooses the server, the runtime and everything around the route.
 *
 * @packageDocumentation
 */
import { ByteSize, Effect, Layer, Result } from "effect"
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http"
import { admit, type ExecutionResult, prepare } from "./Execution.ts"
import { definition } from "./internal/definition.ts"
import { negotiate, type ResponseType } from "./internal/http/accept.ts"
import { readBody, readParameters, type Refused, refuse } from "./internal/http/envelope.ts"
import { compile, type CompileOptions, type InvalidSchemaError, type SchemaDefinition } from "./Schema.ts"

/** Where and how a schema is served. */
export interface RouteOptions<Services = never, E = never, Needs = never> extends CompileOptions {
  /** The path of the endpoint, such as `/graphql`. */
  readonly path: HttpRouter.PathInput
  /**
   * The services that belong to one request, such as the viewer and its loaders. They are built for each operation,
   * just before it runs, and released when its request ends. Nothing of them is shared with another request, also when
   * the application provides the same layer elsewhere. An error becomes the response, as in any route of Effect.
   */
  readonly request?: Layer.Layer<Services, E, Needs>
  /** The largest body that is read. The default is 256 KiB. */
  readonly maxBodySize?: ByteSize.ByteSize | undefined
  /** The status of a response with both data and errors. The default is 294, as the specification recommends. Some clients and proxies only know 200. */
  readonly partialSuccessStatus?: 200 | 294 | undefined
}

const allMethods = "GET, HEAD, POST, OPTIONS"

const respond = (status: number, result: ExecutionResult, type: ResponseType, headers: Readonly<Record<string, string>> = {}) =>
  HttpServerResponse.jsonUnsafe(result, {
    status,
    ...(status === 294 ? { statusText: "Partial Success" } : {}),
    contentType: `${type}; charset=utf-8`,
    // A cache does not know that a response can depend on the viewer. Middleware of the application can say otherwise.
    headers: { vary: "Accept", "cache-control": "no-store", ...headers }
  })

/** `application/json` says nothing about GraphQL, so a failure always has the type that does. */
const respondRefused = ({ allow, errors, status }: Refused) =>
  respond(status, { errors }, "application/graphql-response+json", allow === undefined ? {} : { allow })

/**
 * Adds an endpoint for a schema to the `HttpRouter` of the application. It
 * serves queries with GET and POST, and mutations with POST. The schema is
 * compiled when the layer is built. What its resolvers need, and `request`
 * does not have, is a requirement of the layer.
 */
export const route = <R, Services = never, E = never, Needs = never>(
  schema: SchemaDefinition<R>,
  options: RouteOptions<Services, E, Needs>
): Layer.Layer<
  never,
  InvalidSchemaError,
  | HttpRouter.HttpRouter
  | HttpRouter.Request.From<"Requires", Exclude<Needs | Exclude<R, Services>, HttpRouter.Provided>>
  | HttpRouter.Request.From<"Error", E>
> =>
  HttpRouter.use(Effect.fnUntraced(function*(router) {
    const { maxBodySize = ByteSize.kibibytes(256), partialSuccessStatus = 294, path, request: requestLayer } = options
    const compiled = yield* compile(schema, options)

    /** Everything before the first resolver or service of the request. */
    const receive = Effect.fnUntraced(function*({ headers, method }: HttpServerRequest.HttpServerRequest) {
      if (method !== "GET" && method !== "HEAD" && method !== "POST") {
        return yield* refuse(405, "Use GET or POST", { allow: allMethods })
      }
      const type = negotiate(headers["accept"])
      if (type === undefined) return yield* refuse(406, "The response is application/graphql-response+json or application/json")
      const { operationName, query, variables } = yield* method === "POST" ? readBody(maxBodySize) : readParameters
      const prepared = yield* prepare(compiled, query, operationName).pipe(
        Effect.mapError(({ errors, phase }): Refused => ({ status: phase === "parse" ? 400 : 422, errors }))
      )
      if (method !== "POST" && prepared[definition].type !== "query") {
        return yield* refuse(405, "A mutation needs a POST request", { allow: "POST" })
      }
      const admitted = yield* admit(compiled, prepared, variables)
      if (Result.isFailure(admitted)) return yield* Effect.fail<Refused>({ status: 422, errors: admitted.failure })
      return { operation: admitted.success, type }
    })

    yield* router.add("*", path, (request) =>
      request.method === "OPTIONS"
        ? Effect.succeed(HttpServerResponse.empty({ headers: { allow: allMethods } }))
        : Effect.matchEffect(receive(request), {
          onFailure: (refused) => Effect.succeed(respondRefused(refused)),
          onSuccess: Effect.fnUntraced(function*({ operation, type }) {
            const result = yield* requestLayer === undefined ? operation : withServices(operation, requestLayer)
            return respond(result.errors === undefined ? 200 : partialSuccessStatus, result, type)
          })
        }))
  }))

/**
 * Builds the services in the scope of the request, which closes after the
 * response or when the client disconnects. They get a memo map of their own.
 * The one of the context would give this request what the application built
 * from the same layer, and then two users could share it.
 */
const withServices = Effect.fnUntraced(function*<A, R, Services, E, Needs>(operation: Effect.Effect<A, never, R>, layer: Layer.Layer<Services, E, Needs>) {
  const services = yield* Layer.buildWithMemoMap(layer, yield* Layer.makeMemoMap, yield* Effect.scope)
  return yield* Effect.provideContext(operation, services)
})
