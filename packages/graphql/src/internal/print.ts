import { Array as Arr, Effect, Predicate, String as Text } from "effect"
import type { InputDefinition } from "./definition.ts"
import type { InputObjectPlan } from "./registry.ts"
import { printNumber } from "./scalars.ts"

export const isName = (text: string): boolean => /^[_A-Za-z][_0-9A-Za-z]*$/.test(text)

/** The most characters that a value may have. One that has the same part in many places could have more than fit in memory. */
const maximumLength = 1_000_000

/**
 * Writes the value that a client would send for `type` in the GraphQL language.
 * Fails with the reason for a value that the language cannot express, which
 * only a custom scalar can have. It keeps its own stack, because JSON can be
 * deeper than calls can be.
 */
export const printInput: (
  types: ReadonlyMap<string, InputObjectPlan | { readonly kind: "Scalar" | "Enum" | "Object" | "Interface" | "Union" }>,
  type: InputDefinition | undefined,
  input: unknown
) => Effect.Effect<string, string> = Effect.fnUntraced(function*(
  types,
  type,
  input
) {
  let printed = ""
  /** What is left to write, the last one first. A type is absent inside a custom scalar. */
  const left: Array<string | { readonly value: unknown; readonly type: InputDefinition | undefined }> = [{ value: input, type }]
  const push = (open: string, close: string, parts: ReadonlyArray<ReadonlyArray<typeof left[number]>>) => {
    left.push(close)
    for (const [index, part] of parts.toReversed().entries()) left.push(...part.toReversed(), ...index < parts.length - 1 ? [", "] : [])
    left.push(open)
  }
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    if (typeof next === "string") {
      printed += next
      if (printed.length > maximumLength) return yield* Effect.fail(`it would have more than ${maximumLength} characters`)
      continue
    }
    const { value } = next
    const nullable = next.type?.kind === "NonNull" ? next.type.inner : next.type
    if (nullable?.kind === "Scalar" && nullable.writeLiteral !== undefined && value !== null) {
      const text = yield* printInput(types, undefined, value)
      left.push(yield* Effect.catch(nullable.writeLiteral(value, text), () => Effect.fail(`the scalar "${nullable.name}" does not read ${text.length > 100 ? "it" : text} as the same value`)))
    } else if (typeof value === "string") {
      if (nullable?.kind !== "Enum" && !Text.isWellFormed(value)) return yield* Effect.fail("it has text that is not valid Unicode")
      left.push(nullable?.kind === "Enum" ? value : JSON.stringify(value))
    } else if (typeof value === "number") left.push(printNumber(value))
    else if (Arr.isArray(value)) {
      push("[", "]", value.map((item: unknown) => [{ value: item, type: nullable?.kind === "List" ? nullable.item : undefined }]))
    } else if (Predicate.isObject(value)) {
      const plan = nullable?.kind === "InputObject" ? types.get(nullable.name) : undefined
      const entries = Object.entries<unknown>(value)
      if (!entries.every(([key]) => isName(key))) return yield* Effect.fail("it has a key that is not a valid name")
      const space = entries.length === 0 ? "" : " "
      push(`{${space}`, `${space}}`, entries.map(([key, part]) => [`${key}: `, { value: part, type: plan?.kind === "InputObject" ? plan.fields.get(key)?.type : undefined }]))
    } else left.push(`${value as boolean | null}`)
  }
  return printed
})
