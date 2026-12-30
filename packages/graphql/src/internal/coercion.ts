import { Array as Arr, Effect } from "effect"
import type { InputDefinition, OutputDefinition } from "./definition.ts"

/** Why a value does not fit a type. The path leads to the item of a list that is wrong. */
export interface InputProblem {
  readonly path: ReadonlyArray<number>
  /** Follows the name of the value, as in `is not a valid ID`. */
  readonly message: string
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

/** Converts a value from the client, such as a variable, to what a resolver receives. */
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
  const nullable = type.kind === "NonNull" ? type.inner : type
  if (nullable.kind === "Scalar") {
    return Effect.mapError(nullable[direction](value), () => ({ path: [], message: `is not a valid ${nullable.name}` }))
  }
  if (Arr.isArray(value)) {
    // Counts to the length, because a value may have its own iterator.
    const items = Array.from({ length: value.length }, (_, index): unknown => value[index])
    return Effect.forEach(items, (item, index) =>
      Effect.mapError(convert(nullable.item, item, direction), ({ message, path }) => ({ path: [index, ...path], message })))
  }
  // A client may leave out the brackets around one item. An application may not.
  return direction === "encode"
    ? Effect.fail({ path: [], message: `is not a valid ${typeName(nullable)}` })
    : Effect.map(Effect.suspend(() => convert(nullable.item, value, direction)), (item) => [item])
}
