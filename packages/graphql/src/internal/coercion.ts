import { Array as Arr, Effect, Predicate } from "effect"
import type { InputDefinition, InputObjectDefinition, Literal, OutputDefinition } from "./definition.ts"
import { absentIn, argumentsOf } from "./record.ts"
import type { ArgumentPlan, DefaultInput, InputObjectPlan } from "./registry.ts"
import { copyJson, isPlain } from "./scalars.ts"

/** Why a value does not fit a type. The path leads to the field or the item that is wrong. */
export interface InputProblem {
  readonly path: ReadonlyArray<string | number>
  /** Follows the name of the value, as in `is not a valid ID`. */
  readonly message: string
  /** Where the value is in the document, when it is a variable there. */
  readonly offset?: number
}

/** A part of an input that is written in the document, and belongs to a type without parts. */
export class Written {
  readonly literal: Literal
  constructor(literal: Literal) {
    this.literal = literal
  }
}

/** A part of an input that a variable gives. It is decoded already, with a type that fits this place. */
export class Bound {
  readonly value: unknown
  readonly offset: number
  constructor(value: unknown, offset: number) {
    this.value = value
    this.offset = offset
  }
}

/** `"filter.ids[1]" is not a valid ID`. It never repeats the value, which may be private. */
export const describeProblem = (name: string, { message, path }: InputProblem): string =>
  `"${name}${path.map(describeStep).join("")}" ${message}`

/** A client chooses the names in its variables, so one that is no name is quoted. It could look like a path otherwise. */
const describeStep = (step: string | number): string =>
  typeof step === "string" && /^[_A-Za-z][_0-9A-Za-z]*$/.test(step) ? `.${step}` : `[${JSON.stringify(step)}]`

/** The type as the language writes it, such as `[ID!]!`. */
export const typeName = <R>(type: OutputDefinition<R> | InputDefinition): string => {
  let [before, after] = ["", ""]
  let current = type
  while (current.kind === "NonNull" || current.kind === "List") {
    if (current.kind === "NonNull") {
      after = `!${after}`
      current = current.inner
    } else {
      before += "["
      after = `]${after}`
      current = current.item
    }
  }
  return `${before}${current.name}${after}`
}

/** What the conversion of a value needs to know apart from its type. */
export interface InputContext {
  /** The named types of the schema. */
  readonly types: ReadonlyMap<string, InputObjectPlan | { readonly kind: "Scalar" | "Enum" | "Object" | "Interface" | "Union" }>
  /** How many lists and input objects may contain each other. A type that contains itself has no limit of its own. */
  readonly depth: number
  readonly budget: InputBudget
}

/** How many values the arguments and the defaults of one request may still have. */
export interface InputBudget {
  left: number
}

/**
 * For values that need no limit on their depth: defaults, which compilation has
 * checked, and literals, which the parser has limited already. They do count
 * for the budget.
 */
export const trusted = (types: InputContext["types"], budget: InputBudget): InputContext => ({ types, budget, depth: Number.POSITIVE_INFINITY })

interface Conversion extends InputContext {
  /**
   * Inside a default, those that it already has. A default can contain others,
   * and each of these two of the next, and so on. The values that a client gives
   * share nothing.
   */
  readonly defaults?: Map<ArgumentPlan, unknown>
  /** How many parts of a default, or of a variable, may still be read. */
  readonly parts?: { left: number }
}

/**
 * How deep a default may be, and how many parts it may have. They end the
 * reading of a value that contains itself, or that has the same object in so
 * many places that writing it out would never end.
 */
const [deepestDefault, largestDefault] = [10_000, 100_000]

/**
 * Converts what a document has for an argument or as the default of a variable. A field reads its arguments
 * again for each object, so that a resolver that changes them changes no other
 * value. A short document can have a long list for each of very many objects,
 * so all `size` values count each time, before `read` makes the input.
 */
export const decodeArgument = (context: InputContext, type: InputDefinition, size: number, read: () => unknown): Effect.Effect<unknown, InputProblem> =>
  Effect.mapError(Effect.suspend(() => spend(context.budget, size) ? convert(context, type, read(), "decode") : overBudget), problemOf)

/**
 * Converts the value of a variable to what a resolver receives. JSON has each
 * part in one place, but the application can call this library with an object
 * that is in many places, so what may be read depends on the size of the value.
 */
export const decodeVariable = (context: InputContext, type: InputDefinition, input: unknown, size: number): Effect.Effect<unknown, InputProblem> =>
  Effect.mapError(convert({ ...context, parts: { left: Math.max(largestDefault, size) } }, type, input, "decode"), problemOf)

/** Converts the default of an argument, which compilation has checked. Equal parts inside it are the same object. */
export const decodeDefault = (
  types: InputContext["types"],
  type: InputDefinition,
  defaultInput: DefaultInput,
  budget: InputBudget
): Effect.Effect<unknown, InputProblem> =>
  Effect.mapError(convertDefault({ ...trusted(types, budget), defaults: new Map<ArgumentPlan, unknown>() }, type, defaultInput), problemOf)

/**
 * Converts a value of the application, such as a default, to what a client would
 * send for it. It leaves out the fields that decoding adds, and checks that
 * each part can be decoded again.
 */
export const encodeInput = (types: InputContext["types"], type: InputDefinition, value: unknown): Effect.Effect<unknown, InputProblem> =>
  Effect.mapError(convert({ types, budget: { left: 0 }, depth: deepestDefault, parts: { left: largestDefault - 1 } }, type, value, "encode"), problemOf)

/** The problems of a value that is too large, whatever its type is. */
export const limitProblems = { depth: "is nested too deeply", parts: "has too many parts" }

type Direction = "decode" | "encode"

/** The path of a problem, from the outside in. A list would be copied at each level of a deep value. */
interface Steps {
  readonly step: string | number
  readonly inside: Steps | undefined
}

interface Found extends Omit<InputProblem, "path"> {
  readonly steps?: Steps | undefined
}

const problemOf = ({ steps, ...found }: Found): InputProblem => {
  const path: Array<string | number> = []
  for (let next = steps; next !== undefined; next = next.inside) path.push(next.step)
  return { ...found, path }
}

const problem = (message: string): Effect.Effect<never, Found> => Effect.fail({ message })

/**
 * Whether a value may have this many parts more. It counts them before the
 * first one is read. A value that contains itself would otherwise be copied at
 * each level before the limit ends it.
 */
const mayRead = ({ parts }: Conversion, count: number): boolean => {
  if (parts === undefined) return true
  parts.left -= count
  return parts.left >= 0
}

/** Adds the place of a part to its problem. */
const within = <A>(step: string | number, part: Effect.Effect<A, Found>): Effect.Effect<A, Found> =>
  Effect.mapError(part, (found) => ({ ...found, steps: { step, inside: found.steps } }))

/**
 * The fields of an input object, or the arguments of a directive, that have a value. The object of an application
 * can also have them from its class, such as a getter, or hide them, where
 * listing the object does not find them.
 */
export const fieldsOf = (value: { readonly [name: string]: unknown }, type: Pick<InputObjectPlan, "fields">, direction: Direction): ReadonlyMap<string, unknown> => {
  const hasClass = direction === "encode" && !isPlain(value)
  const names = direction === "encode" && !hasClass ? Object.getOwnPropertyNames(value) : Object.keys(value)
  const given = new Map(names.map((name) => [name, value[name]]))
  if (hasClass) {
    for (const name of type.fields.keys()) {
      if (given.has(name)) continue
      const part = value[name]
      // Every object has a constructor and a few methods, which are not fields.
      if (part !== (Reflect.get(Object.prototype, name) as unknown)) given.set(name, part)
    }
  }
  return new Map([...given].filter(([, part]) => part !== undefined))
}

const convert = (context: Conversion, type: InputDefinition, value: unknown, direction: Direction): Effect.Effect<unknown, Found> => {
  // An application that declares undefined made a mistake, and a client cannot send it.
  if (value === undefined && direction === "encode") return problem("is undefined")
  if (value === null || value === undefined) return type.kind === "NonNull" ? problem("is required") : Effect.succeed(null)
  if (value instanceof Bound) {
    // A variable with a default may be used where null is forbidden, and the request can give it the value null.
    return type.kind === "NonNull" && value.value === null
      ? Effect.fail({ message: "is required", offset: value.offset })
      : Effect.succeed(value.value)
  }
  const nullable = type.kind === "NonNull" ? type.inner : type
  if (nullable.kind === "InputObject") return convertObject(context, nullable, value, direction)
  if (nullable.kind !== "List") {
    const converted = value instanceof Written
      ? nullable.decodeLiteral(value.literal)
      // A codec of the application may refuse what it encoded itself.
      : direction === "decode" ? nullable.decode(value) : Effect.tap(nullable.encode(value), (input) => nullable.decode(copyJson(input)))
    return Effect.mapError(converted, () => ({ message: `is not a valid ${nullable.name}` }))
  }
  if (Arr.isArray(value)) {
    if (context.depth === 0) return problem(limitProblems.depth)
    if (!mayRead(context, value.length)) return problem(limitProblems.parts)
    const inside = { ...context, depth: context.depth - 1 }
    // Counts to the length, because a value may have its own iterator.
    const items = Array.from({ length: value.length }, (_, index): unknown => value[index])
    return Effect.forEach(items, (item, index) => within(index, convert(inside, nullable.item, item, direction)))
  }
  // A client may leave out the brackets around one item. An application may not.
  if (direction === "encode") return problem(`is not a valid ${typeName(nullable)}`)
  // A short document can declare a type with many lists for a variable with many items.
  return !spend(context.budget, 1) ? overBudget : Effect.map(Effect.suspend(() => convert(context, nullable.item, value, direction)), (item) => [item])
}

/** Takes values from the budget, unless it has fewer left. A smaller argument or default may still fit then. */
const spend = (budget: InputBudget, count: number): boolean => {
  if (!(count <= budget.left)) return false
  budget.left -= count
  return true
}
const overBudget = problem("is over the limit of input values for one request")

/** A copy of a default, for one place that leaves out its value. It counts before the copy is made. */
const convertDefault = (context: Conversion, type: InputDefinition, { size, value }: DefaultInput): Effect.Effect<unknown, Found> =>
  Effect.suspend(() => spend(context.budget, size) ? convert(context, type, copyJson(value), "decode") : overBudget)

const convertObject = Effect.fnUntraced(function*(context: Conversion, { name: objectName }: InputObjectDefinition, value: unknown, direction: Direction) {
  const type = context.types.get(objectName)
  if (type?.kind !== "InputObject") return yield* Effect.die(new Error(`The schema has no input object ${objectName}`))
  // An application may have a class for its defaults. What a client sends is JSON, and a Date or a Map in it would look empty.
  if (!Predicate.isObject(value) || value instanceof Written || (direction === "decode" && !isPlain(value))) return yield* problem(`is not a valid ${objectName}`)
  if (context.depth === 0) return yield* problem(limitProblems.depth)
  const inside = { ...context, depth: context.depth - 1 }

  const given = fieldsOf(value, type, direction)
  const parts: Array<readonly [name: string, field: ArgumentPlan, part: unknown]> = []
  for (const [name, part] of given) {
    const field = type.fields.get(name)
    if (field === undefined) return yield* within(name, problem(`is not a field of ${objectName}`))
    parts.push([name, field, part])
  }
  if (!mayRead(context, given.size)) return yield* problem(limitProblems.parts)
  if (type.isOneOf && given.size !== 1) return yield* problem("needs exactly one field")
  const converted: Array<readonly [string, unknown]> = []
  for (const [name, field, part] of parts) {
    // The type of the only field that is given accepts null in the schema, but its value cannot be null.
    const fieldType = type.isOneOf && field.type.kind !== "NonNull" ? { kind: "NonNull" as const, inner: field.type } : field.type
    converted.push([name, yield* within(name, convert(inside, fieldType, part, direction))])
  }
  const { defaulted, required } = absentIn(type.fields)
  for (const [name] of required) if (!given.has(name)) return yield* within(name, problem("is required"))
  if (direction === "encode") return Object.fromEntries(converted)
  for (const [name, field] of defaulted) {
    if (given.has(name)) continue
    const { defaults = new Map<ArgumentPlan, unknown>() } = context
    if (!defaults.has(field)) defaults.set(field, yield* within(name, convertDefault({ ...trusted(context.types, context.budget), defaults }, field.type, field.defaultInput)))
    // The value exists already. It counts as one, because a default can have very many places for it.
    else if (!spend(context.budget, 1)) return yield* within(name, overBudget)
    converted.push([name, defaults.get(field)])
  }
  return argumentsOf(type.fields, converted)
})
