import * as Gql from "@nkootstra/effect-graphql"
import { ByteSize, Data, Effect, Layer, Schema } from "effect"
import { HttpIncomingMessage, HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http"

export interface RouteOptions<Services, Needs> {
  readonly path: HttpRouter.PathInput
  /** The services that belong to one request. They are built for each operation, and released when its request ends. */
  readonly request: Layer.Layer<Services, never, Needs>
  /** The largest body that is read. The default is 256 KiB. */
  readonly maxBodySize?: ByteSize.ByteSize
}

/** A request that never becomes an operation. No resolver runs, and `errors` is safe to send to the client. */
class Refused extends Data.TaggedError("Refused")<{
  readonly status: number
  readonly errors: NonNullable<Gql.ExecutionResult["errors"]>
}> {}

const refuse = (status: number, message: string) => new Refused({ status, errors: [{ message }] })

/** `null` means the same as a missing parameter, and unknown parameters are ignored. */
const optional = <S extends Schema.Constraint>(schema: S) => Schema.optional(Schema.NullOr(schema))
const JsonMap = Schema.Record(Schema.String, Schema.Unknown)
const Envelope = Schema.Struct({
  query: Schema.String,
  operationName: optional(Schema.String),
  variables: optional(JsonMap),
  extensions: optional(JsonMap)
})

/** JSON is UTF-8 here, so another charset is another media type. No other parameter has a meaning for JSON, so none is accepted. */
const isJson = (contentType = ""): boolean => /^application\/json(\s*;\s*charset=(utf-8|"utf-8"))?$/i.test(contentType)

const readEnvelope = Effect.fnUntraced(function*(request: HttpServerRequest.HttpServerRequest, maxBodySize: ByteSize.ByteSize) {
  if (!isJson(request.headers["content-type"])) return yield* refuse(415, "The body has to be application/json in UTF-8")
  // Effect counts the bytes while they arrive, so this does not depend on Content-Length.
  const bytes = yield* request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, maxBodySize),
    Effect.catchReason("HttpServerError", "RequestParseError", ({ reason }, error) =>
      Effect.fail(reason === "BodyTooLarge" ? refuse(413, `The body is larger than ${ByteSize.format(maxBodySize)}`) : error))
  )
  // `request.json` accepts an empty body and replaces bytes that are not UTF-8.
  const json = yield* Effect.try({
    try: (): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    catch: () => refuse(400, "The body is not JSON in UTF-8")
  })
  return yield* Schema.decodeUnknownEffect(Envelope)(json).pipe(
    Effect.mapError(({ message }) => refuse(422, `The body is not a GraphQL request: ${message}`))
  )
})

/** The route ignores `Accept` for now. `Vary` keeps a cache from relying on that. */
const respond = (status: number, result: Gql.ExecutionResult, headers: Readonly<Record<string, string>> = {}) =>
  HttpServerResponse.jsonUnsafe(result, {
    status,
    ...(status === 294 ? { statusText: "Partial Success" } : {}),
    contentType: "application/graphql-response+json; charset=utf-8",
    headers: { vary: "Accept", ...headers }
  })

/** The status for a result: without data nothing ran, and errors next to data make a partial success. */
const statusOf = ({ data, errors }: Gql.ExecutionResult): number => {
  if (data === undefined) return 422
  return errors === undefined ? 200 : 294
}

/** Serves a schema on a path, for POST requests only. The schema is compiled when the layer is built. */
export const graphqlRoute = <R, Services, Needs>(
  schema: Gql.SchemaDefinition<R>,
  { maxBodySize = ByteSize.kibibytes(256), path, request: requestLayer }: RouteOptions<Services, Needs>
) =>
  HttpRouter.use(Effect.fnUntraced(function*(router) {
    const compiled = yield* Gql.compile(schema)

    const run = Effect.fnUntraced(function*(request: HttpServerRequest.HttpServerRequest) {
      const { operationName, query, variables } = yield* readEnvelope(request, maxBodySize)
      const operation = yield* Gql.prepare(compiled, query, operationName).pipe(
        Effect.mapError(({ errors, phase }) => new Refused({ status: phase === "parse" ? 400 : 422, errors }))
      )
      // The scope is that of the request, so it closes after the response, or when the client disconnects.
      const services = yield* Layer.build(requestLayer)
      const result = yield* Gql.execute(compiled, { operation, variables }).pipe(Effect.provideContext(services))
      return respond(statusOf(result), result)
    })

    yield* router.add("*", path, (request) =>
      request.method === "POST"
        ? run(request).pipe(Effect.catchTag("Refused", ({ errors, status }) => Effect.succeed(respond(status, { errors }))))
        : Effect.succeed(respond(405, { errors: [{ message: "Use POST" }] }, { allow: "POST" })))
  }))
