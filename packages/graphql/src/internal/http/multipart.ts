import { Stream } from "effect"
import type { InitialResult, UpdateResult } from "../delivery.ts"
import type { ExecutionResult } from "../execution.ts"

/** The version of the format that clients ask for: https://specs.apollo.dev/incremental/v0.2/ */
export const incrementalSpec = "v0.2"

/** A line with the boundary starts with two more dashes. No JSON text has a line break in it, so none can look like one. */
export const multipartType = `multipart/mixed; boundary="-"; incrementalSpec=${incrementalSpec}`

type AnyResult = ExecutionResult | InitialResult | UpdateResult
const isLast = (result: AnyResult) => !("hasNext" in result && result.hasNext)

/**
 * Writes the results of a response as the parts of one body. The boundary comes
 * directly after each part, because clients only read a part when they see the
 * next boundary. Only the last result has the boundary that ends the body, so
 * a client can see that a response was cut off. The body ends there as well, so
 * a service that cannot be released after it takes nothing from the client.
 */
export const writeParts = <E, R>(results: Stream.Stream<AnyResult, E, R>): Stream.Stream<Uint8Array, E, R> =>
  results.pipe(
    Stream.takeUntil(isLast),
    Stream.map((result) => `content-type: application/json; charset=utf-8\r\n\r\n${JSON.stringify(result)}\r\n---${isLast(result) ? "--" : ""}\r\n`),
    Stream.prepend(["\r\n---\r\n"]),
    Stream.encodeText
  )
