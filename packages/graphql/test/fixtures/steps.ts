/**
 * Counts the steps of the checks of documents, in a process of its own: how
 * often each block of code runs, of the library and of Effect, as the coverage
 * of V8 says. Unlike the time, this is the same on each run. V8 only counts all
 * blocks of code that it loads after the counting has started, so these are
 * loaded last.
 *
 * What is built into the engine, such as `indexOf`, is one step, however long
 * the list is. It is only seen when it reads the document itself.
 *
 * It reads a list of `Shared` from standard input, and writes a list of `Steps`.
 */
import { readFileSync } from "node:fs"
import { Session } from "node:inspector"
import type { DocumentNode } from "../../src/internal/language/ast.ts"

/** Operations of one type that all share a fragment with this selection. */
export interface Shared {
  readonly type: "query" | "mutation" | "subscription"
  readonly selection: string
}

export interface Steps {
  /** How many steps each further operation adds. */
  readonly perOperation: number
  /** What the checks find wrong, each message once. */
  readonly messages: ReadonlyArray<string>
}

const session = new Session()
session.connect()
session.post("Profiler.enable")
session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true })
const { Effect, Result } = await import("effect")
const Gql = await import("../../src/index.ts")
const symbols = await import("../../src/internal/definition.ts")
const { parseDocument } = await import("../../src/internal/language/parser.ts")
const { validate } = await import("../../src/internal/validation.ts")

const limits = { bytes: 10_000_000, tokens: 1_000_000, depth: 64, errors: 1_000_000, selections: 1_000_000 }
const fields = { n: Gql.field({ output: Gql.Int, resolve: () => Effect.succeed(1) }) }
const schema = await Effect.runPromise(Gql.compile(Gql.schema({
  query: fields,
  mutation: fields,
  subscription: { n: Gql.subscription({ output: Gql.Int, subscribe: () => Effect.never, resolve: () => Effect.succeed(1) }) },
  // With `@defer`, one more rule reads the fragments of mutations and subscriptions.
  directives: [Gql.defer, Gql.directive("mark", { locations: ["INLINE_FRAGMENT"], repeatable: true })]
})))

/** The same document, in which each read of a property or an entry is a step. A spread reads a whole list, and is one step without this. */
const inSteps = (document: DocumentNode): DocumentNode => {
  // One for each object, because the checks remember what they have read by its identity.
  const known = new WeakMap<object, object>()
  const wrap = <A>(value: A): A => {
    if (typeof value !== "object" || value === null) return value
    const found = known.get(value) ?? new Proxy(value, { get: (target, key) => wrap<unknown>(Reflect.get(target, key)) })
    known.set(value, found)
    return found as A
  }
  return wrap(document)
}

/** The steps since the last time that this was asked. */
const takeSteps = (): number => {
  let steps = 0
  // The session answers before `post` returns.
  session.post("Profiler.takePreciseCoverage", (error, answer) => {
    if (error !== null) throw error
    for (const { functions, url } of answer.result) {
      if (url.startsWith("node:")) continue
      for (const { ranges } of functions) for (const { count } of ranges) steps += count
    }
  })
  return steps
}

const check = ({ selection, type }: Shared, operations: number) => {
  const text = `${Array.from({ length: operations }, (_, index) => `${type} A${index} { ...F }`).join(" ")} fragment F on ${type[0]?.toUpperCase()}${type.slice(1)} { ${selection} }`
  const document = inSteps(Result.getOrThrow(parseDocument(text, limits)))
  takeSteps()
  const { violations } = validate(document, schema[symbols.definition], limits, schema[symbols.settings].introspection)
  return { steps: takeSteps(), messages: [...new Set(violations.map(({ message }) => message))] }
}

const cases = JSON.parse(readFileSync(0, "utf8")) as ReadonlyArray<Shared>
console.log(JSON.stringify(cases.map((shared): Steps => {
  // What runs for the first time counts in another way.
  check(shared, 50)
  const [some, more] = [check(shared, 50), check(shared, 100)]
  return { perOperation: (more.steps - some.steps) / 50, messages: more.messages }
})))
