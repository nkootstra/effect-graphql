import { Effect } from "effect"
import { typeName } from "./coercion.ts"
import type { InputDefinition, LeafDefinition } from "./definition.ts"
import { type Budget, fieldsOf, type Fragments, type On, quote, readFragments } from "./fragments.ts"
import { checkIncremental, isStream } from "./incremental.ts"
import { findDeepIntrospection, maximumLists } from "./introspection-depth.ts"
import type { DirectiveNode, DocumentNode, FieldNode, FragmentNode, NameNode, OperationNode, OperationType, SelectionSetNode, TypeNode, ValueNode, VariableDefinitionNode } from "./language/ast.ts"
import type { DocumentLimits } from "./language/source.ts"
import { absentIn } from "./record.ts"
import { type ArgumentPlan, type CompositePlan, fieldOf, type InputObjectPlan, isComposite, namedType, type Registry, rootNames, type SchemaPlan, type SignaturePlan } from "./registry.ts"
import { builtInScalars } from "./scalars.ts"
import { writtenIn } from "./literal.ts"

/** A rule that a document breaks, at each place in the document that takes part in it. */
export interface Violation {
  readonly message: string
  readonly offsets: ReadonlyArray<number>
}

export interface Violations {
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
  const type = types.get(node.name)
  if (type === undefined) return builtInScalars.get(node.name)
  return isComposite(type) ? undefined : type.definition
}

/**
 * Checks every operation and fragment of a document, also those that will not run.
 *
 * A document that defines types, or that has an operation of a type that the
 * schema does not have, is refused for that alone. The other rules could not
 * judge the rest of it.
 *
 * It refuses introspection unless the caller allows that.
 */
export const validate = <R>(document: DocumentNode, plan: SchemaPlan<R>, limits: Pick<DocumentLimits, "depth" | "errors" | "selections">, introspection = false): Violations => {
  const { directives, operations: operationTypes, types } = plan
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
    return { violations, literals, fragments: new Map<string, FragmentNode>() }
  }
  checkOperationTypes(document, operationTypes, report)
  if (violations.length > 0) return { violations, literals, fragments: new Map<string, FragmentNode>() }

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
  const rootOf = ({ type }: OperationNode) => types.get(rootNames[type])
  if (isBounded) {
    // Many operations can have the same conflict through a fragment, with a long name. It is one error, and is written once.
    const refuse: Refuse = (offsets, message) => {
      const pair = offsets.join(" ")
      if (!conflicts.has(pair) && conflicts.size <= limits.errors) conflicts.set(pair, { message: message(), offsets })
    }
    const merging: Merging = { selections: { left: limits.selections }, comparisons: { left: limits.selections * comparisonsPerSelection }, idOf: makeFieldIds(), isKnown: makeKnownGroups(), refuse, streamOn: directives.has("stream") ? makeFinder(isStream) : undefined }
    const isWithin = document.operations.every((operation) => {
      const root = rootOf(operation)
      return !isComposite(root) || validateMerging([{ parent: root, node: operation.selectionSet }], { types, fragments }, merging)
    })
    if (!isWithin) {
      report(merging.selections.left >= 0
        ? `The fields with the same key on different types need more than ${limits.selections * comparisonsPerSelection} comparisons`
        : `The document has more than ${limits.selections} selections, with its fragments in place`, [])
      return { violations, literals, fragments }
    }
    // The budget above has counted the selections that this reads, and not their directives.
    const conditions = makeFinder(({ name }) => name === "skip" || name === "include")
    for (const operation of document.operations) {
      const root = rootOf(operation)
      if (operation.type === "subscription" && isComposite(root)) checkSubscriptionRoot(operation, root, { types, fragments }, conditions, report)
    }
  }

  // Each definition is checked once, and says which variables it uses for the operations that it is a part of.
  // Equal uses are in one group, because each of these operations has to check them.
  const findings: Findings = { report, check: (literal) => literals.push(literal), isFull: () => isFull }
  const names = new Map<OperationNode | FragmentNode, Groups<VariableNode>>()
  const usages = new Map<OperationNode | FragmentNode, Groups<Usage>>()
  const checkDefinition = (definition: OperationNode | FragmentNode, parent: CompositePlan<R> | undefined) => {
    const used: Array<Usage> = []
    const scope: Scope<R> = { types, directives, fragments, introspection, use: (usage) => used.push(usage) }
    validateDirectives(definition.directives, "type" in definition ? operationLocations[definition.type] : "FRAGMENT_DEFINITION", scope, findings)
    if (parent !== undefined) validateSelections(definition.selectionSet, parent, scope, findings)
    usages.set(definition, groupBy(used, ({ hasDefault, node, type }) => `${node.name} ${typeName(type)} ${hasDefault}`))
  }
  for (const definition of [...document.operations, ...document.fragments]) names.set(definition, groupBy(variablesIn(definition, report), ({ name }) => name))
  for (const fragment of document.fragments) {
    const parent = conditionOf(fragment.typeCondition, types)
    if (parent === undefined) reportCondition(fragment.typeCondition, types, report)
    checkDefinition(fragment, parent)
  }
  const uses: Budget = { left: limits.selections }
  for (const operation of document.operations) {
    // Each operation can use the same large fragment, so reading all of them for errors that nobody sees could take too long.
    if (findings.isFull()) break
    // Without the budget above, following the fragments of each operation could take too long.
    // Fields in conflict end the count of that budget, and it does not count variables, so these have one too.
    const parts = isBounded ? partsOf(operation, uses) : undefined
    // A variable inside a custom scalar has a name and no type to check, so the longer list is what counts.
    for (const part of parts ?? []) if (part !== operation) uses.left -= Math.max(names.get(part)?.size ?? 0, usages.get(part)?.size ?? 0)
    if (isBounded && !(parts !== undefined && uses.left >= 0)) {
      report(`The operations use more than ${limits.selections} fragments and variables, with fragments in place`, [])
      break
    }
    const variables = readVariables(operation, parts?.flatMap((part) => names.get(part) ?? []), { types, directives }, findings)
    const root = rootOf(operation)
    checkDefinition(operation, isComposite(root) ? root : undefined)
    for (const part of parts ?? []) for (const same of usages.get(part)?.values() ?? []) validateUsages(same, variables, findings)
  }
  if (isBounded && introspection) {
    for (const { name, offset } of findDeepIntrospection(document, fragments)) {
      report(`${quote(name)} selects more than ${maximumLists} lists inside each other, so its result could be very large`, [offset])
    }
  }
  checkIncremental(document, plan, isBounded ? fragments : undefined, report)
  for (const { message, offsets } of conflicts.values()) report(message, offsets)
  return { violations, literals, fragments }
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

/** Nothing else says what the fields of such an operation are, so no other rule can judge the document. */
const checkOperationTypes = ({ operations }: DocumentNode, known: ReadonlySet<OperationType>, report: Report) => {
  for (const { offset, type } of operations) {
    if (!known.has(type)) report(`The schema has no ${type} type`, [offset])
  }
}

/**
 * Finds the first directive of a selection that is wanted. It reads each list
 * of directives once for a document, because many places can share a fragment.
 */
const makeFinder = (isWanted: (directive: DirectiveNode) => boolean) => {
  const found = new Map<ReadonlyArray<DirectiveNode>, DirectiveNode | undefined>()
  return (directives: ReadonlyArray<DirectiveNode>): DirectiveNode | undefined => {
    if (!found.has(directives)) found.set(directives, directives.find(isWanted))
    return found.get(directives)
  }
}

/**
 * A subscription has one source of events, so it selects one field. Variables
 * cannot decide about that, because they are not known here.
 *
 * Each problem names one place, or the two that do not go together. Many
 * operations can share a fragment, and each would repeat all places in it.
 */
const checkSubscriptionRoot = <R>({ offset, selectionSet }: OperationNode, root: CompositePlan<R>, { fragments, types }: Pick<Scope<R>, "types" | "fragments">, conditionIn: ReturnType<typeof makeFinder>, report: Report) => {
  let conditional: number | undefined
  const fields = fieldsOf([{ parent: root, node: selectionSet }], fragments, (parent, condition) =>
    condition === undefined || conditionOf(condition, types)?.possible.has(root.name) === true ? parent : undefined, ({ directives }) => {
    conditional ??= conditionIn(directives)?.offset
    return true
  }).map(({ node }) => node)
  if (conditional !== undefined) report(`The field of a subscription cannot have "@skip" or "@include", also not on a fragment around it`, [conditional])
  const introspected = fields.find(({ name }) => name === "__typename")
  if (introspected !== undefined) report(`A subscription cannot select "__typename" at its root`, [introspected.offset])
  const selected = groupBy(fields, responseKeyOf)
  if (selected.size === 0) report("A subscription has to select a field", [offset])
  else if (selected.size > 1) report("A subscription can only select one field", [...selected.values()].slice(0, 2).map(([field]) => field.offset))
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
const variablesIn = (definition: OperationNode | FragmentNode, report: Report): ReadonlyArray<VariableNode> => {
  const found: Array<VariableNode> = []
  const visitArguments = (nodes: ReadonlyArray<Pick<DirectiveNode, "arguments">>) => {
    for (const node of nodes) for (const { value } of node.arguments) visitValue(value, (variable) => found.push(variable), report)
  }
  const visit = ({ selections }: SelectionSetNode) => {
    for (const selection of selections) {
      if (selection.kind === "Field") visitArguments([selection])
      visitArguments(selection.directives)
      if (selection.kind === "FragmentSpread") continue
      if (selection.selectionSet !== undefined) visit(selection.selectionSet)
    }
  }
  visitArguments(definition.directives)
  visit(definition.selectionSet)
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
const readVariables = <R>(operation: OperationNode, used: ReadonlyArray<Groups<VariableNode>> | undefined, { directives, types }: Pick<Scope<R>, "types" | "directives">, findings: Findings): Variables => {
  const { report } = findings
  const variables = new Map<string, Variable>()
  for (const [name, nodes] of groupBy(operation.variables, (variable) => variable.name)) {
    if (nodes.length > 1) report(`There is more than one variable with the name ${quote(`$${name}`)}`, nodes.map(({ offset }) => offset))
    for (const node of nodes) {
      const type = variableType(node.type, types)
      if (type === undefined) reportVariableType(node, types, report)
      else if (node.defaultValue !== undefined) validateValue(node.defaultValue, type, { types }, findings)
      if (node.defaultValue !== undefined) visitValue(node.defaultValue, () => {}, report)
      for (const { arguments: args } of node.directives) for (const { value } of args) visitValue(value, () => {}, report)
      validateDirectives(node.directives, "VARIABLE_DEFINITION", { types, directives }, findings)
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

/** The type that a fragment is on, or undefined when the schema has no such type with fields. It says nothing, because merging asks for each use of a fragment. */
const conditionOf = <R>({ text }: NameNode, types: Registry<R>): CompositePlan<R> | undefined => {
  const type = types.get(text)
  return isComposite(type) ? type : undefined
}

const reportCondition = <R>({ offset, text }: NameNode, types: Registry<R>, report: Report) => {
  const type = types.get(text) ?? builtInScalars.get(text)
  report(type === undefined ? `The schema has no type ${quote(text)}` : `A fragment cannot be on ${quote(text)}, because that is not an object type, an interface or a union`, [offset])
}

/** Where a selection or a value is. */
interface Scope<R> {
  readonly types: Registry<R>
  readonly directives: SchemaPlan<R>["directives"]
  readonly fragments: Fragments
  /** Whether a document may ask for the schema. */
  readonly introspection: boolean
  readonly use: (usage: Usage) => void
}

const operationLocations = { query: "QUERY", mutation: "MUTATION", subscription: "SUBSCRIPTION" } as const

/** Checks the directives at one place. */
const validateDirectives = <R>(nodes: ReadonlyArray<DirectiveNode>, location: string, scope: ValueScope<R> & Pick<Scope<R>, "directives">, findings: Findings) => {
  const { report } = findings
  for (const [name, same] of groupBy(nodes, (node) => node.name)) {
    const place = quote(`@${name}`)
    const directive = scope.directives.get(name)
    if (directive === undefined) {
      for (const { offset } of same) report(`The schema has no directive ${place}`, [offset])
      continue
    }
    if (same.length > 1 && !directive.isRepeatable) report(`There is more than one ${place} here, and that directive is not repeatable`, same.map(({ offset }) => offset))
    for (const node of same) {
      if (!directive.locations.includes(location)) report(`The directive ${place} cannot be used here, because it is not for ${location}`, [node.offset])
      validateArguments(node, directive, place, scope, findings)
    }
  }
}

/** Whether a value can have both types. An interface can always be used within one that it implements, also when no object has it. */
const canApply = <R>(type: CompositePlan<R>, parent: CompositePlan<R>): boolean => {
  if (type.kind === "Interface" && parent.kind === "Interface" && type.interfaces.includes(parent.name)) return true
  const [few, many] = type.possible.size < parent.possible.size ? [type, parent] : [parent, type]
  return [...few.possible].some((name) => many.possible.has(name))
}

const validateSelections = <R>(selectionSet: SelectionSetNode, parent: CompositePlan<R>, scope: Scope<R>, findings: Findings) => {
  const { report } = findings
  const { fragments, types } = scope
  for (const node of selectionSet.selections) {
    validateDirectives(node.directives, node.kind === "Field" ? "FIELD" : node.kind === "FragmentSpread" ? "FRAGMENT_SPREAD" : "INLINE_FRAGMENT", scope, findings)
    if (node.kind !== "Field") {
      const condition = node.kind === "InlineFragment" ? node.typeCondition : fragments.get(node.name)?.typeCondition
      const type = condition === undefined ? parent : conditionOf(condition, types)
      // The fragment itself reports a type that it cannot be on.
      if (condition !== undefined && type === undefined && node.kind === "InlineFragment") reportCondition(condition, types, report)
      if (condition !== undefined && type !== undefined && !canApply(type, parent)) report(`A fragment on ${quote(type.name)} never applies to ${quote(parent.name)}`, [node.offset])
      if (node.kind === "InlineFragment" && type !== undefined) validateSelections(node.selectionSet, type, scope, findings)
      continue
    }
    const field = fieldOf(parent, node.name)
    if (field === undefined) {
      report(`The type ${quote(parent.name)} has no field ${quote(node.name)}`, [node.offset])
      continue
    }
    if (!scope.introspection && parent.kind === "Object" && parent.metaFields.has(node.name)) {
      report(`${quote(node.name)} is not available, because introspection is turned off`, [node.offset])
      continue
    }
    const place = quote(`${parent.name}.${node.name}`)
    validateArguments(node, field, place, scope, findings)

    const named = namedType(field.output)
    const type = named && types.get(named.name)
    if (!isComposite(type)) {
      if (node.selectionSet !== undefined) report(`${place} has no fields to select, because its type is ${quote(typeName(field.output))}`, [node.selectionSet.offset])
    } else if (node.selectionSet === undefined) {
      report(`${place} needs a selection of the fields of ${quote(type.name)}`, [node.offset])
    } else validateSelections(node.selectionSet, type, scope, findings)
  }
}

const validateArguments = <R>(node: FieldNode | DirectiveNode, field: Pick<SignaturePlan<R>, "args">, place: string, scope: ValueScope<R>, findings: Findings) => {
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
  if (named === undefined || isComposite(named)) return
  if (named.kind === "InputObject") {
    const inputObject = scope.types.get(named.name)
    if (value.kind === "Object" && inputObject?.kind === "InputObject") return validateInputObject(value, inputObject, inside, findings)
    return report(`This is not a valid value of type ${quote(typeName(type))}`, [value.offset])
  }
  const violation = { message: `This is not a valid value of type ${quote(typeName(type))}`, offsets: [value.offset] }
  if (named.acceptsLiteral === undefined) {
    // A value with a variable in it is only complete when the operation runs.
    if (!hasVariable(value)) check({ ...violation, type: named, value })
    else if (named.mayAccept?.(value) === false) report(violation.message, violation.offsets)
  } else if (!named.acceptsLiteral(value)) report(violation.message, violation.offsets)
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
 * What fields with the same response key must have in common.
 *
 * - `shape`: the kind of value, so that a client can read the response without
 *   knowing the type of the object. That holds for all of them.
 * - `field`: the field and its arguments. That holds for those that can be on
 *   the same object, which two different object types cannot.
 */
type Rule = "shape" | "field"

/** How often the fields of a document may be read again, to compare those that can be on the same object, for each selection that it may have. */
const comparisonsPerSelection = 10

/** What all operations of a document share. */
interface Merging {
  /** For reading each field once, with fragments in place. */
  readonly selections: Budget
  /** For reading fields again for an object type. */
  readonly comparisons: Budget
  readonly idOf: (field: FieldNode) => number
  /** Whether these fields have been compared before, as they are again for each object type that adds nothing to them. */
  readonly isKnown: (group: ReadonlyArray<Pick<On<unknown, FieldNode>, "node">>) => boolean
  readonly refuse: Refuse
  /** Gives the `@stream` of a field. Absent when the schema does not have it. */
  readonly streamOn: ReturnType<typeof makeFinder> | undefined
}

/**
 * Checks that fields with the same response key can be merged. Both rules are
 * transitive for the fields they hold for, so each field is compared with the
 * first one only, and fields that merge are read once for each rule and not for
 * each pair. The result is false when nothing is left of a budget.
 */
const validateMerging = <R>(
  selectionSets: ReadonlyArray<On<CompositePlan<R>, SelectionSetNode>>,
  scope: Pick<Scope<R>, "types" | "fragments">,
  merging: Merging,
  rules: ReadonlyArray<Rule> = ["shape", "field"]
): boolean => {
  const { fragments, types } = scope
  const { comparisons, idOf, isKnown, refuse, streamOn } = merging
  // The rule for shapes holds for all fields, so it reads each of them, and once.
  const budget = rules.includes("shape") ? merging.selections : comparisons
  const fields = fieldsOf(
    selectionSets,
    fragments,
    (parent, condition) => condition === undefined ? parent : conditionOf(condition, types),
    () => budget.left-- > 0
  )
  if (!(budget.left >= 0)) return false
  const mergeBelow = (group: ReadonlyArray<PlacedField<R>>, below: ReadonlyArray<Rule>) =>
    validateMerging(group.flatMap((field) => childrenOf(field, types)), scope, merging, below)

  return [...groupBy(fields, ({ node }) => responseKeyOf(node))].every(([key, group]) => {
    if (!rules.includes("shape") && isKnown(group)) return true
    if (group.length === 1) return mergeBelow(group, rules)
    const sameObject = rules.includes("field") ? groupsOnObjects(group, comparisons) : []
    if (sameObject === undefined) return false
    const conflicting = ([first, other]: readonly [PlacedField<R>, PlacedField<R>], reason: string) => {
      refuse([first.node.offset, other.node.offset], () => `The selections of ${quote(key)} ${reason}, so one of them needs another alias`)
      return true
    }
    for (const same of sameObject) {
      const conflict = findConflict(same, ({ node }) => idOf(node))
      if (conflict !== undefined) return conflicting(conflict, conflict[0].node.name === conflict[1].node.name ? "have different arguments" : "are different fields")
    }
    // Also for fields that are never on the same object, as the proposal for incremental delivery says.
    const streamed = streamOn !== undefined && rules.includes("shape") ? group.find(({ node }) => streamOn(node.directives) !== undefined) : undefined
    const other = streamed && group.find((field) => field !== streamed)
    if (streamed !== undefined && other !== undefined) return conflicting([streamed, other], `cannot be merged when one has "@stream"`)
    const conflict = rules.includes("shape") ? findConflict(group, (field) => shapeOf(field, types)) : undefined
    if (conflict !== undefined) return conflicting(conflict, "have different types")
    if (sameObject.length <= 1) return mergeBelow(group, rules)
    return (!rules.includes("shape") || mergeBelow(group, ["shape"])) && sameObject.every((same) => mergeBelow(same, ["field"]))
  })
}

/** A field is always on the same type, so the fields alone say which comparison it is. */
const makeKnownGroups = (): Merging["isKnown"] => {
  const numbers = new Map<FieldNode, number>()
  const known = new Set<string>()
  return (group) => {
    const key = group.map(({ node }) => {
      const number = numbers.get(node) ?? numbers.size
      numbers.set(node, number)
      return number
    }).join()
    if (known.has(key)) return true
    known.add(key)
    return false
  }
}

type PlacedField<R> = On<CompositePlan<R>, FieldNode>

/** The first field with the first that differs from it. What `keyOf` does not know differs from nothing. */
const findConflict = <A>(group: ReadonlyArray<A>, keyOf: (item: A) => string | number | undefined): readonly [A, A] | undefined => {
  let first: { readonly item: A; readonly key: string | number } | undefined
  for (const item of group) {
    const key = keyOf(item)
    if (key === undefined) continue
    if (first === undefined) first = { item, key }
    else if (first.key !== key) return [first.item, item]
  }
  return undefined
}

/**
 * For each object type, the fields that can be on it: its own, and those of
 * interfaces and unions, which it reads again. Undefined when the budget does
 * not allow that.
 */
const groupsOnObjects = <R>(group: ReadonlyArray<PlacedField<R>>, budget: Budget): ReadonlyArray<ReadonlyArray<PlacedField<R>>> | undefined => {
  const own = groupBy(group.filter(({ parent }) => parent.kind === "Object"), ({ parent }) => parent.name)
  if (own.size <= 1) return [group]
  const others = group.filter(({ parent }) => parent.kind !== "Object")
  // Checked before the lists are made, because there can be as many types as fields.
  budget.left -= group.length + others.length * (own.size - 1)
  if (!(budget.left >= 0)) return undefined
  return [...own.values()].map((fields) => [...others, ...fields])
}

const childrenOf = <R>({ node: { name, selectionSet }, parent }: PlacedField<R>, types: Registry<R>): ReadonlyArray<On<CompositePlan<R>, SelectionSetNode>> => {
  const named = namedType(fieldOf(parent, name)?.output)
  const type = named && types.get(named.name)
  return isComposite(type) && selectionSet !== undefined ? [{ parent: type, node: selectionSet }] : []
}

/** The type of a field for a client that reads the response. All types with fields are the same there, because their fields are compared too. */
const shapeOf = <R>({ node, parent }: PlacedField<R>, types: Registry<R>): string | undefined => {
  const output = fieldOf(parent, node.name)?.output
  const named = namedType(output)
  if (output === undefined || named === undefined) return undefined
  return isComposite(types.get(named.name)) ? typeName(output).replace(named.name, "{}") : typeName(output)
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
