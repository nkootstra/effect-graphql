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
import { ByteSize, Duration, Effect, identity, Layer, Result } from "effect"
import { HttpEffect, HttpMiddleware, HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http"
import { admit, type ExecutionResult, prepare } from "./Execution.ts"
import { definition } from "./internal/definition.ts"
import type { OperationType } from "./internal/language/ast.ts"
import { negotiate, type ResponseType } from "./internal/http/accept.ts"
import { hasBody, readBody, readParameters, receiveBody, type Refused, refuse } from "./internal/http/envelope.ts"
import { isForeign, isOrigin } from "./internal/http/origin.ts"
import { compile, type CompileOptions, InvalidSchemaError, type SchemaDefinition } from "./Schema.ts"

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
  /**
   * How long the body of a request may take to arrive, and then how long its operation may run: 30 seconds each by default. After
   * that the operation is interrupted. The response waits for its finalizers, and for what cannot be interrupted.
   */
  readonly timeout?: Duration.Input | undefined
  /**
   * The other origins, such as `https://app.example.com`, whose pages may send requests and read the responses. By
   * default there are none, and what a browser sends for such a page is refused before it is read. `"*"` allows every
   * page, for a service without users.
   */
  readonly allowedOrigins?: ReadonlyArray<string> | "*" | undefined
  /** Whether the pages of `allowedOrigins` may send the cookies of the user. The default is false. Never with `"*"`. */
  readonly allowCredentials?: boolean | undefined
  /** The status of a response with both data and errors. The default is 294, as the specification recommends. Some clients and proxies only know 200. */
  readonly partialSuccessStatus?: 200 | 294 | undefined
}

const invalidOption = (name: keyof RouteOptions, message: string) => new InvalidSchemaError({ diagnostics: [{ path: `options.${name}`, message }] })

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
const respondRefused = ({ errors, headers, status }: Refused) => respond(status, { errors }, "application/graphql-response+json", headers)

/** A deadline ends an operation in the same way as `limits.work`: some of it has run, so there is `data`. */
const stopped = (type: OperationType, timeout: Duration.Duration): ExecutionResult => {
  const undone = type === "mutation" ? ". What it wrote before that is not undone" : ""
  return { errors: [{ message: `The operation was stopped, because it took longer than ${Duration.format(timeout)}${undone}` }], data: null }
}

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
    const {
      allowCredentials = false,
      allowedOrigins = [],
      maxBodySize = ByteSize.kibibytes(256),
      partialSuccessStatus = 294,
      path,
      request: requestLayer,
      timeout: allowedTime = Duration.seconds(30)
    } = options
    // A browser never sends such a text, so nothing else would say that the pages of this origin are refused.
    const wrong = allowedOrigins === "*" ? undefined : allowedOrigins.find((origin) => !isOrigin(origin))
    if (wrong !== undefined) return yield* invalidOption("allowedOrigins", `has ${JSON.stringify(wrong)}, which is not an origin such as "https://app.example.com"`)
    const timeout = Duration.fromInputUnsafe(allowedTime)
    // Such a duration would end every request at once. A number that is not a number becomes zero.
    if (!(Duration.toMillis(timeout) > 0)) return yield* invalidOption("timeout", "is not longer than zero")
    const compiled = yield* compile(schema, options)

    /** Everything before the first resolver or service of the request. */
    const receive = Effect.fnUntraced(function*({ headers, method }: HttpServerRequest.HttpServerRequest, onReceived: () => Effect.Effect<void>) {
      if (isForeign(headers, allowedOrigins)) return yield* refuse(403, "Pages of this origin may not use this endpoint")
      if (method !== "GET" && method !== "HEAD" && method !== "POST") {
        return yield* refuse(405, "Use GET or POST", { allow: allMethods })
      }
      const type = negotiate(headers["accept"])
      if (type === undefined) return yield* refuse(406, "The response is application/graphql-response+json or application/json")
      const { operationName, query, variables } = yield* method === "POST"
        ? Effect.flatMap(Effect.tap(receiveBody(maxBodySize, timeout), onReceived), readBody)
        : readParameters
      const prepared = yield* prepare(compiled, query, operationName).pipe(
        Effect.mapError(({ errors, phase }): Refused => ({ status: phase === "parse" ? 400 : 422, errors }))
      )
      if (method !== "POST" && prepared[definition].type === "mutation") {
        return yield* refuse(405, "A mutation needs a POST request", { allow: "POST" })
      }
      const admitted = yield* admit(compiled, prepared, variables)
      if (Result.isFailure(admitted)) return yield* Effect.fail<Refused>({ status: 422, errors: admitted.failure })
      return { kind: prepared[definition].type, operation: admitted.success, type }
    })

    const runInTime = <E2, R2>(kind: OperationType, operation: Effect.Effect<ExecutionResult, E2, R2>) =>
      Effect.timeoutOrElse(operation, { duration: timeout, orElse: () => Effect.succeed(stopped(kind, timeout)) })

    const share: ReturnType<typeof HttpMiddleware.cors> = allowedOrigins !== "*" && allowedOrigins.length === 0 ? identity : HttpMiddleware.cors({
      ...(allowedOrigins === "*" ? {} : { allowedOrigins: (origin: string) => allowedOrigins.includes(origin), credentials: allowCredentials }),
      allowedMethods: ["GET", "HEAD", "POST"],
      maxAge: 600
    })

    const answer = (request: HttpServerRequest.HttpServerRequest, onReceived: () => Effect.Effect<void>) =>
      request.method === "OPTIONS"
        ? Effect.map(share(Effect.succeed(HttpServerResponse.empty())), HttpServerResponse.setHeader("allow", allMethods))
        : share(Effect.matchEffect(receive(request, onReceived), {
          onFailure: (refused) => Effect.succeed(respondRefused(refused)),
          onSuccess: Effect.fnUntraced(function*({ kind, operation, type }) {
            const result = yield* requestLayer === undefined ? runInTime(kind, operation) : runInTime(kind, withServices(operation, requestLayer))
            return respond(result.errors === undefined ? 200 : partialSuccessStatus, result, type)
          })
        }))

    yield* router.add("*", path, (request) =>
      Effect.suspend(() => {
        // A server reads what is left of a body before it uses the connection again, and a slow client could keep it that way.
        let isUnread = hasBody(request.headers)
        const onReceived = () => Effect.sync(() => {
          isUnread = false
        })
        return HttpEffect.withPreResponseHandler(answer(request, onReceived), (_, response) =>
          Effect.succeed(isUnread ? HttpServerResponse.setHeader(response, "connection", "close") : response))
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
