import { Effect, identity, Predicate, Result, Schema } from "effect"
import { definition, settings } from "./internal/definition.ts"
import { execute as run, executeInParts, type ExecutionResult, type PartsOptions, type RequestError } from "./internal/execution.ts"
import { quote } from "./internal/fragments.ts"
import type { DocumentNode, OperationNode } from "./internal/language/ast.ts"
import { parseDocument } from "./internal/language/parser.ts"
import { makeLocator } from "./internal/language/source.ts"
import type { Location, Operation } from "./internal/operation.ts"
import type { InputBudget } from "./internal/coercion.ts"
import type { VariableValue, VariableValues } from "./internal/literal.ts"
import { copyJson } from "./internal/scalars.ts"
import { decodeVariables, type OnDecided, type OperationPlan, planOperation } from "./internal/plan.ts"
import { countRefused } from "./internal/telemetry.ts"
import { validate, validateLiterals } from "./internal/validation.ts"
import type { CompiledSchema } from "./Schema.ts"

export type { ExecutionResult, ResponseError, ResponseMap, ResponseValue } from "./internal/execution.ts"
export type { Location }

/**
 * An operation that `prepare` has checked. It belongs to the compiled schema
 * that it was prepared for, and can run any number of times.
 */
export interface PreparedOperation {
  /** What `prepare` found, to choose between `execute` and `subscribe`. These do not read it, so another value in a copy changes nothing about what runs. */
  readonly type: "query" | "mutation" | "subscription"
  /** What the document calls it. Absent when it has no name. The client chooses it, so it proves nothing about what the operation does. */
  readonly name?: string
  readonly [definition]: OperationPlan & { readonly schema: CompiledSchema<unknown> }
}

/** The values of variables, as they come from JSON. */
export type Variables = Readonly<Record<string, unknown>>

/** What a client asks for: a document, or an operation that is already prepared. */
export type Request =
  | {
    readonly document: string
    readonly operation?: undefined
    /** Which operation of the document to run. It may be absent when there is only one. */
    readonly operationName?: string | null | undefined
    readonly variables?: Variables | null | undefined
  }
  | {
    readonly operation: PreparedOperation
    readonly document?: undefined
    readonly operationName?: undefined
    readonly variables?: Variables | null | undefined
  }

/** The document cannot run. No resolver has run, and `errors` is safe to send to the client. */
export class InvalidRequestError extends Schema.TaggedError<InvalidRequestError>()("InvalidRequestError", {
  /**
   * `parse` when the text is not a GraphQL document or exceeds a limit,
   * `validate` when the document does not fit the schema or exceeds a limit
   * with its fragments in place, and `select` when
   * it does not have the operation that was asked for.
   */
  phase: Schema.Literals(["parse", "validate", "select"]),
  errors: Schema.Array(Schema.Struct({
    message: Schema.String,
    locations: Schema.optionalKey(Schema.Array(Schema.Struct({ line: Schema.Number, column: Schema.Number })))
  }))
}) {
  override get message(): string {
    return this.errors.map(({ locations, message }) =>
      [...(locations ?? []).map(({ column, line }) => `${line}:${column}`), message].join(" ")).join("\n")
  }
}

/**
 * Reads a document, checks all of it against the schema, and selects the
 * operation to run. Use it to check a document early, or to run the same
 * operation more than once without that work.
 */
export const prepare = Effect.fn("GraphQL.prepare")(function*<R>(
  schema: CompiledSchema<R>,
  { document, operationName }: { readonly document: string; readonly operationName?: string | null | undefined }
): Effect.fn.Return<PreparedOperation, InvalidRequestError> {
  const { introspection, limits } = schema[settings]
  const locate = makeLocator(document)
  const refuse = (phase: InvalidRequestError["phase"], problems: ReadonlyArray<{ readonly message: string; readonly offsets: ReadonlyArray<number> }>) =>
    Effect.andThen(countRefused(phase), new InvalidRequestError({
      phase,
      errors: problems.map(({ message, offsets }) => offsets.length === 0 ? { message } : { message, locations: offsets.map(locate) })
    }))

  const parsed = parseDocument(document, limits)
  if (Result.isFailure(parsed)) {
    const { message, offset } = parsed.failure
    return yield* refuse("parse", [{ message, offsets: offset === undefined ? [] : [offset] }])
  }
  const found = validate(parsed.success, schema[definition], limits, introspection)
  const violations = yield* validateLiterals(found, limits.errors)
  if (violations.length > 0) return yield* refuse("validate", violations)

  const operation = selectOperation(parsed.success, operationName ?? undefined)
  if (Result.isFailure(operation)) return yield* refuse("select", [{ message: operation.failure, offsets: [] }])
  const plan = planOperation(operation.success, found.fragments, schema[definition], locate)
  return { type: plan.type, ...(plan.name === undefined ? {} : { name: plan.name }), [definition]: { ...plan, schema } }
})

const selectOperation = ({ operations }: DocumentNode, name: string | undefined): Result.Result<OperationNode, string> => {
  const [first, second] = operations
  if (name === undefined) {
    if (first === undefined) return Result.fail("The document has no operation")
    return second === undefined ? Result.succeed(first) : Result.fail("The document has more than one operation, so the request has to name one")
  }
  const named = operations.find((operation) => operation.name?.text === name)
  return named === undefined ? Result.fail(`The document has no operation with the name ${quote(name)}`) : Result.succeed(named)
}

/** Something that is checked, or the errors for the client. */
export type Checked<A> = Result.Result<A, ReadonlyArray<RequestError>>

/** An operation with its variables in place. */
export interface BoundOperation extends Operation {
  readonly name: string | undefined
  readonly inputs: InputBudget
}

/** Finds the operation of a request. */
export const readRequest = <R>(schema: CompiledSchema<R>, request: Request): Effect.Effect<Checked<PreparedOperation>> =>
  request.operation !== undefined ? Effect.succeed(Result.succeed(request.operation)) : Effect.match(prepare(schema, request), {
    onFailure: ({ errors }) => Result.fail(errors),
    onSuccess: Result.succeed
  })

/** Refuses an operation of a type that a function or an endpoint does not run. */
export const refuseType = Effect.fnUntraced(function*(operation: PreparedOperation, message: string): Effect.fn.Return<Checked<never>> {
  const { locate, offset } = operation[definition]
  yield* countRefused("operation")
  return Result.fail([{ message, locations: [locate(offset)] }])
})

/**
 * Gives a copy that nobody can change, and makes it when something asks for it the first time. It leaves alone what is
 * not JSON, such as an instance of a class that a codec made.
 */
const freezer = (value: unknown): () => unknown => {
  let copy: { readonly value: unknown } | undefined
  return () => (copy ??= { value: Predicate.isObjectOrArray(value) ? copyJson(value, identity, true) : value }).value
}

/**
 * The variables are decoded once, and each field and each event that uses one gets the same value. A resolver that
 * changes it may not change it for the others. A copy for each would cost as much as the value is large, for a request
 * that the client sent once. So they share one that is frozen.
 */
const freezeValue = ({ decoded, size, source }: VariableValue): VariableValue => {
  const [readDecoded, readSource] = [freezer(decoded), freezer(source.kind === "Variable" ? source.value : undefined)]
  return {
    get decoded() {
      return readDecoded()
    },
    size,
    source: source.kind !== "Variable" ? source : {
      ...source,
      get value() {
        return readSource()
      }
    }
  }
}

const hasParts = ({ decoded, source }: VariableValue) =>
  Predicate.isObjectOrArray(decoded) || (source.kind === "Variable" && Predicate.isObjectOrArray(source.value))

/** Most requests only have texts and numbers, or nothing. Nobody can change those, so they need no copy. */
const freezeValues = (values: VariableValues): VariableValues => {
  for (const value of values.values()) {
    if (hasParts(value)) return new Map(Array.from(values, ([name, each]) => [name, freezeValue(each)]))
  }
  return values
}

/** Decodes the variables of an operation and estimates its work. What it gives makes the operation for a run. */
export const bind = Effect.fnUntraced(function*<R>(
  schema: CompiledSchema<R>,
  operation: PreparedOperation,
  variables: Variables | null | undefined
): Effect.fn.Return<Checked<(inParts?: { readonly onDecided?: OnDecided | undefined }) => BoundOperation>> {
  const plan = operation[definition]
  if (plan.schema !== schema) return yield* Effect.die(new Error("The operation was prepared for another schema"))

  const { limits } = schema[settings]
  const budget = { left: limits.inputs }
  const { problems, values } = yield* decodeVariables(plan, variables ?? {}, limits.depth, budget)
  if (problems.length > 0) {
    yield* countRefused("variables")
    const errors = problems.slice(0, limits.errors).map(({ message, offset }) => ({
      message,
      ...(offset === undefined ? {} : { locations: [plan.locate(offset)] })
    }))
    return Result.fail(problems.length > errors.length ? [...errors, { message: `The request has more than ${limits.errors} errors` }] : errors)
  }
  const postponed = plan.findPostponed(values)
  if (postponed !== undefined) {
    yield* countRefused("variables")
    return Result.fail([{ message: `A subscription can only use "@${postponed.name}" when its argument "if" is false`, locations: [plan.locate(postponed.offset)] }])
  }
  // Written so that a limit that is not a number refuses everything, instead of nothing.
  if (!(plan.estimate(values, limits.listSize) <= limits.work)) {
    yield* countRefused("work")
    const message = `The operation can need more work than the limit of ${limits.work}, if each list has ${limits.listSize} items`
    return Result.fail([{ message, locations: [plan.locate(plan.offset)] }])
  }
  const shared = freezeValues(values)
  return Result.succeed((inParts) => {
    // Each run has the values that decoding left.
    const inputs = { ...budget }
    const selections = inParts && plan.bindParts(shared, inputs, limits.selections, inParts.onDecided)
    return { type: plan.type, name: plan.name, selections: selections ?? plan.bind(shared, inputs), inputs }
  })
})

const optionsOf = <R>(schema: CompiledSchema<R>, { inputs, name }: BoundOperation) => {
  const { concurrency, limits } = schema[settings]
  return { concurrency, inputs, name, work: limits.work }
}

/** Runs an operation that is checked, for an event when it is a subscription. */
export const runBound = <R>(schema: CompiledSchema<R>, operation: BoundOperation): Effect.Effect<ExecutionResult, never, R> =>
  run(schema, operation, optionsOf(schema, operation))

/** Checks a query or a mutation as `admit` does. What it gives runs it, and sends the parts that come later. */
export const bindInParts = Effect.fnUntraced(function*<R>(
  schema: CompiledSchema<unknown, R>,
  operation: PreparedOperation,
  variables: Variables | null | undefined,
  onDecided?: OnDecided | undefined
): Effect.fn.Return<Checked<(parts: PartsOptions) => Effect.Effect<void, never, R>>> {
  if (operation[definition].type === "subscription") return yield* refuseType(operation, "Subscriptions are not available here")
  return Result.map(yield* bind(schema, operation, variables), (makeOperation) => (parts) => {
    const bound = makeOperation({ onDecided })
    return executeInParts(schema as CompiledSchema<R>, bound, optionsOf(schema, bound), parts)
  })
})

/**
 * Checks everything about a query or a mutation. No resolver runs before the
 * effect in the result does, so a server can build what the request needs in
 * between.
 */
export const admit = Effect.fnUntraced(function*<R>(
  schema: CompiledSchema<unknown, R>,
  operation: PreparedOperation,
  variables: Variables | null | undefined
): Effect.fn.Return<Checked<Effect.Effect<ExecutionResult, never, R>>> {
  if (operation[definition].type === "subscription") return yield* refuseType(operation, "Subscriptions are not available here")
  return Result.map(yield* bind(schema, operation, variables), (makeOperation) =>
    // Only the source and the resolver of a subscription need more than `R`, and this operation is none.
    runBound(schema as CompiledSchema<R>, makeOperation()))
})

/**
 * Runs a request and returns what to send to the client. It never fails: a
 * request that cannot run gives a result with `errors` and without `data`,
 * and none of its resolvers run. Interrupting it interrupts its resolvers.
 *
 * Running an operation that was prepared for another schema is a mistake in
 * the application, and therefore a defect.
 */
export const execute = Effect.fn("GraphQL.execute")(function*<R>(
  schema: CompiledSchema<unknown, R>,
  request: Request
): Effect.fn.Return<ExecutionResult, never, R> {
  const prepared = yield* readRequest(schema, request)
  if (Result.isFailure(prepared)) return { errors: prepared.failure }
  const admitted = yield* admit(schema, prepared.success, request.variables)
  return Result.isFailure(admitted) ? { errors: admitted.failure } : yield* admitted.success
})
