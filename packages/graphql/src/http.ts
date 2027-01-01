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
import { ByteSize, Duration, Effect, identity, Layer, Option, Result, Sink, Stream } from "effect"
import { HttpEffect, HttpMiddleware, HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http"
import { admit, bindInParts, type ExecutionResult, prepare } from "./Execution.ts"
import { definition } from "./internal/definition.ts"
import { negotiate, type ResponseType } from "./internal/http/accept.ts"
import { eventStream, single, streamEvents } from "./internal/http/events.ts"
import { hasBody, readBody, readParameters, receiveBody, type Refused, refuse } from "./internal/http/envelope.ts"
import { multipartType, writeParts } from "./internal/http/multipart.ts"
import { isForeign, isOrigin } from "./internal/http/origin.ts"
import { respond as respondInParts } from "./internal/incremental-execution.ts"
import { buildServices, runInTime } from "./internal/lifetime.ts"
import { compile, type CompileOptions, InvalidSchemaError, type SchemaDefinition } from "./Schema.ts"
import { subscribe } from "./Subscription.ts"

/** Where and how a schema is served. */
export interface RouteOptions<Services = never, E = never, Needs = never> extends CompileOptions {
  /** The path of the endpoint, such as `/graphql`. */
  readonly path: HttpRouter.PathInput
  /**
   * The services that belong to one request, such as the viewer and its loaders. They are built for each operation,
   * just before it runs, and released when its request ends. A subscription has them for its source, and new ones for each
   * event. Nothing of them is shared with another request, also when the application provides the same layer elsewhere.
   * An error becomes the response, as in any route of Effect.
   */
  readonly services?: Layer.Layer<Services, E, Needs> | undefined
  /** The largest body that is read. The default is 256 KiB. */
  readonly maxBodySize?: ByteSize.ByteSize | undefined
  /**
   * How long the body of a request may take to arrive, and then how long its operation may run: 30 seconds each by default. After
   * that the operation is interrupted. The response waits for its finalizers, and for what cannot be interrupted. For a
   * subscription it is the time to start, for the operation of each event, and for a client that does not read an event.
   * A response in parts has this time for all its parts together, with the time in which the client does not read.
   */
  readonly timeout?: Duration.Input | undefined
  /** How often a subscription sends a line that says nothing, so that no proxy closes the connection. The default is 15 seconds. */
  readonly keepAlive?: Duration.Input | undefined
  /** How long a subscription may stay open. A client can then subscribe again, as a new request. By default there is no limit. */
  readonly maxSubscriptionDuration?: Duration.Input | undefined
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

const invalidOption = (name: keyof RouteOptions | "request", message: string) => new InvalidSchemaError({ diagnostics: [{ path: `options.${name}`, message }] })

const readDuration = (name: "timeout" | "keepAlive" | "maxSubscriptionDuration", input: Duration.Input): Effect.Effect<Duration.Duration, InvalidSchemaError> => {
  const duration = Duration.fromInputUnsafe(input)
  // Such a duration would end every request at once. A number that is not a number becomes zero.
  return Duration.toMillis(duration) > 0 ? Effect.succeed(duration) : Effect.fail(invalidOption(name, "is not longer than zero"))
}

const allMethods = "GET, HEAD, POST, OPTIONS"

// A cache does not know that a response can depend on the viewer. Middleware of the application can say otherwise.
const commonHeaders = { vary: "Accept", "cache-control": "no-store" }
// Nginx collects a response before it sends it, unless this says otherwise.
const streamHeaders = { ...commonHeaders, "x-accel-buffering": "no" }

/** A client of server-sent events only reads those of a response with the status 200, so the errors have to be in there. */
const respond = (status: number, result: ExecutionResult, type: ResponseType, headers: Readonly<Record<string, string>> = {}) =>
  type === eventStream
    ? HttpServerResponse.text(single(result), { contentType: `${eventStream}; charset=utf-8`, headers: commonHeaders })
    : HttpServerResponse.jsonUnsafe(result, {
      status,
      ...(status === 294 ? { statusText: "Partial Success" } : {}),
      contentType: `${type}; charset=utf-8`,
      headers: { ...commonHeaders, ...headers }
    })

/** `application/json` says nothing about GraphQL, so a failure always has the type that does. */
const respondRefused = ({ errors, headers, status, type }: Refused) =>
  respond(status, { errors }, type === eventStream ? type : "application/graphql-response+json", headers)

/**
 * Adds an endpoint for a schema to the `HttpRouter` of the application. It
 * serves queries with GET and POST, and mutations with POST. A schema with
 * subscriptions also has these, as server-sent events. One that lists `defer`
 * or `stream` sends the parts of a response as `multipart/mixed`, to a client
 * whose `Accept` header has `multipart/mixed;incrementalSpec=v0.2`. That is
 * experimental, as these directives are. The schema is compiled when the layer
 * is built. What its resolvers need, and `services` does not
 * have, is a requirement of the layer.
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
      keepAlive: betweenComments = Duration.seconds(15),
      maxBodySize = ByteSize.kibibytes(256),
      maxSubscriptionDuration = Duration.infinity,
      partialSuccessStatus = 294,
      path,
      services,
      timeout: allowedTime = Duration.seconds(30)
    } = options
    // TypeScript accepts a name that does not exist when the options are made outside of the call. Without this, a layer
    // that refuses requests would then no longer run, and nothing would say so.
    if ("request" in options) return yield* invalidOption("request", "is now called `services`")
    // A browser never sends such a text, so nothing else would say that the pages of this origin are refused.
    const wrong = allowedOrigins === "*" ? undefined : allowedOrigins.find((origin) => !isOrigin(origin))
    if (wrong !== undefined) return yield* invalidOption("allowedOrigins", `has ${JSON.stringify(wrong)}, which is not an origin such as "https://app.example.com"`)
    const timeout = yield* readDuration("timeout", allowedTime)
    const keepAlive = yield* readDuration("keepAlive", betweenComments)
    const lifetime = yield* readDuration("maxSubscriptionDuration", maxSubscriptionDuration)
    const compiled = yield* compile(schema, options)
    const hasSubscriptions = compiled[definition].operations.has("subscription")

    /** Everything before the first resolver or service of the request. */
    const receive = Effect.fnUntraced(function*({ headers, method }: HttpServerRequest.HttpServerRequest, onReceived: () => Effect.Effect<void>) {
      if (isForeign(headers, allowedOrigins)) return yield* refuse(403, "Pages of this origin may not use this endpoint")
      if (method !== "GET" && method !== "HEAD" && method !== "POST") {
        return yield* refuse(405, "Use GET or POST", { allow: allMethods })
      }
      const { events, json, parts } = negotiate(headers["accept"])
      const type = json ?? (events && hasSubscriptions ? eventStream : undefined)
      if (type === undefined) return yield* refuse(406, `The response is application/graphql-response+json or application/json${hasSubscriptions ? `, or ${eventStream}` : ""}`)
      const { operationName, query, variables } = yield* method === "POST"
        ? Effect.flatMap(Effect.tap(receiveBody(maxBodySize, timeout), onReceived), readBody)
        : readParameters
      const run = yield* prepare(compiled, { document: query, operationName }).pipe(
        // A client can ask for parts with every request. One that has none costs no more than for other clients.
        Effect.map((operation) => ({ kind: operation.type, method, operation, sendsParts: parts && operation[definition].canDivide(), type, variables })),
        Effect.mapError(({ errors, phase }): Refused => ({ status: phase === "parse" ? 400 : 422, errors, type }))
      )
      if (method !== "POST" && run.kind === "mutation") return yield* refuse(405, "A mutation needs a POST request", { allow: "POST" })
      if (method === "HEAD" && run.kind === "subscription") return yield* refuse(405, "A subscription needs a GET or a POST request", { allow: "GET, POST" })
      if (!events && run.kind === "subscription") return yield* refuse(406, `The response to a subscription is ${eventStream}`)
      return run
    })
    type Run = Effect.Success<ReturnType<typeof receive>>

    const runSubscription = Effect.fnUntraced(function*({ operation, type, variables }: Run) {
      const started = yield* subscribe(compiled, { operation, variables }, { services, timeout })
      if (Result.isFailure(started)) return respondRefused({ status: 422, errors: started.failure.errors ?? [], type })
      const body = yield* streamEvents(started.success, { keepAlive, lifetime, patience: timeout })
      return HttpServerResponse.stream(body, { contentType: `${eventStream}; charset=utf-8`, headers: streamHeaders })
    })

    const runInParts = Effect.fnUntraced(function*({ kind, method, operation, type, variables }: Run) {
      const bound = yield* bindInParts(compiled, operation, variables)
      if (Result.isFailure(bound)) return respondRefused({ status: 422, errors: bound.failure, type })
      // The first result says whether there are others. The rest runs in the scope of the request, and `HEAD` has no use for it.
      const [first, rest] = yield* Stream.peel(respondInParts(bound.success, { type: kind, services, timeout, onlyFirst: method === "HEAD" }), Sink.head())
      if (Option.isNone(first)) return yield* Effect.die(new Error("A response has no result"))
      // What comes later can still fail, so the status says nothing about errors.
      if ("hasNext" in first.value) return HttpServerResponse.stream(writeParts(Stream.concat(Stream.succeed(first.value), rest)), { contentType: multipartType, headers: streamHeaders })
      return respond(first.value.errors === undefined ? 200 : partialSuccessStatus, first.value, type)
    })

    const runOperation = Effect.fnUntraced(function*({ kind, operation, type, variables }: Run) {
      const admitted = yield* admit(compiled, operation, variables)
      if (Result.isFailure(admitted)) return respondRefused({ status: 422, errors: admitted.failure, type })
      const run = admitted.success
      const result = yield* services === undefined ? runInTime(kind, run, timeout) : runInTime(kind, withServices(run, services), timeout)
      return respond(result.errors === undefined ? 200 : partialSuccessStatus, result, type)
    })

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
          onSuccess: (run) => run.kind === "subscription" ? runSubscription(run) : run.sendsParts ? runInParts(run) : runOperation(run)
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

/** Builds the services in the scope of the request, which closes after the response or when the client disconnects. */
const withServices = <A, R, Services, E, Needs>(operation: Effect.Effect<A, never, R>, layer: Layer.Layer<Services, E, Needs>) =>
  Effect.flatMap(buildServices(layer), (services) => Effect.provideContext(operation, services))
