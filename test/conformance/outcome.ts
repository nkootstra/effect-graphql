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
  /** `unspecified` for an error of a request at a field: there is no result with a position for it, and nothing forbids to name the field. */
  readonly path?: ReadonlyArray<string | number> | "unspecified"
  readonly locations?: ErrorPosition["locations"] | "unspecified"
}

/**
 * Every resolver that a request can run and every error that it can have, with
 * their places in the response: what happens when an error makes only its own
 * field null, so that no engine has a reason to cancel another one.
 */
export interface Complete {
  readonly data: Json
  /**
   * Where `data` is null although the type forbids it, or although the resolver
   * did not return null there. It does not come from the reported errors, so that
   * a missing one is noticed.
   */
  readonly needsError: ReadonlyArray<ReadonlyArray<string | number>>
  readonly calls: ReadonlyArray<{ readonly call: string; readonly path: ReadonlyArray<string | number> }>
  /** `nulls` is the place that becomes null when the error does make the fields around it null. */
  readonly errors: ReadonlyArray<ErrorPosition & { readonly nulls: ReadonlyArray<string | number> }>
}

/** What a subscription that started gave to its client, and what became of its source. */
export interface ResponseStream<Problem = ErrorPosition> {
  readonly results: ReadonlyArray<{ readonly data?: Json; readonly errors: ReadonlyArray<Problem> }>
  /** `complete` when the source ended, `error` when it failed, and `unsubscribed` when the client had enough. */
  readonly end: "complete" | "error" | "unsubscribed"
  /** How often the source was told to end or ended by itself. */
  readonly released: number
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
  /** Only for a subscription that started. `data` and `errors` are then absent and empty, because each result has its own. */
  readonly stream?: ResponseStream
  /** Only for a response in parts, with each payload as the engine gave it. `data` and `errors` are then absent and empty. See incremental.ts. */
  readonly payloads?: ReadonlyArray<Json>
  /**
   * For each of `calls`, which call returned the object that it got: the index
   * of that call, and then the position of the object when it was in a list.
   * It is empty for a field of the root.
   */
  readonly origins?: ReadonlyArray<ReadonlyArray<number>>
  /** Only from the pinned GraphQL.js, for a request that runs and has no expected result. */
  readonly complete?: Complete
  /** The same for a response that may come in parts. Present when a `@stream` asks for a negative number of items, which is an error then. */
  readonly completeInParts?: Complete
  /** Only for an input with `isExplained`. */
  readonly explanation?: Explanation
  /** Only from the library, which gives one result unless the caller asks for parts: what it does then, when it acts on a directive. */
  readonly divided?: Divided
}

/** One use of `@defer`, where the fragment around it is used. A fragment that is used twice has its directives twice. */
export interface DeferUse {
  /** Where the directive is in the document, counted in characters. */
  readonly offset: number
  readonly label?: string
  /** The use around it, as its index in the list. */
  readonly around?: number
  /**
   * What GraphQL.js sends for it when the document has no other use but those
   * around it. So these are all fields that it asks for and the ones around it
   * do not, also those that another part could bring.
   */
  readonly parts: ReadonlyArray<{ readonly path: ReadonlyArray<string | number>; readonly fields: ReadonlyArray<ReadonlyArray<string | number>>; readonly hasFailed: boolean }>
}

/** What tells a right division of a response from a wrong one, when two engines divide it differently. */
export interface Explanation {
  readonly uses: ReadonlyArray<DeferUse>
  /** The response to the same document with its fragments in place. GraphQL.js 17.2.0 then loses no part. */
  readonly inPlace: Outcome
}

/** What an engine does that may ignore `@defer` and `@stream`. The response still comes at once when an error leaves nothing for its parts. */
export interface Divided extends Outcome {
  /** Where the directives are in the document that it acted on for every object, counted in characters. */
  readonly acted: ReadonlyArray<number>
  /** Whether it ignored one of the directives for some objects only, so that no document asks another engine for the same. */
  readonly isMixed: boolean
}

export interface ExpectedOutcome extends Omit<Outcome, "errors" | "origins" | "complete" | "completeInParts" | "stream" | "payloads" | "divided" | "explanation"> {
  readonly stream?: ResponseStream<ExpectedError>
  readonly errors: ReadonlyArray<ExpectedError>
  /** Resolvers in `calls` that an engine may cancel before they start, once for each call. */
  readonly optionalCalls?: ReadonlyArray<string>
  /** `serial` when the resolvers have to start in the listed order, as root fields of a mutation do. */
  readonly callOrder?: "serial"
  /** Lists in `data`, such as `__schema.directives`, whose order the specification leaves open. */
  readonly unorderedLists?: ReadonlyArray<string>
}

/** What an engine gets: a schema, the data behind it and a request. */
export interface EngineInput {
  readonly id: string
  readonly schema: string
  /**
   * The root value. An object with `$error` makes its field fail, and `$arguments`
   * makes its field return the arguments it received as JSON text with sorted keys,
   * because the specification does not order them. `$after` makes its field wait
   * for the first call of another resolver, and then return the `$value` next to it.
   */
  readonly root?: { readonly [key: string]: Json }
  /** What the source of a subscription does. Each event is the root value of one operation. */
  readonly source?: {
    readonly events: ReadonlyArray<{ readonly [key: string]: Json }>
    /** `creation` when there is no source at all, and `end` when it fails after its events. */
    readonly fails?: "creation" | "end"
  }
  /** After how many results the client of a subscription has enough. */
  readonly take?: number
  readonly document?: string
  readonly variables?: { readonly [key: string]: Json }
  readonly operationName?: string
  /** The places in the document of the only uses of `@defer` and `@stream` that GraphQL.js may act on, as `Divided` has them. Without this it acts on all. */
  readonly acted?: ReadonlyArray<number>
  /** Asks GraphQL.js for an `Explanation`, which takes one more execution for each use of `@defer`. */
  readonly isExplained?: boolean
  /**
   * A schema coordinate to resolve, instead of a document to run. `data` is then
   * the kind and the names of what it finds, or null. The phase is `parse` for a
   * text that is no coordinate, and `validate` for one that the schema cannot resolve.
   */
  readonly coordinate?: string
}

/** A case with a stable ID, which names the test. coverage.json refers to it. */
export interface ConformanceCase extends EngineInput {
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

  const [before, after] = [expected.stream, actual.stream]
  compare("stream", describeStream(before), describeStream(after))
  for (const [index, result] of (before?.results ?? []).entries()) {
    const given = after?.results[index]
    if (given === undefined) continue
    const each = { phase: "execute", calls: [] } as const
    found.push(...differences({ ...each, ...result }, { ...each, ...given }).map((text) => `result ${index + 1}: ${text}`))
  }

  const required = withoutCancelled(expected, actual.calls)
  const order = (names: ReadonlyArray<string>) => expected.callOrder === "serial" ? names : names.toSorted()
  compare("calls", JSON.stringify(order(required)), JSON.stringify(order(actual.calls)))
  return found
}

const describeStream = (stream: ResponseStream<unknown> | undefined): string =>
  stream === undefined ? "none" : `${stream.results.length} results, ${stream.end}, released ${stream.released} times`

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

/** How much of an expectation is left open. */
const openness = ({ locations, path }: ExpectedError): number => Number(locations === "unspecified") + Number(path === "unspecified")

const matchErrors = (expected: ReadonlyArray<ExpectedError>, actual: Outcome) => {
  const unexpected = [...actual.errors]
  // Exact expectations choose first, so that an open one cannot take their match.
  const exactFirst = expected.toSorted((a, b) => openness(a) - openness(b))
  const missing = exactFirst.filter((error) => {
    const happened = error.raisedBy === undefined || actual.calls.includes(error.raisedBy)
    const index = !happened ? -1 : unexpected.findIndex((candidate) =>
      (error.path === "unspecified" || JSON.stringify(candidate.path) === JSON.stringify(error.path)) &&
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
