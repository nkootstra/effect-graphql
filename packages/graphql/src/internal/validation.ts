import { Effect } from "effect"
import { typeName } from "./coercion.ts"
import type { InputDefinition, LeafDefinition } from "./definition.ts"
import { fieldsOf, type Budget, type Fragments, quote, readFragments, selectionSetsOf } from "./fragments.ts"
import type { DocumentNode, FieldNode, FragmentNode, NameNode, OperationNode, SelectionNode, SelectionSetNode, TypeNode, ValueNode, VariableDefinitionNode } from "./language/ast.ts"
import type { DocumentLimits } from "./language/source.ts"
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
  readonly fragments: Fragments
}

/** A value of a custom scalar, with what to report when its type refuses it. */
export interface LiteralCheck extends Violation {
  readonly type: LeafDefinition
  readonly value: ValueNode
}

/** The offsets are a list and not arguments, because a document can repeat something more often than a call can have arguments. */
type Report = (message: string, offsets: ReadonlyArray<number>) => void


type Groups<A> = ReadonlyMap<string, readonly [A, ...Array<A>]>

export const groupBy = <A>(items: ReadonlyArray<A>, keyOf: (item: A) => string): Groups<A> => {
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
 * Checks every operation and fragment of a document, also those that will not run.
 *
 * A document that uses a feature that the library does not have is refused for
 * that alone. The other rules could not judge the rest of it.
 */
export const validate = <R>(document: DocumentNode, types: Registry<R>, limits: Pick<DocumentLimits, "depth" | "errors" | "selections">): Violations => {
  const violations: Array<Violation> = []
  const literals: Array<LiteralCheck> = []
  let isFull = false
  const report: Report = (message, offsets) => {
    if (isFull) return
    isFull = !(violations.length < limits.errors)
    violations.push(isFull ? tooMany(limits.errors) : { message, offsets })
  }

  // Such a document is invalid, whatever else it uses.
  if (document.typeSystemDefinition !== undefined) {
    report("A request cannot define types", [document.typeSystemDefinition.offset])
    return { unsupported: false, violations, literals, fragments: new Map<string, FragmentNode>() }
  }
  reportUnsupported(document, report)
  if (violations.length > 0) return { unsupported: true, violations, literals, fragments: new Map<string, FragmentNode>() }

  for (const [name, operations] of groupBy(document.operations, (operation) => operation.name?.text ?? "")) {
    if (name === "") {
      if (document.operations.length === 1) continue
      for (const { offset } of operations) report("An operation without a name must be the only operation", [offset])
    } else if (operations.length > 1) {
      report(`There is more than one operation with the name ${quote(name)}`, operations.map((operation) => operation.name?.offset ?? operation.offset))
    }
  }
  for (const [name, same] of groupBy(document.fragments, (fragment) => fragment.name)) {
    if (same.length > 1) report(`There is more than one fragment with the name ${quote(name)}`, same.map(({ offset }) => offset))
  }
  const { fragments, isBounded, partsOf } = readFragments(document, limits.depth, report)

  // Reads every operation with its fragments in place, before anything else does that. What it finds is reported last.
  const conflicts = new Map<string, Violation>()
  if (isBounded) {
    // Many operations can have the same conflict through a fragment, with a long name. It is one error, and is written once.
    const refuse: Refuse = (offsets, message) => {
      const pair = offsets.join(" ")
      if (!conflicts.has(pair) && conflicts.size <= limits.errors) conflicts.set(pair, { message: message(), offsets })
    }
    const budget: Budget = { left: limits.selections }
    const idOf = makeFieldIds()
    const isWithin = document.operations.every(({ selectionSet }) =>
      validateMerging([selectionSet], fragments, idOf, budget, refuse))
    if (!isWithin) {
      report(`The document has more than ${limits.selections} selections, with its fragments in place`, [])
      return { unsupported: false, violations, literals, fragments }
    }
  }

  // Each definition is checked once, and says which variables it uses for the operations that it is a part of.
  // Equal uses are in one group, because each of these operations has to check them.
  const findings: Findings = { report, check: (literal) => literals.push(literal), isFull: () => isFull }
  const names = new Map<OperationNode | FragmentNode, Groups<VariableNode>>()
  const usages = new Map<OperationNode | FragmentNode, Groups<Usage>>()
  const checkSelections = (definition: OperationNode | FragmentNode, parent: ObjectPlan<R>) => {
    const used: Array<Usage> = []
    validateSelections(definition.selectionSet, parent, { types, fragments, use: (usage) => used.push(usage) }, findings)
    usages.set(definition, groupBy(used, ({ hasDefault, node, type }) => `${node.name} ${typeName(type)} ${hasDefault}`))
  }
  for (const definition of [...document.operations, ...document.fragments]) names.set(definition, groupBy(variablesIn(definition.selectionSet, report), ({ name }) => name))
  for (const fragment of document.fragments) {
    const parent = conditionOf(fragment.typeCondition, types, report)
    if (parent !== undefined) checkSelections(fragment, parent)
  }
  const query = types.get("Query")
  const uses: Budget = { left: limits.selections }
  for (const operation of document.operations) {
    // Each operation can use the same large fragment, so reading all of them for errors that nobody sees could take too long.
    if (findings.isFull()) break
    if (query?.kind !== "Object") {
      report("The schema has no query type", [operation.offset])
      continue
    }
    // Without the budget above, following the fragments of each operation could take too long.
    // Fields in conflict end the count of that budget, and it does not count variables, so these have one too.
    const parts = isBounded ? partsOf(operation, uses) : undefined
    // A variable inside a custom scalar has a name and no type to check, so the longer list is what counts.
    for (const part of parts ?? []) if (part !== operation) uses.left -= Math.max(names.get(part)?.size ?? 0, usages.get(part)?.size ?? 0)
    if (isBounded && !(parts !== undefined && uses.left >= 0)) {
      report(`The operations use more than ${limits.selections} fragments and variables, with fragments in place`, [])
      break
    }
    const variables = readVariables(operation, parts?.flatMap((part) => names.get(part) ?? []), types, findings)
    checkSelections(operation, query)
    for (const part of parts ?? []) for (const same of usages.get(part)?.values() ?? []) validateUsages(same, variables, findings)
  }
  for (const { message, offsets } of conflicts.values()) report(message, offsets)
  return { unsupported: false, violations, literals, fragments }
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
    if (selection.kind === "Field" && (selection.name === "__typename" || (isRoot && (selection.name === "__schema" || selection.name === "__type")))) {
      refuse("Introspection fields", selection)
    }
    for (const directive of selection.directives) refuse("Directives", directive)
    if (selection.kind === "FragmentSpread") return
    for (const child of selection.selectionSet?.selections ?? []) visit(child, isRoot && selection.kind === "InlineFragment")
  }
  for (const operation of operations) {
    const { directives, selectionSet, type, variables } = operation
    if (type !== "query") refuse(type === "mutation" ? "Mutations" : "Subscriptions", operation)
    for (const directive of [...variables.flatMap((variable) => variable.directives), ...directives]) refuse("Directives", directive)
    for (const selection of selectionSet.selections) visit(selection, true)
  }
  for (const { directives, selectionSet, typeCondition } of fragments) {
    for (const directive of directives) refuse("Directives", directive)
    for (const selection of selectionSet.selections) visit(selection, typeCondition.text === "Query")
  }
}

/** Takes what validation finds. */
interface Findings {
  readonly report: Report
  readonly check: (literal: LiteralCheck) => void
  /** Whether there are too many errors already, so that looking for more has no use. */
  readonly isFull: () => boolean
}

/** A variable that an operation declares. Its type is undefined when that is a mistake, which is reported once. */
interface Variable {
  readonly node: VariableDefinitionNode
  readonly type: InputDefinition | undefined
}

type Variables = ReadonlyMap<string, Variable>
type VariableNode = ValueNode & { readonly kind: "Variable" }

/** A variable at a place that needs a type. */
interface Usage {
  readonly node: VariableNode
  readonly type: InputDefinition
  /** Whether the place has a default, for when the variable has no value. */
  readonly hasDefault: boolean
}

/** The variables in all arguments, also those of fields that do not exist. Reports the objects that have a field more than once. */
const variablesIn = (selectionSet: SelectionSetNode, report: Report): ReadonlyArray<VariableNode> => {
  const found: Array<VariableNode> = []
  const visit = ({ selections }: SelectionSetNode) => {
    for (const selection of selections) {
      if (selection.kind === "FragmentSpread") continue
      if (selection.kind === "Field") for (const { value } of selection.arguments) visitValue(value, (node) => found.push(node), report)
      if (selection.selectionSet !== undefined) visit(selection.selectionSet)
    }
  }
  visit(selectionSet)
  return found
}

const visitValue = (value: ValueNode, onVariable: (node: VariableNode) => void, report: Report): void => {
  if (value.kind === "Variable") onVariable(value)
  if (value.kind === "List") for (const item of value.items) visitValue(item, onVariable, report)
  if (value.kind !== "Object") return
  for (const [name, fields] of groupBy(value.fields, (field) => field.name)) {
    if (fields.length > 1) report(`An input object has more than one field ${quote(name)}`, fields.map(({ offset }) => offset))
  }
  for (const field of value.fields) visitValue(field.value, onVariable, report)
}

/** `used` has the variables of each part of the operation by name. It is absent when the parts are not known. */
const readVariables = <R>(operation: OperationNode, used: ReadonlyArray<Groups<VariableNode>> | undefined, types: Registry<R>, findings: Findings): Variables => {
  const { report } = findings
  const variables = new Map<string, Variable>()
  for (const [name, nodes] of groupBy(operation.variables, (variable) => variable.name)) {
    if (nodes.length > 1) report(`There is more than one variable with the name ${quote(`$${name}`)}`, nodes.map(({ offset }) => offset))
    for (const node of nodes) {
      const type = variableType(node.type, types)
      if (type === undefined) reportVariableType(node, types, report)
      else if (node.defaultValue !== undefined) validateValue(node.defaultValue, type, { types }, findings)
      if (node.defaultValue !== undefined) visitValue(node.defaultValue, () => {}, report)
      if (node === nodes[0]) variables.set(name, { node, type })
    }
  }
  const place = operation.name === undefined ? "The operation" : `The operation ${quote(operation.name.text)}`
  if (used === undefined) return variables
  const usedNames = new Set<string>()
  for (const [name, nodes] of used.flatMap((names) => [...names])) {
    usedNames.add(name)
    if (variables.has(name)) continue
    for (const { offset } of nodes) {
      if (findings.isFull()) return variables
      report(`${place} does not define the variable ${quote(`$${name}`)}`, [offset])
    }
  }
  for (const [name, { node }] of variables) {
    if (!usedNames.has(name)) report(`${place} does not use the variable ${quote(`$${name}`)}`, [node.offset])
  }
  return variables
}

/** Checks uses of one variable at places with the same type. */
const validateUsages = (usages: readonly [Usage, ...ReadonlyArray<Usage>], variables: Variables, { isFull, report }: Findings) => {
  const [{ hasDefault, node: { name }, type }] = usages
  const variable = variables.get(name)
  if (variable?.type === undefined || isUsageAllowed(variable, type, hasDefault)) return
  for (const { node } of usages) {
    if (isFull()) return
    report(
      `The variable ${quote(`$${name}`)} of type ${quote(typeName(variable.type))} cannot be used where ${quote(typeName(type))} is expected`,
      [variable.node.offset, node.offset]
    )
  }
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

/** The type that a fragment is on, or undefined when the schema has no such type with fields. */
const conditionOf = <R>({ offset, text }: NameNode, types: Registry<R>, report: Report): ObjectPlan<R> | undefined => {
  const type = types.get(text) ?? builtInScalars.get(text)
  if (type?.kind === "Object") return type
  report(type === undefined ? `The schema has no type ${quote(text)}` : `A fragment cannot be on ${quote(text)}, because that is not an object type`, [offset])
  return undefined
}

/** Where a selection or a value is. */
interface Scope<R> {
  readonly types: Registry<R>
  readonly fragments: Fragments
  readonly use: (usage: Usage) => void
}

const validateSelections = <R>(selectionSet: SelectionSetNode, parent: ObjectPlan<R>, scope: Scope<R>, findings: Findings) => {
  const { report } = findings
  const { fragments, types } = scope
  for (const node of selectionSet.selections) {
    if (node.kind !== "Field") {
      const condition = node.kind === "InlineFragment" ? node.typeCondition : fragments.get(node.name)?.typeCondition
      const type = condition === undefined
        ? parent
        // The fragment itself reports a type that it cannot be on.
        : conditionOf(condition, types, node.kind === "InlineFragment" ? report : () => {})
      if (type !== undefined && type !== parent) report(`A fragment on ${quote(type.name)} never applies to ${quote(parent.name)}`, [node.offset])
      if (node.kind === "InlineFragment" && type !== undefined) validateSelections(node.selectionSet, type, scope, findings)
      continue
    }
    const field = parent.fields.get(node.name)
    if (field === undefined) {
      report(`The type ${quote(parent.name)} has no field ${quote(node.name)}`, [node.offset])
      continue
    }
    const place = quote(`${parent.name}.${node.name}`)
    validateArguments(node, field, place, scope, findings)

    const named = namedType(field.output)
    const type = named && types.get(named.name)
    if (type?.kind !== "Object") {
      if (node.selectionSet !== undefined) report(`${place} has no fields to select, because its type is ${quote(typeName(field.output))}`, [node.selectionSet.offset])
    } else if (node.selectionSet === undefined) {
      report(`${place} needs a selection of the fields of ${quote(type.name)}`, [node.offset])
    } else validateSelections(node.selectionSet, type, scope, findings)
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
  readonly use?: Scope<R>["use"]
  /** The argument, or the field of an input object. Absent for the items of a list, which have no default. */
  readonly argument?: ArgumentPlan
}

const validateValue = <R>(value: ValueNode, type: InputDefinition, scope: ValueScope<R>, findings: Findings): void => {
  const { check, report } = findings
  if (value.kind === "Variable") {
    return scope.use?.({ node: value, type, hasDefault: scope.argument?.defaultInput !== undefined })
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

/** Reports two fields that cannot be merged. */
type Refuse = (offsets: readonly [number, number], message: () => string) => void

/**
 * Checks that fields with the same response key ask for the same thing. Such
 * fields are always on the same object type here, so each is compared with the
 * first one only. The result is false when nothing is left of the budget.
 */
const validateMerging = (
  selectionSets: ReadonlyArray<SelectionSetNode>,
  fragments: Fragments,
  idOf: (field: FieldNode) => number,
  budget: Budget,
  refuse: Refuse
): boolean => {
  const fields = fieldsOf(selectionSets, fragments, () => budget.left-- > 0)
  if (!(budget.left >= 0)) return false
  return [...groupBy(fields, responseKeyOf)].every(([key, group]) => {
    const [first, ...others] = group
    const conflict = others.find((other) => idOf(other) !== idOf(first))
    if (conflict === undefined) return validateMerging(selectionSetsOf(group), fragments, idOf, budget, refuse)
    const reason = conflict.name === first.name ? "have different arguments" : "are different fields"
    refuse([first.offset, conflict.offset], () => `The selections of ${quote(key)} ${reason}, so one of them needs another alias`)
    return true
  })
}

/**
 * Gives fields the same number when they have the same name and arguments. It
 * reads a field once, because a fragment brings the same one to many places.
 */
const makeFieldIds = (): (field: FieldNode) => number => {
  const ids = new Map<FieldNode, number>()
  const signatures = new Map<string, number>()
  return (field) => {
    const known = ids.get(field)
    if (known !== undefined) return known
    const text = signature(field)
    const id = signatures.get(text) ?? signatures.size
    signatures.set(text, id)
    ids.set(field, id)
    return id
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
