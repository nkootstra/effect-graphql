import { Effect } from "effect"
import { typeName } from "./coercion.ts"
import type { InputDefinition, LeafDefinition } from "./definition.ts"
import type { DocumentNode, FieldNode, OperationNode, SelectionNode, SelectionSetNode, TypeNode, ValueNode, VariableDefinitionNode } from "./language/ast.ts"
import { absentIn } from "./record.ts"
import { type ArgumentPlan, type FieldPlan, type InputObjectPlan, namedType, type ObjectPlan, type Registry } from "./registry.ts"
import { builtInScalars } from "./scalars.ts"
import { writtenIn } from "./literal.ts"

/** A rule that a document breaks, at each place in the document that takes part in it. */
export interface Violation {
  readonly message: string
  readonly offsets: ReadonlyArray<number>
}

export interface Violations {
  /** Whether the document uses a part of GraphQL that this library does not have. It may be valid then. */
  readonly unsupported: boolean
  /** Empty when the document may be executed, if `literals` fit. */
  readonly violations: ReadonlyArray<Violation>
  /** The values that only code of the application can judge. */
  readonly literals: ReadonlyArray<LiteralCheck>
}

/** A value of a custom scalar, with what to report when its type refuses it. */
export interface LiteralCheck extends Violation {
  readonly type: LeafDefinition
  readonly value: ValueNode
}

/** The offsets are a list and not arguments, because a document can repeat something more often than a call can have arguments. */
type Report = (message: string, offsets: ReadonlyArray<number>) => void

const quote = (text: string) => JSON.stringify(text)

export const groupBy = <A>(items: ReadonlyArray<A>, keyOf: (item: A) => string): ReadonlyMap<string, readonly [A, ...Array<A>]> => {
  const groups = new Map<string, [A, ...Array<A>]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [item])
    else group.push(item)
  }
  return groups
}

export const responseKeyOf = (field: FieldNode): string => field.alias ?? field.name

/** The input type that a variable declares, or undefined when the schema has no such input type. */
export const variableType = <R>(node: TypeNode, types: Registry<R>): InputDefinition | undefined => {
  if (node.kind === "NonNull") {
    const inner = variableType(node.inner, types)
    // The grammar has no type with two exclamation marks.
    return inner === undefined || inner.kind === "NonNull" ? undefined : { kind: "NonNull", inner }
  }
  if (node.kind === "List") {
    const item = variableType(node.item, types)
    return item && { kind: "List", item }
  }
  const type = types.get(node.name) ?? builtInScalars.get(node.name)
  if (type?.kind === "InputObject") return type.definition
  return type === undefined || type.kind === "Object" ? undefined : type
}

/**
 * Checks every operation of a document, also those that will not run.
 *
 * A document that uses a feature that the library does not have is refused for
 * that alone. The other rules could not judge the rest of it.
 */
export const validate = <R>(document: DocumentNode, types: Registry<R>, maximum: number): Violations => {
  const violations: Array<Violation> = []
  const literals: Array<LiteralCheck> = []
  let isFull = false
  const report: Report = (message, offsets) => {
    if (isFull) return
    isFull = !(violations.length < maximum)
    violations.push(isFull ? tooMany(maximum) : { message, offsets })
  }

  // Such a document is invalid, whatever else it uses.
  if (document.typeSystemDefinition !== undefined) {
    report("A request cannot define types", [document.typeSystemDefinition.offset])
    return { unsupported: false, violations, literals }
  }
  reportUnsupported(document, report)
  if (violations.length > 0) return { unsupported: true, violations, literals }

  for (const [name, operations] of groupBy(document.operations, (operation) => operation.name?.text ?? "")) {
    if (name === "") {
      if (document.operations.length === 1) continue
      for (const { offset } of operations) report("An operation without a name must be the only operation", [offset])
    } else if (operations.length > 1) {
      report(`There is more than one operation with the name ${quote(name)}`, operations.map((operation) => operation.name?.offset ?? operation.offset))
    }
  }
  for (const operation of document.operations) validateOperation(operation, types, { report, check: (literal) => literals.push(literal), isFull: () => isFull })
  return { unsupported: false, violations, literals }
}

const tooMany = (maximum: number): Violation => ({ message: `The document has more than ${maximum} errors`, offsets: [] })

/** Adds the values of custom scalars that their types refuse. It stops as soon as there are more than `maximum` violations. */
export const validateLiterals = Effect.fnUntraced(function*({ literals, violations }: Violations, maximum: number) {
  const all = [...violations]
  for (const { message, offsets, type, value } of literals) {
    if (all.length > maximum) break
    const fits = yield* Effect.match(type.decodeLiteral(writtenIn(value)), { onFailure: () => false, onSuccess: () => true })
    if (!fits) all.push(all.length < maximum ? { message, offsets } : tooMany(maximum))
  }
  return all
})

const reportUnsupported = ({ fragments, operations }: DocumentNode, report: Report) => {
  const refuse = (feature: string, { offset }: { readonly offset: number }) => report(`${feature} are not supported yet`, [offset])
  const visit = (selection: SelectionNode, isRoot: boolean) => {
    if (selection.kind !== "Field") return refuse("Fragments", selection)
    const { directives, name, selectionSet } = selection
    if (name === "__typename" || (isRoot && (name === "__schema" || name === "__type"))) refuse("Introspection fields", selection)
    for (const directive of directives) refuse("Directives", directive)
    for (const child of selectionSet?.selections ?? []) visit(child, false)
  }
  for (const operation of operations) {
    const { directives, selectionSet, type, variables } = operation
    if (type !== "query") refuse(type === "mutation" ? "Mutations" : "Subscriptions", operation)
    for (const directive of [...variables.flatMap((variable) => variable.directives), ...directives]) refuse("Directives", directive)
    for (const selection of selectionSet.selections) visit(selection, true)
  }
  for (const fragment of fragments) refuse("Fragments", fragment)
}

/** Takes what validation finds. */
interface Findings {
  readonly report: Report
  readonly check: (literal: LiteralCheck) => void
  /** Whether there are too many errors already, so that looking for more has no use. */
  readonly isFull: () => boolean
}

const validateOperation = <R>(operation: OperationNode, types: Registry<R>, findings: Findings) => {
  const { report } = findings
  const query = types.get("Query")
  if (query?.kind !== "Object") return report("The schema has no query type", [operation.offset])

  const variables = validateVariables(operation, types, findings)
  validateSelections(operation.selectionSet, query, types, variables, findings)
  validateMerging(fieldsOf(operation.selectionSet), report)
}

/** A variable that an operation declares. Its type is undefined when that is a mistake, which is reported once. */
interface Variable {
  readonly node: VariableDefinitionNode
  readonly type: InputDefinition | undefined
}
type Variables = ReadonlyMap<string, Variable>

const validateVariables = <R>(operation: OperationNode, types: Registry<R>, findings: Findings): Variables => {
  const { report } = findings
  const variables = new Map<string, Variable>()
  const used = new Set<string>()
  // Reads every value, also those of fields and arguments that do not exist.
  const visitValue = (value: ValueNode) => {
    if (value.kind === "List") value.items.forEach(visitValue)
    if (value.kind === "Object") {
      for (const [name, fields] of groupBy(value.fields, (field) => field.name)) {
        if (fields.length > 1) report(`An input object has more than one field ${quote(name)}`, fields.map(({ offset }) => offset))
      }
      value.fields.forEach((field) => visitValue(field.value))
    }
    if (value.kind !== "Variable") return
    used.add(value.name)
    if (!variables.has(value.name)) report(`The operation does not define the variable ${quote(`$${value.name}`)}`, [value.offset])
  }
  for (const [name, nodes] of groupBy(operation.variables, (variable) => variable.name)) {
    if (nodes.length > 1) report(`There is more than one variable with the name ${quote(`$${name}`)}`, nodes.map(({ offset }) => offset))
    for (const node of nodes) {
      const type = variableType(node.type, types)
      if (type === undefined) reportVariableType(node, types, report)
      else if (node.defaultValue !== undefined) validateValue(node.defaultValue, type, { types }, findings)
      if (node.defaultValue !== undefined) visitValue(node.defaultValue)
      if (node === nodes[0]) variables.set(name, { node, type })
    }
  }

  const visitSelections = (selectionSet: SelectionSetNode) => {
    for (const field of fieldsOf(selectionSet)) {
      for (const { value } of field.arguments) visitValue(value)
      if (field.selectionSet !== undefined) visitSelections(field.selectionSet)
    }
  }
  visitSelections(operation.selectionSet)
  for (const [name, { node }] of variables) {
    if (!used.has(name)) report(`The operation does not use the variable ${quote(`$${name}`)}`, [node.offset])
  }
  return variables
}

const reportVariableType = <R>({ name, type }: VariableDefinitionNode, types: Registry<R>, report: Report) => {
  let node = type
  while (node.kind !== "Named") node = node.kind === "List" ? node.item : node.inner
  report(
    types.has(node.name)
      ? `The variable ${quote(`$${name}`)} cannot have the type ${quote(node.name)}, because that is not an input type`
      : `The schema has no type ${quote(node.name)}`,
    [node.offset]
  )
}

/** Only fields are left after a document with fragments is refused. */
export const fieldsOf = ({ selections }: SelectionSetNode): ReadonlyArray<FieldNode> => selections.filter((selection) => selection.kind === "Field")

const validateSelections = <R>(
  selectionSet: SelectionSetNode,
  parent: ObjectPlan<R>,
  types: Registry<R>,
  variables: Variables,
  findings: Findings
) => {
  const { report } = findings
  for (const node of fieldsOf(selectionSet)) {
    const field = parent.fields.get(node.name)
    if (field === undefined) {
      report(`The type ${quote(parent.name)} has no field ${quote(node.name)}`, [node.offset])
      continue
    }
    const place = quote(`${parent.name}.${node.name}`)
    validateArguments(node, field, place, { types, variables }, findings)

    const named = namedType(field.output)
    const type = named && types.get(named.name)
    if (type?.kind !== "Object") {
      if (node.selectionSet !== undefined) report(`${place} has no fields to select, because its type is ${quote(typeName(field.output))}`, [node.selectionSet.offset])
    } else if (node.selectionSet === undefined) {
      report(`${place} needs a selection of the fields of ${quote(type.name)}`, [node.offset])
    } else validateSelections(node.selectionSet, type, types, variables, findings)
  }
}

const validateArguments = <R>(node: FieldNode, field: FieldPlan<R>, place: string, scope: ValueScope<R>, findings: Findings) => {
  const { report } = findings
  const given = groupBy(node.arguments, ({ name }) => name)
  for (const [name, nodes] of given) {
    if (nodes.length > 1) report(`${place} has more than one argument ${quote(name)}`, nodes.map(({ offset }) => offset))
    const argument = field.args.get(name)
    for (const { offset, value } of nodes) {
      if (argument === undefined) report(`${place} has no argument ${quote(name)}`, [offset])
      else validateValue(value, argument.type, { ...scope, argument }, findings)
    }
  }
  for (const [name, { type }] of absentIn(field.args).required) {
    if (findings.isFull()) return
    if (!given.has(name)) {
      report(`${place} needs the argument ${quote(name)} of type ${quote(typeName(type))}`, [node.offset])
    }
  }
}

/** Where a value is. */
interface ValueScope<R> {
  readonly types: Registry<R>
  /** Absent in the default of a variable, because the grammar allows no variable in it. */
  readonly variables?: Variables
  /** The argument, or the field of an input object. Absent for the items of a list, which have no default. */
  readonly argument?: ArgumentPlan
}

const validateValue = <R>(value: ValueNode, type: InputDefinition, scope: ValueScope<R>, findings: Findings): void => {
  const { check, report } = findings
  if (value.kind === "Variable") {
    const variable = scope.variables?.get(value.name)
    if (variable?.type === undefined || isUsageAllowed(variable, type, scope.argument?.defaultInput !== undefined)) return
    return report(
      `The variable ${quote(`$${value.name}`)} of type ${quote(typeName(variable.type))} cannot be used where ${quote(typeName(type))} is expected`,
      [variable.node.offset, value.offset]
    )
  }
  if (value.kind === "Null") {
    if (type.kind === "NonNull") report(`A value of type ${quote(typeName(type))} cannot be null`, [value.offset])
    return
  }
  const nullable = type.kind === "NonNull" ? type.inner : type
  const { argument: _, ...inside } = scope
  if (value.kind === "List" && nullable.kind === "List") {
    for (const item of value.items) validateValue(item, nullable.item, inside, findings)
    return
  }
  // One item may be written without the brackets of any number of lists.
  const named = namedType(nullable)
  // A built-in scalar is not among the types when no field uses it.
  const leaf = named?.kind === "InputObject" ? scope.types.get(named.name) : named
  if (leaf === undefined || leaf.kind === "Object") return
  if (leaf.kind === "InputObject") {
    if (value.kind === "Object") return validateInputObject(value, leaf, inside, findings)
    return report(`This is not a valid value of type ${quote(typeName(type))}`, [value.offset])
  }
  const violation = { message: `This is not a valid value of type ${quote(typeName(type))}`, offsets: [value.offset] }
  if (leaf.acceptsLiteral === undefined) {
    // A value with a variable in it is only complete when the operation runs.
    if (!hasVariable(value)) check({ ...violation, type: leaf, value })
    else if (leaf.mayAccept?.(value) === false) report(violation.message, violation.offsets)
  } else if (!leaf.acceptsLiteral(value)) report(violation.message, violation.offsets)
}

const validateInputObject = <R>(value: ValueNode & { readonly kind: "Object" }, type: InputObjectPlan, scope: ValueScope<R>, findings: Findings) => {
  const { report } = findings
  const given = new Set<string>()
  for (const field of value.fields) {
    given.add(field.name)
    const place = quote(`${type.name}.${field.name}`)
    const declared = type.fields.get(field.name)
    if (declared === undefined) report(`The input object ${quote(type.name)} has no field ${quote(field.name)}`, [field.offset])
    else if (!type.isOneOf) validateValue(field.value, declared.type, { ...scope, argument: declared }, findings)
    else if (field.value.kind === "Null") report(`${place} cannot be null, because it is the one field that is given`, [field.value.offset])
    // The field accepts null in the schema, and still a value that is null is not one that is given.
    else if (declared.type.kind !== "NonNull") validateValue(field.value, { kind: "NonNull", inner: declared.type }, scope, findings)
  }
  if (type.isOneOf && value.fields.length !== 1) report(`A value of type ${quote(type.name)} needs exactly one field`, [value.offset])
  for (const [name, { type: fieldType }] of absentIn(type.fields).required) {
    if (findings.isFull()) return
    if (!given.has(name)) {
      report(`${quote(type.name)} needs the field ${quote(name)} of type ${quote(typeName(fieldType))}`, [value.offset])
    }
  }
}

const hasVariable = (value: ValueNode): boolean =>
  value.kind === "Variable"
  || (value.kind === "List" && value.items.some(hasVariable))
  || (value.kind === "Object" && value.fields.some((field) => hasVariable(field.value)))

/** A variable that may be null fits a place that may not, when one of the two has a default. */
const isUsageAllowed = ({ node: { defaultValue }, type }: Variable, location: InputDefinition, hasDefault: boolean): boolean => {
  if (type === undefined) return true
  if (location.kind !== "NonNull" || type.kind === "NonNull") return isCompatible(type, location)
  return (hasDefault || (defaultValue !== undefined && defaultValue.kind !== "Null")) && isCompatible(type, location.inner)
}

const isCompatible = (type: InputDefinition, location: InputDefinition): boolean => {
  if (location.kind === "NonNull") return type.kind === "NonNull" && isCompatible(type.inner, location.inner)
  if (type.kind === "NonNull") return isCompatible(type.inner, location)
  if (location.kind === "List") return type.kind === "List" && isCompatible(type.item, location.item)
  return type.kind !== "List" && type.name === location.name
}

/**
 * Checks that fields with the same response key ask for the same thing. Such
 * fields are always on the same object type here, so each is compared with the
 * first one only, and the work grows with the number of fields.
 */
const validateMerging = (fields: ReadonlyArray<FieldNode>, report: Report): void => {
  for (const [key, group] of groupBy(fields, responseKeyOf)) {
    const [first, ...others] = group
    const wanted = others.length === 0 ? "" : signature(first)
    const conflict = others.find((other) => signature(other) !== wanted)
    if (conflict !== undefined) {
      const reason = conflict.name === first.name ? "have different arguments" : "are different fields"
      report(`The selections of ${quote(key)} ${reason}, so one of them needs another alias`, [first.offset, conflict.offset])
    } else validateMerging(group.flatMap(({ selectionSet }) => selectionSet === undefined ? [] : fieldsOf(selectionSet)), report)
  }
}

/** The same text for fields that have the same name and arguments, in any order. */
const signature = (field: FieldNode): string => JSON.stringify([field.name, membersOf(field.arguments)])
const membersOf = (members: FieldNode["arguments"]) =>
  members.map(({ name, value }) => [name, contentOf(value)] as const).toSorted(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
/** A value without its place in the document. */
const contentOf = (value: ValueNode): unknown => {
  switch (value.kind) {
    case "List":
      return [value.kind, ...value.items.map(contentOf)]
    case "Object":
      return [value.kind, ...membersOf(value.fields)]
    case "Null":
      return [value.kind]
    case "Boolean":
      return [value.kind, value.value]
    case "Variable":
    case "Enum":
      return [value.kind, value.name]
    default:
      return [value.kind, value.text]
  }
}
