import { Effect } from "effect"
import { Bound, decodeInput, decodeVariable, describeProblem, type InputContext, trusted, Written } from "./coercion.ts"
import type { InputDefinition } from "./definition.ts"
import type { FieldNode, OperationNode, ValueNode } from "./language/ast.ts"
import type { Problem } from "./language/source.ts"
import { noVariables, sentAs, type VariableValue, type VariableValues, writtenIn } from "./literal.ts"
import type { ArgumentProblem, Location, Selection } from "./operation.ts"
import { recordOf } from "./record.ts"
import { namedType, type ObjectPlan, type Registry } from "./registry.ts"
import { fieldsOf, groupBy, responseKeyOf, variableType } from "./validation.ts"

interface VariablePlan {
  readonly name: string
  readonly type: InputDefinition
  readonly offset: number
  readonly defaultValue?: ValueNode
}

/** An operation that is valid for its schema and waits for its variables. */
export interface OperationPlan {
  readonly types: InputContext["types"]
  readonly variables: ReadonlyArray<VariablePlan>
  readonly locate: (offset: number) => Location
  /** Puts the variables in the arguments. */
  readonly bind: (values: VariableValues) => ReadonlyArray<Selection>
}

/** Expects an operation without violations. */
export const planOperation = <R>(
  operation: OperationNode,
  types: Registry<R>,
  locate: (offset: number) => Location
): OperationPlan => {
  const variables = operation.variables.flatMap(({ defaultValue, name, offset, type: node }): ReadonlyArray<VariablePlan> => {
    const type = variableType(node, types)
    return type === undefined ? [] : [{ name, type, offset, ...(defaultValue === undefined ? {} : { defaultValue }) }]
  })
  const query = types.get("Query")
  const bind = query?.kind === "Object" ? planSelections(fieldsOf(operation.selectionSet), query, types, locate) : () => []
  if (variables.length > 0) return { types, variables, locate, bind }
  const selections = bind(noVariables)
  return { types, variables, locate, bind: () => selections }
}

/** Merges fields with the same response key. Validation has checked that they ask for the same field. */
const planSelections = <R>(
  fields: ReadonlyArray<FieldNode>,
  parent: ObjectPlan<R>,
  types: Registry<R>,
  locate: (offset: number) => Location
): OperationPlan["bind"] => {
  const plans = [...groupBy(fields, responseKeyOf)].map(([responseKey, group]) => {
    const [{ arguments: args, name: field }] = group
    const declaration = parent.fields.get(field)
    const locations = group.map(({ offset }) => locate(offset))

    const named = namedType(declaration?.output)
    const type = named && types.get(named.name)
    const bindChildren = type?.kind === "Object"
      ? planSelections(group.flatMap(({ selectionSet }) => selectionSet === undefined ? [] : fieldsOf(selectionSet)), type, types, locate)
      : undefined

    return (values: VariableValues): Selection => {
      const given = new Map<string, Effect.Effect<unknown, ArgumentProblem>>()
      for (const { name, value } of args) {
        const argument = declaration?.args.get(name)
        // An argument with a variable that has no value counts as left out.
        if (argument === undefined || (value.kind === "Variable" && !values.has(value.name))) continue
        // Reads the literal for each use, so that a resolver that changes its arguments changes no other use. Only the value of a variable is shared.
        given.set(name, Effect.suspend(() => decodeInput(trusted(types), argument.type, inputOf(value, argument.type, types, values))).pipe(
          Effect.mapError(({ offset, ...problem }) => offset === undefined ? problem : { ...problem, location: locate(offset) })
        ))
      }
      return { responseKey, field, args: given, locations, ...(bindChildren === undefined ? {} : { selections: bindChildren(values) }) }
    }
  })
  return (values) => plans.map((plan) => plan(values))
}

/** The input that a literal stands for, in parts that `decodeInput` reads. */
const inputOf = (literal: ValueNode, type: InputDefinition, types: InputContext["types"], values: VariableValues): unknown => {
  if (literal.kind === "Variable") return new Bound(values.get(literal.name)?.decoded ?? null, literal.offset)
  if (literal.kind === "Null") return null
  const nullable = type.kind === "NonNull" ? type.inner : type
  if (literal.kind === "List" && nullable.kind === "List") return literal.items.map((item) => inputOf(item, nullable.item, types, values))

  const named = namedType(type)
  const inputObject = named && types.get(named.name)
  let input: unknown = literal.kind === "Object" && inputObject?.kind === "InputObject"
    ? recordOf(literal.fields.flatMap(({ name, value }) => {
      const field = inputObject.fields.get(name)
      // A field with a variable that has no value counts as left out.
      return field === undefined || (value.kind === "Variable" && !values.has(value.name)) ? [] : [[name, inputOf(value, field.type, types, values)] as const]
    }))
    : new Written(writtenIn(literal, values))
  // One item may be written without the brackets of any number of lists.
  for (let current = type; current.kind === "List" || current.kind === "NonNull"; current = current.kind === "List" ? current.item : current.inner) {
    if (current.kind === "List") input = [input]
  }
  return input
}

/** Decodes the variables that the operation declares, and reports every one that does not fit. Others are ignored. */
export const decodeVariables = Effect.fnUntraced(function*(
  { types, variables }: OperationPlan,
  given: Readonly<Record<string, unknown>>,
  /** How deep the lists and input objects of a variable may contain each other. */
  depth: number
) {
  const problems: Array<Problem> = []
  const values = new Map<string, VariableValue>()
  for (const { defaultValue, name, offset, type } of variables) {
    const input = Object.hasOwn(given, name) ? given[name] : undefined
    const isDefault = input === undefined && defaultValue !== undefined
    if (isDefault || input !== undefined || type.kind === "NonNull") {
      yield* Effect.match(isDefault ? decodeInput(trusted(types), type, inputOf(defaultValue, type, types, noVariables)) : decodeVariable(types, depth, type, input), {
        onFailure: (problem) => {
          problems.push({ message: `Variable ${describeProblem(`$${name}`, problem)}`, offset })
        },
        onSuccess: (decoded) => {
          values.set(name, { decoded, source: isDefault ? sentAs(writtenIn(defaultValue)) : { kind: "Variable", value: input } })
        }
      })
    }
  }
  return { problems, values }
})
