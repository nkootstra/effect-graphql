import { describe, expect, it } from "@effect/vitest"
import { Effect, Metric, Queue, Tracer } from "effect"
import { UrlParams } from "effect/http"
import * as GqlHttp from "../../src/http.ts"
import * as Gql from "../../src/index.ts"
import { send, withServer } from "./server.ts"

const schema = Gql.schema({
  query: { echo: Gql.field({ args: { text: Gql.String }, output: Gql.String, resolve: (_, { text }) => Effect.succeed(text ?? null) }) },
  mutation: { touch: Gql.field({ output: Gql.Boolean, resolve: () => Effect.succeed(true) }) }
})
const server = withServer(GqlHttp.route(schema, { path: "/graphql" }))

/** Gives the spans of the server in the order in which they end. */
const makeTracer = Effect.gen(function*() {
  const ended = yield* Queue.unbounded<Tracer.Span>()
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)
      const end = span.end.bind(span)
      span.end = (time, exit) => {
        end(time, exit)
        if (span.name.startsWith("GraphQL.") || span.kind === "server") Queue.offerUnsafe(ended, span)
      }
      return span
    }
  })
  return { ended, tracer }
})

describe("the spans of a request over HTTP", () => {
  it.effect("are below the span of the server, and that one has no document with the setting of the README", () =>
    Effect.gen(function*() {
      const { ended, tracer } = yield* makeTracer
      const parameters = new URLSearchParams({ query: `query Mine($text: String) { echo(text: $text) }`, variables: `{"text":"a-variable"}`, extensions: `{"trace":"an-extension"}`, page: "1" })
      yield* send(undefined, { method: "GET", url: `/graphql?${parameters.toString()}` }).pipe(
        server,
        Effect.provideService(UrlParams.CurrentRedactedNames, ["query", "variables", "extensions"]),
        Effect.provideService(Tracer.Tracer, tracer)
      )

      const [compile, prepare, operation, request] = yield* Effect.replicateEffect(Queue.take(ended), 4)
      expect([compile?.name, prepare?.name, operation?.name, request?.name]).toEqual(["GraphQL.compile", "GraphQL.prepare", "GraphQL.operation", "GET"])
      expect(operation?.parent).toMatchObject({ value: { spanId: request?.spanId } })
      expect(request?.attributes.get("url.query")).toBe("query=REDACTED&variables=REDACTED&extensions=REDACTED&page=1")
      expect([...request?.attributes.values() ?? []].join(" ")).not.toMatch(/echo|a-variable|an-extension/)
    }))
})

describe("the metrics of a request over HTTP", () => {
  it.effect("count what runs and what is refused, as they do without HTTP", () =>
    Effect.gen(function*() {
      const metrics = yield* Effect.gen(function*() {
        yield* send({ query: "mutation { touch }" })
        yield* send({ query: "{ nope }" })
        return yield* Metric.snapshot
      }).pipe(server, Effect.provideService(Metric.MetricRegistry, new Map()))

      expect(metrics.filter(({ id }) => id.startsWith("graphql_")).map(({ attributes, id }) => ({ id, attributes }))).toEqual([
        { id: "graphql_operation_duration", attributes: { type: "mutation", outcome: "success", time_unit: "milliseconds" } },
        { id: "graphql_requests_refused", attributes: { reason: "validate" } }
      ])
    }))
})
