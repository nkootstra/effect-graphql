import { Array as Arr, Effect } from "effect"
import type { InputDefinition, Literal, OutputDefinition } from "./definition.ts"

/** Why a value does not fit a type. The path leads to the item of a list that is wrong. */
export interface InputProblem {
  readonly path: ReadonlyArray<number>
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

/** `"ids[1]" is not a valid ID`. It never repeats the value, which may be private. */
export const describeProblem = (name: string, { message, path }: InputProblem): string =>
  `"${name}${path.map((index) => `[${index}]`).join("")}" ${message}`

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

/** Converts a value from the client, such as a variable, to what a resolver receives. It may have `Written` and `Bound` parts. */
export const decodeInput = (type: InputDefinition, input: unknown): Effect.Effect<unknown, InputProblem> =>
  convert(type, input, "decode")

/** Converts a value of the application, such as a default, to what a client would send for it. */
export const encodeInput = (type: InputDefinition, value: unknown): Effect.Effect<unknown, InputProblem> =>
  convert(type, value, "encode")

const convert = (type: InputDefinition, value: unknown, direction: "decode" | "encode"): Effect.Effect<unknown, InputProblem> => {
  // An application that declares undefined made a mistake, and a client cannot send it.
  if (value === undefined && direction === "encode") return Effect.fail({ path: [], message: "is undefined" })
  if (value === null || value === undefined) {
    return type.kind === "NonNull" ? Effect.fail({ path: [], message: "is required" }) : Effect.succeed(null)
  }
  if (value instanceof Bound) {
    // A variable with a default may be used where null is forbidden, and the request can give it the value null.
    return type.kind === "NonNull" && value.value === null
      ? Effect.fail({ path: [], message: "is required", offset: value.offset })
      : Effect.succeed(value.value)
  }
  const nullable = type.kind === "NonNull" ? type.inner : type
  if (nullable.kind !== "List") {
    return Effect.mapError(value instanceof Written ? nullable.decodeLiteral(value.literal) : nullable[direction](value), () => ({ path: [], message: `is not a valid ${nullable.name}` }))
  }
  if (Arr.isArray(value)) {
    // Counts to the length, because a value may have its own iterator.
    const items = Array.from({ length: value.length }, (_, index): unknown => value[index])
    return Effect.forEach(items, (item, index) =>
      Effect.mapError(convert(nullable.item, item, direction), (problem) => ({ ...problem, path: [index, ...problem.path] })))
  }
  // A client may leave out the brackets around one item. An application may not.
  return direction === "encode"
    ? Effect.fail({ path: [], message: `is not a valid ${typeName(nullable)}` })
    : Effect.map(Effect.suspend(() => convert(nullable.item, value, direction)), (item) => [item])
}
