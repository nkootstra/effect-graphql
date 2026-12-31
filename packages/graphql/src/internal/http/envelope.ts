import { ByteSize, Channel, Duration, Effect, Fiber, Option, Schema, Stream } from "effect"
import { type Headers, HttpIncomingMessage, HttpServerRequest } from "effect/http"
import type { ResponseError } from "../execution.ts"
import type { ResponseType } from "./accept.ts"

/** A request that never becomes an operation. No resolver runs, and `errors` is safe to send to the client. */
export interface Refused {
  readonly status: number
  readonly errors: ReadonlyArray<ResponseError>
  /** What the client needs besides that, such as the methods that it can use instead. */
  readonly headers?: Readonly<Record<string, string>>
  /** What the client asked for, when that changes how it reads the errors. */
  readonly type?: ResponseType
}

const refusal = (status: number, message: string): Refused => ({ status, errors: [{ message }] })
export const refuse = (status: number, message: string, headers: Readonly<Record<string, string>> = {}): Effect.Effect<never, Refused> =>
  Effect.fail({ ...refusal(status, message), headers })

/** `null` means the same as a missing parameter, and unknown parameters are ignored. */
const optional = <S extends Schema.Constraint>(schema: S) => Schema.optional(Schema.NullOr(schema))
const JsonMap = Schema.Record(Schema.String, Schema.Unknown)
const Envelope = Schema.Struct({
  query: Schema.String,
  operationName: optional(Schema.String),
  variables: optional(JsonMap),
  extensions: optional(JsonMap)
})
export type Envelope = typeof Envelope.Type

const decodeEnvelope = (input: unknown, what: string) =>
  Schema.decodeUnknownEffect(Envelope)(input).pipe(Effect.mapError(({ message }) => refusal(422, `${what} is not a GraphQL request: ${message}`)))
const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

/** JSON is UTF-8 here, so another charset is another media type. No other parameter has a meaning for JSON, so none is accepted. */
const isJson = (contentType = ""): boolean => /^application\/json(\s*;\s*charset=(utf-8|"utf-8"))?$/i.test(contentType)

/** Fails for bytes that are not UTF-8. `request.text` replaces these, and then a resolver would get another text than the client sent. */
const decodeText = (bytes: Uint8Array) =>
  Stream.make(bytes).pipe(
    Stream.pipeThroughChannel(Channel.decodeText("utf-8", { fatal: true })),
    Stream.mkString,
    Effect.catchDefect(() => refuse(400, "The body is not UTF-8"))
  )

const notReceived = refuse(400, "The body did not arrive")

/** Whether a request comes with a body, which can be there with any method. */
export const hasBody = (headers: Headers.Headers): boolean =>
  headers["transfer-encoding"] !== undefined || (headers["content-length"] ?? "0") !== "0"

/** Receives the whole body of a POST request. */
export const receiveBody = Effect.fnUntraced(function*(maxBodySize: ByteSize.ByteSize, timeout: Duration.Duration) {
  const request = yield* HttpServerRequest.HttpServerRequest
  if (!isJson(request.headers["content-type"])) return yield* refuse(415, "The body has to be application/json in UTF-8")
  // Middleware that decodes a body also removes this header.
  if (!["", "identity"].includes((request.headers["content-encoding"] ?? "").toLowerCase())) return yield* refuse(415, "The body may not be compressed")
  // Effect counts the bytes while they arrive, so this does not depend on Content-Length.
  const reading = yield* request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, maxBodySize),
    Effect.catchReason("HttpServerError", "RequestParseError", ({ reason }) =>
      reason === "BodyTooLarge" ? refuse(413, `The body is larger than ${ByteSize.format(maxBodySize)}`) : notReceived,
      () => notReceived),
    // Interrupting the read closes the connection. So it goes on until the scope of the request ends, which is after the response.
    Effect.forkScoped
  )
  const bytes = yield* Effect.timeoutOrElse(Fiber.join(reading), {
    duration: timeout,
    orElse: () => refuse(408, `The body did not arrive within ${Duration.format(timeout)}`)
  })
  return new Uint8Array(bytes)
})

export const readBody = Effect.fnUntraced(function*(bytes: Uint8Array) {
  const text = yield* decodeText(bytes)
  const json = yield* Effect.mapError(parseJson(text), () => refusal(400, "The body is not JSON"))
  return yield* decodeEnvelope(json, "The body")
})

/** Reads the parameters of the URL of a GET request. An empty text means the same as a missing parameter, except for `query`. */
export const readParameters = Effect.gen(function*() {
  // The router leaves a whole value as it is when a part of it is not valid. The specification asks for the decoding of `URLSearchParams`.
  const url = HttpServerRequest.toURL(yield* HttpServerRequest.HttpServerRequest)
  if (Option.isNone(url)) return yield* refuse(400, "The URL or the Host header is not valid")
  const one = (name: string) => {
    const [value, ...others] = url.value.searchParams.getAll(name)
    return others.length > 0 ? refuse(422, `The URL has the parameter "${name}" more than once`) : Effect.succeed(value)
  }
  const orAbsent = (name: string) => Effect.map(one(name), (value) => value === "" ? undefined : value)
  const json = Effect.fnUntraced(function*(name: string) {
    const text = yield* orAbsent(name)
    return text === undefined ? undefined : yield* Effect.mapError(parseJson(text), () => refusal(422, `The parameter "${name}" of the URL is not JSON`))
  })
  const query = yield* one("query")
  return yield* decodeEnvelope({
    ...(query === undefined ? {} : { query }),
    operationName: yield* orAbsent("operationName"),
    variables: yield* json("variables"),
    extensions: yield* json("extensions")
  }, "The URL")
})
