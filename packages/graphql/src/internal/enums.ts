import { Effect } from "effect"
import type { EnumDefinition } from "./definition.ts"
import { readsLiterals } from "./scalars.ts"

/** Reads `values` once, so that later changes to it have no effect. Compilation checks it. */
export const enumDefinition = (name: string, values: Readonly<Record<string, unknown>>): Omit<EnumDefinition, "valueAnnotations"> => {
  const entries = Object.entries(values)
  const byName: ReadonlyMap<unknown, unknown> = new Map(entries)
  const byValue: ReadonlyMap<unknown, string> = new Map(entries.map(([key, value]) => [value, key]))
  return {
    kind: "Enum",
    name,
    values: entries,
    encode: (value) => {
      const found = byValue.get(value)
      return found === undefined ? Effect.fail("The enum has no such value") : Effect.succeed(found)
    },
    ...readsLiterals(
      // A string is not an enum value in a document, although it is one in JSON.
      (literal) => literal.kind === "Enum" && byName.has(literal.name) ? literal.name : undefined,
      (input) => byName.has(input) ? Effect.succeed(byName.get(input)) : Effect.fail("The enum has no such name")
    )
  }
}
