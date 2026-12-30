/** Plain data that both engines and the expectations use. */
export type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [key: string]: Json }

/** Where a request stopped. `execute` means that field execution started. */
export type Phase = "schema" | "parse" | "validate" | "request" | "execute"

export interface ErrorPosition {
  readonly path?: ReadonlyArray<string | number>
  readonly locations?: ReadonlyArray<{ readonly line: number; readonly column: number }>
}

/** An expected error. `unspecified` marks a location that the specification leaves open. */
export interface ExpectedError {
  /**
   * The resolver, listed in `optionalCalls`, that raises this error. The
   * specification lets an engine cancel a sibling that has not produced a value.
   * Once this resolver ran, its error happened and has to be reported.
   */
  readonly raisedBy?: string
  readonly path?: ReadonlyArray<string | number>
  readonly locations?: ErrorPosition["locations"] | "unspecified"
}

export interface Outcome {
  readonly phase: Phase
  /** Why the engine rejected the case before execution, in its own words. See `reference/reasons.json` and `native/reasons.json`. */
  readonly reason?: string
  /** Absent when the response must not have a `data` key. `null` is a different result. */
  readonly data?: Json
  readonly errors: ReadonlyArray<ErrorPosition>
  /** The resolvers that ran, as `Type.field`, in starting order. */
  readonly calls: ReadonlyArray<string>
}

export interface ExpectedOutcome extends Omit<Outcome, "errors"> {
  readonly errors: ReadonlyArray<ExpectedError>
  /** Resolvers in `calls` that an engine may cancel before they start, once for each call. */
  readonly optionalCalls?: ReadonlyArray<string>
  /** `serial` when the resolvers have to start in the listed order, as root fields of a mutation do. */
  readonly callOrder?: "serial"
  /** Lists in `data`, such as `__schema.directives`, whose order the specification leaves open. */
  readonly unorderedLists?: ReadonlyArray<string>
}

export interface ConformanceCase {
  /** Stable. It names the test, and coverage.json refers to it. */
  readonly id: string
  readonly schema: string
  /**
   * The root value. An object with `$error` makes its field fail, and `$arguments`
   * makes its field return the arguments it received as JSON text with sorted keys,
   * because the specification does not order them.
   */
  readonly root?: { readonly [key: string]: Json }
  readonly document?: string
  readonly variables?: { readonly [key: string]: Json }
  readonly operationName?: string
  readonly expected: ExpectedOutcome
}

export interface EngineReport {
  readonly engine: "graphql-js" | "effect-graphql"
  readonly version: string
  /** The file that was loaded, to show which installation answered. */
  readonly entry: string
  readonly outcomes: Readonly<Record<string, Outcome>>
  /** The cases that need a feature that the library does not have, with what it says about them. None of their resolvers ran. */
  readonly refused?: Readonly<Record<string, string>>
}

/** Whether an entry of a response has no other keys than these, and extensions that are a map. */
const isKnown = (entry: object, names: ReadonlyArray<string>): boolean =>
  Object.entries(entry).every(([name, value]) =>
    name === "extensions" ? typeof value === "object" && value !== null && !Array.isArray(value) : names.includes(name)
  )

const isPosition = (value: number): boolean => Number.isInteger(value) && value > 0

/** Whether the path and the locations of an error have the shape that the specification gives them. */
const hasValidPlaces = ({ locations, path }: ErrorPosition): boolean =>
  (path === undefined || Array.isArray(path) && path.every((step) => typeof step === "string" || Number.isInteger(step) && step >= 0)) &&
  (locations === undefined || Array.isArray(locations) && locations.length > 0 &&
    locations.every((location) => isPosition(location?.line) && isPosition(location?.column)))

/**
 * What a client reads from the response of an engine. It throws for a response
 * that the specification does not allow, because an outcome cannot express that
 * and the comparison would not see it. It also throws for other keys in an
 * error, which the specification only discourages.
 */
export const readResponse = (id: string, response: object): { readonly data?: Json; readonly errors: ReadonlyArray<ErrorPosition> } => {
  const text = JSON.stringify(response)
  const { data, errors, ...rest } = JSON.parse(text) as { readonly data?: Json; readonly errors?: ReadonlyArray<ErrorPosition & { readonly message: unknown }> }
  const hasOnlyValidErrors = errors === undefined
    ? data !== undefined
    : Array.isArray(errors) && errors.length > 0 &&
      errors.every((error) => typeof error.message === "string" && hasValidPlaces(error) && isKnown(error, ["message", "locations", "path"]))
  if (!hasOnlyValidErrors || !isKnown(rest, [])) throw new Error(`${id} returned a malformed response: ${text}`)
  return {
    ...(data === undefined ? {} : { data }),
    errors: (errors ?? []).map(({ locations, path }) => ({
      ...(path === undefined ? {} : { path }),
      ...(locations === undefined ? {} : { locations })
    }))
  }
}

/**
 * Describes how an outcome differs from the expected one. These normalizations
 * apply, and no others:
 * - errors have no order, because sibling fields may fail in any order
 * - resolvers have no order, except in a case marked as `serial`
 * - what a case marks as optional, unordered or unspecified is treated as such
 * - messages and extensions are not compared, because their text is not specified
 */
export const differences = (expected: ExpectedOutcome, actual: Outcome): ReadonlyArray<string> => {
  const found: Array<string> = []
  const compare = (what: string, left: string, right: string) => {
    if (left !== right) found.push(`${what}: expected ${left}, got ${right}`)
  }
  const unordered = expected.unorderedLists ?? []
  compare("phase", expected.phase, actual.phase)
  compare("data", describeData(expected, unordered), describeData(actual, unordered))

  const { missing, unexpected } = matchErrors(expected.errors, actual)
  if (missing.length + unexpected.length > 0) {
    found.push(`errors: missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(unexpected)}`)
  } else if (expected.errors.length > 0 && actual.errors.length === 0) {
    found.push(`errors: expected at least one of ${JSON.stringify(expected.errors)}, got none`)
  }

  const required = withoutCancelled(expected, actual.calls)
  const order = (names: ReadonlyArray<string>) => expected.callOrder === "serial" ? names : names.toSorted()
  compare("calls", JSON.stringify(order(required)), JSON.stringify(order(actual.calls)))
  return found
}

/** JSON text keeps the key order, which the specification fixes for `data`. */
const describeData = (outcome: ExpectedOutcome, unordered: ReadonlyArray<string>): string => {
  if (!("data" in outcome)) return "no data key"
  const describe = (value: Json, path: string): Json => {
    if (Array.isArray(value)) {
      const items = (value as ReadonlyArray<Json>).map((item) => describe(item, path))
      return unordered.includes(path) ? items.toSorted((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1) : items
    }
    if (typeof value !== "object" || value === null) return value
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, describe(item, path === "" ? key : `${path}.${key}`)])
    )
  }
  return JSON.stringify(describe(outcome.data ?? null, ""))
}

const matchErrors = (expected: ReadonlyArray<ExpectedError>, actual: Outcome) => {
  const unexpected = [...actual.errors]
  // Exact expectations choose first, so that an open one cannot take their match.
  const exactFirst = expected.toSorted((a, b) => Number(a.locations === "unspecified") - Number(b.locations === "unspecified"))
  const missing = exactFirst.filter((error) => {
    const happened = error.raisedBy === undefined || actual.calls.includes(error.raisedBy)
    const index = !happened ? -1 : unexpected.findIndex((candidate) =>
      JSON.stringify(candidate.path) === JSON.stringify(error.path) &&
      (error.locations === "unspecified" || JSON.stringify(candidate.locations) === JSON.stringify(error.locations))
    )
    if (index >= 0) unexpected.splice(index, 1)
    return index < 0 && happened
  })
  return { missing, unexpected }
}

const count = (names: ReadonlyArray<string>, call: string): number => names.filter((name) => name === call).length

/** The expected calls, without the optional ones that did not happen. */
const withoutCancelled = (expected: ExpectedOutcome, actual: ReadonlyArray<string>): ReadonlyArray<string> => {
  const calls = [...expected.calls]
  for (const call of expected.optionalCalls ?? []) {
    if (count(actual, call) < count(calls, call)) calls.splice(calls.lastIndexOf(call), 1)
  }
  return calls
}
