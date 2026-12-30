import type { Literal } from "./definition.ts"
import type { ValueNode } from "./language/ast.ts"

export interface VariableValue {
  readonly decoded: unknown
  /** What the client sent, or the default. A custom scalar decodes it when the variable is inside one of its values. */
  readonly source: Literal
  /** How many values the source has. */
  readonly size: number
}

/** The values of the variables of one request. A variable without a value has no entry. */
export type VariableValues = ReadonlyMap<string, VariableValue>
export const noVariables: VariableValues = new Map()

/** A default with the names of enum values as text, which is how a client sends them. */
export const sentAs = (literal: Literal): Literal => {
  switch (literal.kind) {
    case "Enum":
      return { kind: "Variable", value: literal.name }
    case "List":
      return { kind: "List", items: literal.items.map(sentAs) }
    case "Object":
      return { kind: "Object", fields: literal.fields.map(({ name, value }) => ({ name, value: sentAs(value) })) }
    default:
      return literal
  }
}

/** The literal with the values of its variables. One without a value is null, or absent when it is a field of an object. */
export const writtenIn = (literal: ValueNode, values: VariableValues = noVariables): Literal => {
  switch (literal.kind) {
    case "Variable":
      return values.get(literal.name)?.source ?? { kind: "Null" }
    case "List":
      return { kind: "List", items: literal.items.map((item) => writtenIn(item, values)) }
    case "Object":
      return {
        kind: "Object",
        fields: literal.fields
          .filter(({ value }) => value.kind !== "Variable" || values.has(value.name))
          .map(({ name, value }) => ({ name, value: writtenIn(value, values) }))
      }
    case "Enum":
      return { kind: "Enum", name: literal.name }
    case "Boolean":
      return { kind: "Boolean", value: literal.value }
    case "Null":
      return { kind: "Null" }
    default:
      return { kind: literal.kind, text: literal.text }
  }
}
