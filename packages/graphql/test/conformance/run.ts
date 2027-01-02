/**
 * Runs cases with this library in a process of its own, and prints an
 * EngineReport. All of it goes through the public API, except for responses in
 * parts, which the library also has to say which directives it ignores for.
 *
 * Usage: run.ts < cases.json
 */
import { Effect, Exit, Logger, Option, Result, Stream } from "effect"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { type Divided, type EngineInput, type EngineReport, type Json, type Outcome, readResponse, type ResponseStream } from "../../../../test/conformance/outcome.ts"
import { makeRecorder } from "../../../../test/conformance/recorder.ts"
import * as Gql from "../../src/index.ts"
import { executeIncrementally } from "../../src/internal/incremental-execution.ts"
import { declareSchema, OutsideSubset } from "./sdl.ts"

const messages = (errors: ReadonlyArray<{ readonly message: string }>): string => errors.map(({ message }) => message).join("\n")

const findElement = (schema: Gql.CompiledSchema<unknown>, coordinate: string): Effect.Effect<Outcome> =>
  Effect.match(Gql.resolveCoordinate(schema, coordinate), {
    onFailure: ({ message, phase }) => ({ phase: phase === "resolve" ? "validate" : phase, reason: message, errors: [{}], calls: [] }),
    onSuccess: Option.match({
      onNone: () => ({ phase: "execute", data: null, errors: [], calls: [] }),
      onSome: (element) => {
        // The cases are about which element it is, and not about what the schema says of it.
        const { deprecated: _, description: __, ...data } = element
        return { phase: "execute", data, errors: [], calls: [] }
      }
    })
  })

/** The outcome, or why the library cannot run the case: what it says about a feature, or what the schema needs. */
const runCase = Effect.fn(function*({ coordinate, document = "", id, operationName, root = {}, schema, source = { events: [] }, take = Number.POSITIVE_INFINITY, variables }: EngineInput) {
  const recorder = makeRecorder()
  let released = 0
  const declared = yield* Effect.result(Effect.try({
    try: () => declareSchema(schema, root, recorder, { ...source, onRelease: () => released++ }),
    catch: (error) => {
      // Anything else is a mistake in the case, and has to stop the run.
      if (!(error instanceof OutsideSubset)) throw error
      return error
    }
  }))
  if (Result.isFailure(declared)) return Result.fail(`The schema needs ${declared.failure.message}`)
  // GraphQL.js runs a request with any amount of work, so that limit would be a difference.
  const checked = yield* Effect.result(Gql.compile(declared.success, { limits: { work: Number.MAX_SAFE_INTEGER } }))
  if (Result.isFailure(checked)) return Result.succeed<Outcome>({ phase: "schema", reason: checked.failure.message, errors: [], calls: [] })
  const compiled = checked.success
  if (coordinate !== undefined) return Result.succeed(yield* findElement(compiled, coordinate))
  /** Takes the results of a subscription until the client has enough. */
  const readStream = Effect.fnUntraced(function*(stream: Stream.Stream<Gql.ExecutionResult, Gql.SubscriptionError>) {
    const results: Array<ResponseStream["results"][number]> = []
    const exit = yield* Effect.exit(Stream.runForEach(Stream.take(stream, take), (result) => Effect.sync(() => {
      results.push(readResponse(id, result))
    })))
    return { results, end: Exit.isFailure(exit) ? "error" : results.length === take ? "unsubscribed" : "complete", released } satisfies ResponseStream
  })
  const prepared = yield* Effect.result(Gql.prepare(compiled, { document, operationName }))
  // Runs every document, also one that `prepare` refuses, to see that no resolver runs.
  const result = yield* Gql.execute(compiled, { document, operationName, variables })
  const response = readResponse(id, result)
  const ran = recorder.take()
  const { calls } = ran
  const decided = new Map<number, Set<boolean>>()
  const payloads = yield* Stream.runCollect(executeIncrementally(compiled, { document, operationName, variables }, {
    onDecided: (offset, isIgnored) => decided.set(offset, (decided.get(offset) ?? new Set()).add(isIgnored))
  }))
  const ranInParts = recorder.take()
  // It may ignore a list that would need a `subPath`. A `@defer` it only ignores when planning reads too much, which no case does.
  for (const [offset, answers] of decided) if (answers.has(true) && !document.startsWith("@stream", offset)) return yield* Effect.die(new Error(`${id} ignored the @defer at ${offset}`))
  const acted = [...decided].flatMap(([offset, answers]) => answers.has(true) ? [] : [offset])
  const isMixed = [...decided.values()].some(({ size }) => size > 1)
  const [only, ...others] = payloads
  // Without a directive to act on, it has to do the same as `execute`.
  if (acted.length === 0 && !isMixed && JSON.stringify([payloads, ranInParts]) !== JSON.stringify([[result], ran])) {
    return yield* Effect.die(new Error(`${id} gave ${JSON.stringify([result, ran])} at once, but ${JSON.stringify([payloads, ranInParts])} when it may come in parts`))
  }
  const divided: Divided | undefined = only === undefined || (acted.length === 0 && !isMixed) ? undefined : {
    phase: "execute",
    ...(others.length === 0 && !("hasNext" in only) ? readResponse(id, only) : { errors: [], payloads: payloads as unknown as ReadonlyArray<Json> }),
    ...ranInParts,
    acted,
    isMixed
  }
  if (Result.isFailure(prepared)) {
    const { errors: refused, message, phase } = prepared.failure
    if (calls.length > 0 || "data" in result || JSON.stringify(refused) !== JSON.stringify(result.errors)) {
      return yield* Effect.die(new Error(`${id} was refused by prepare, but execute returned ${JSON.stringify({ result, calls })}`))
    }
    return Result.succeed<Outcome>({ phase: phase === "select" ? "request" : phase, reason: message, errors: response.errors, calls })
  }
  // No other operation has a source, so this says nothing about those.
  const subscribed = yield* Effect.scoped(Effect.gen(function*() {
    const started = yield* Gql.subscribe(compiled, { document, operationName, variables })
    return Result.isSuccess(started) ? Result.succeed(yield* readStream(started.success)) : Result.fail(started.failure)
  }))
  const isSubscription = Result.isSuccess(subscribed) || !(subscribed.failure.errors ?? []).some(({ message }) => message === "Only subscriptions are available here")
  if (isSubscription) {
    // `execute` ran no part of it.
    if (calls.length > 0 || "data" in result) return yield* Effect.die(new Error(`${id} is a subscription, but execute returned ${JSON.stringify({ result, calls })}`))
    const own = recorder.take()
    return Result.succeed<Outcome>(Result.isSuccess(subscribed)
      ? { phase: "execute", errors: [], ...own, stream: subscribed.success }
      : { ...readResponse(id, subscribed.failure), phase: "request", reason: messages(subscribed.failure.errors ?? []), calls: own.calls })
  }
  // A request that starts with the prepared operation has to do the same.
  const again = yield* Gql.execute(compiled, { operation: prepared.success, variables })
  const both = [[result, ran], [again, recorder.take()]].map((each) => JSON.stringify(each))
  if (both[0] !== both[1]) {
    return yield* Effect.die(new Error(`${id} gave ${both[0]}, but its prepared operation ${both[1]}`))
  }
  return Result.succeed<Outcome>(
    "data" in response
      ? { ...response, phase: "execute", ...ran, ...(divided === undefined ? {} : { divided }) }
      : { ...response, phase: "request", reason: messages(result.errors ?? []), calls }
  )
})

const cases = JSON.parse(readFileSync(0, "utf8")) as ReadonlyArray<EngineInput>
const outcomes: Record<string, Outcome> = {}
const refused: Record<string, string> = {}
for (const input of cases) {
  try {
    // The library logs the cause of a masked error, and standard output is for the report.
    const result = await Effect.runPromise(runCase(input).pipe(Effect.provide(Logger.layer([]))))
    if (Result.isSuccess(result)) outcomes[input.id] = result.success
    else refused[input.id] = result.failure
  } catch (error) {
    throw new Error(`${input.id} stopped the engine`, { cause: error })
  }
}
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { readonly version: string }
const report: EngineReport = {
  engine: "effect-graphql",
  version,
  entry: fileURLToPath(import.meta.resolve("../../src/index.ts")),
  outcomes,
  refused
}
console.log(JSON.stringify(report))
