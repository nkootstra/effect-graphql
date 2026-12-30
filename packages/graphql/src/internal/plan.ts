import { Effect, Result } from "effect"
import { decodeInput, describeProblem } from "./coercion.ts"
import type { InputDefinition } from "./definition.ts"
import type { FieldNode, OperationNode, ValueNode } from "./language/ast.ts"
import type { Problem } from "./language/source.ts"
import type { ArgumentProblem, Location, Selection } from "./operation.ts"
import { namedType, type ObjectPlan, type Registry } from "./registry.ts"
import { fieldsOf, groupBy, responseKeyOf, variableType } from "./validation.ts"

/** The decoded values of the variables of one request. A variable without a value has no entry. */
type VariableValues = ReadonlyMap<string, unknown>

interface VariablePlan {
  readonly name: string
  readonly type: InputDefinition
  readonly offset: number
  readonly defaultValue?: ValueNode
}

/** An operation that is valid for its schema and waits for its variables. */
export interface OperationPlan {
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
  if (variables.length > 0) return { variables, locate, bind }
  const selections = bind(new Map<string, unknown>())
  return { variables, locate, bind: () => selections }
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
        // Reads the literal for each use, so that a resolver that changes its arguments changes no other use.
        given.set(name, Effect.suspend(() => Effect.fromResult(readLiteral(value, argument.type, values, locate))))
      }
      return { responseKey, field, args: given, locations, ...(bindChildren === undefined ? {} : { selections: bindChildren(values) }) }
    }
  })
  return (values) => plans.map((plan) => plan(values))
}

/**
 * The decoded value of a literal that validation accepts. Only a variable can
 * still make it wrong: one with a default may be used where null is forbidden,
 * and the request can give it the value null.
 */
const readLiteral = (
  literal: ValueNode,
  type: InputDefinition,
  values: VariableValues,
  locate: OperationPlan["locate"]
): Result.Result<unknown, ArgumentProblem> => {
  const value = literal.kind === "Variable" ? values.get(literal.name) ?? null : undefined
  if (value === null || literal.kind === "Null") {
    return type.kind === "NonNull" ? Result.fail({ path: [], message: "is required", location: locate(literal.offset) }) : Result.succeed(null)
  }
  // The type of the variable fits this place, so its value does too.
  if (value !== undefined) return Result.succeed(value)

  const nullable = type.kind === "NonNull" ? type.inner : type
  if (literal.kind !== "List" || nullable.kind !== "List") return Result.succeed(readItem(literal, type))
  const items: Array<unknown> = []
  for (const [index, item] of literal.items.entries()) {
    const read = readLiteral(item, nullable.item, values, locate)
    if (Result.isFailure(read)) return Result.fail({ ...read.failure, path: [index, ...read.failure.path] })
    items.push(read.success)
  }
  return Result.succeed(items)
}

/** Reads a literal without brackets, and puts it in as many lists as the type has. */
const readItem = (literal: ValueNode, type: InputDefinition): unknown => {
  let lists = 0
  let current = type
  while (current.kind !== "Scalar") {
    if (current.kind === "List") lists++
    current = current.kind === "List" ? current.item : current.inner
  }
  let value = current.decodeLiteral(literal)
  for (; lists > 0; lists--) value = [value]
  return value
}

/** Decodes the variables that the operation declares, and reports every one that does not fit. Others are ignored. */
export const decodeVariables = Effect.fnUntraced(function*(
  { locate, variables }: OperationPlan,
  given: Readonly<Record<string, unknown>>
) {
  const problems: Array<Problem> = []
  const values = new Map<string, unknown>()
  for (const { defaultValue, name, offset, type } of variables) {
    const input = Object.hasOwn(given, name) ? given[name] : undefined
    if (input === undefined && defaultValue !== undefined) values.set(name, Result.getOrNull(readLiteral(defaultValue, type, new Map<string, unknown>(), locate)))
    else if (input !== undefined || type.kind === "NonNull") {
      yield* Effect.match(decodeInput(type, input), {
        onFailure: (problem) => {
          problems.push({ message: `Variable ${describeProblem(`$${name}`, problem)}`, offset })
        },
        onSuccess: (value) => {
          values.set(name, value)
        }
      })
    }
  }
  return { problems, values }
})
