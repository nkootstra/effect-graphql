/**
 * The rules for documents with `@defer` and `@stream`, from the proposal for
 * incremental delivery: https://github.com/graphql/graphql-spec/pull/1110
 *
 * Its rule for fields with the same key is in validation.ts, with the others
 * for such fields.
 */
import { typeName } from "./coercion.ts"
import { incrementalDirectives } from "./directives.ts"
import { type Fragments, quote } from "./fragments.ts"
import type { DirectiveNode, DocumentNode, FieldNode, OperationType, SelectionNode, SelectionSetNode, ValueNode } from "./language/ast.ts"
import type { Location, StreamUse } from "./operation.ts"
import { type CompositePlan, fieldOf, isComposite, namedType, rootNames, type SchemaPlan } from "./registry.ts"

type Report = (message: string, offsets: ReadonlyArray<number>) => void

export const isIncremental = ({ name }: DirectiveNode): boolean => incrementalDirectives.has(name)
export const isStream = ({ name }: DirectiveNode): boolean => name === "stream"
const argumentOf = (directive: DirectiveNode, name: string): ValueNode | undefined => directive.arguments.find((argument) => argument.name === name)?.value

/** Whether `@defer` or `@stream` is on a selection or on one below it, without the fragments that these use. */
export const hasIncremental = ({ selections }: SelectionSetNode): boolean =>
  selections.some((selection) =>
    selection.directives.some(isIncremental) || (selection.kind !== "FragmentSpread" && selection.selectionSet !== undefined && hasIncremental(selection.selectionSet)))

/** Visits what an operation selects, with its fragments in place, and each fragment once. It leaves out what `reads` is false for. */
const visitSelections = (
  selectionSet: SelectionSetNode,
  fragments: Fragments,
  visited: Set<string>,
  reads: (selection: SelectionNode) => boolean,
  onDirective: (directive: DirectiveNode) => void
): void => {
  for (const selection of selectionSet.selections) {
    if (!reads(selection)) continue
    selection.directives.filter(isIncremental).forEach(onDirective)
    const isSpread = selection.kind === "FragmentSpread"
    if (isSpread && visited.has(selection.name)) continue
    if (isSpread) visited.add(selection.name)
    const below = isSpread ? fragments.get(selection.name)?.selectionSet : selection.selectionSet
    if (below !== undefined) visitSelections(below, fragments, visited, reads, onDirective)
  }
}

/** Finds the first directive that is active with the values of a request. Without an argument `if` it always is. */
export const findActive = (
  selectionSet: SelectionSetNode,
  fragments: Fragments,
  reads: (selection: SelectionNode) => boolean,
  valueOf: (variable: string) => unknown
): DirectiveNode | undefined => {
  let found: DirectiveNode | undefined
  visitSelections(selectionSet, fragments, new Set(), (selection) => found === undefined && reads(selection), (directive) => {
    const condition = argumentOf(directive, "if")
    const value = condition?.kind === "Variable" ? valueOf(condition.name) : condition?.kind === "Boolean" ? condition.value : true
    if (value !== false) found ??= directive
  })
  return found
}

/**
 * What the `@stream` of a field asks for, with the values of a request. Absent
 * when it has none that is active. Validation has checked everything but a
 * null of a variable and a negative number.
 */
export const readStream = ({ directives }: FieldNode, valueOf: (variable: string) => unknown, locate: (offset: number) => Location): { readonly directive: DirectiveNode; readonly use: StreamUse } | undefined => {
  const directive = directives.find(isStream)
  if (directive === undefined) return undefined
  const read = (name: string, otherwise: unknown): unknown => {
    const value = argumentOf(directive, name)
    // A variable without a value leaves the argument out.
    const given = value?.kind === "Variable" ? valueOf(value.name) : value?.kind === "Boolean" ? value.value : value?.kind === "Int" ? Number(value.text) : undefined
    return given === undefined ? otherwise : given
  }
  const [isActive, count, label] = [read("if", true), read("initialCount", 0), argumentOf(directive, "label")]
  if (isActive === false) return undefined
  const isNull = (name: string) => ({ message: `The argument "${name}" of "@stream" may not be null`, location: locate(argumentOf(directive, name)?.offset ?? directive.offset) })
  const problem = isActive === null ? isNull("if")
    : typeof count !== "number" ? isNull("initialCount")
    : count < 0 ? { message: `The argument "initialCount" of "@stream" may not be negative` }
    : undefined
  return { directive, use: { initialCount: typeof count === "number" ? count : 0, ...(label?.kind === "String" ? { label: label.text } : {}), ...(problem === undefined ? {} : { problem }) } }
}

/** Whether `@skip` and `@include` always let the document read a selection, whatever its variables are. */
const isAlwaysRead = ({ directives }: SelectionNode): boolean =>
  directives.every((directive) => {
    const condition = argumentOf(directive, "if")
    return directive.name === "skip" ? condition?.kind === "Boolean" && !condition.value
      : directive.name !== "include" || (condition?.kind === "Boolean" && condition.value)
  })

/** Checks every `@defer` and `@stream` of a document that the schema has. `fragments` is absent when they cannot be put in place. */
export const checkIncremental = <R>(document: DocumentNode, { directives, types }: SchemaPlan<R>, fragments: Fragments | undefined, report: Report): void => {
  // Another rule refuses a directive that the schema does not have.
  const isKnown = (directive: DirectiveNode) => isIncremental(directive) && directives.has(directive.name)
  if (![...incrementalDirectives.keys()].some((name) => directives.has(name))) return
  const compositeOf = (name: string | undefined): CompositePlan<R> | undefined => {
    const type = name === undefined ? undefined : types.get(name)
    return isComposite(type) ? type : undefined
  }

  const labels = new Map<string, Array<number>>()
  const checkLabel = (directive: DirectiveNode) => {
    const label = argumentOf(directive, "label")
    if (label?.kind === "Variable") report(`The label of "@${directive.name}" cannot be a variable, because it has to be known before the operation runs`, [label.offset])
    if (label?.kind !== "String") return
    const same = labels.get(label.text)
    if (same === undefined) labels.set(label.text, [label.offset])
    else same.push(label.offset)
  }

  const visit = ({ selections }: SelectionSetNode, parent: CompositePlan<R> | undefined) => {
    for (const selection of selections) {
      const isField = selection.kind === "Field"
      const output = isField && parent !== undefined ? fieldOf(parent, selection.name)?.output : undefined
      for (const directive of selection.directives) {
        if (!isKnown(directive)) continue
        checkLabel(directive)
        if (isStream(directive) && output !== undefined && (output.kind === "NonNull" ? output.inner : output).kind !== "List") {
          report(`The directive "@stream" cannot be used here, because the type ${quote(typeName(output))} is not a list`, [directive.offset])
        }
      }
      if (selection.kind === "FragmentSpread" || selection.selectionSet === undefined) continue
      visit(selection.selectionSet, isField ? compositeOf(namedType(output)?.name) : selection.typeCondition === undefined ? parent : compositeOf(selection.typeCondition.text))
    }
  }
  for (const { selectionSet, type } of document.operations) visit(selectionSet, compositeOf(rootNames[type]))
  for (const { selectionSet, typeCondition } of document.fragments) visit(selectionSet, compositeOf(typeCondition.text))
  for (const [label, offsets] of labels) if (offsets.length > 1) report(`There is more than one "@defer" or "@stream" with the label ${quote(label)}`, offsets)

  if (fragments === undefined) return
  const checked = new Set<SelectionNode>()
  /**
   * As in the proposal, only the first use of a fragment counts at the root of
   * an operation: what a later one selects is already a part of the result.
   * Many operations can share a fragment, so the directives of a selection are
   * read once. What is on an unknown type is left out, because the limit of
   * selections has not counted it, and another rule refuses it.
   */
  const visitRoot = ({ selections }: SelectionSetNode, type: OperationType, visited: Set<string>): void => {
    for (const selection of selections) {
      const isSpread = selection.kind === "FragmentSpread"
      if (isSpread && visited.has(selection.name)) continue
      if (isSpread) visited.add(selection.name)
      for (const directive of checked.has(selection) ? [] : selection.directives) {
        // Another rule refuses a directive at a place that it is not for.
        if (isKnown(directive) && isStream(directive) === (selection.kind === "Field")) report(`The directive "@${directive.name}" cannot be used at the root of a ${type}`, [directive.offset])
      }
      checked.add(selection)
      if (selection.kind === "Field") continue
      const below = isSpread ? fragments.get(selection.name) : selection
      if (below !== undefined && (below.typeCondition === undefined || compositeOf(below.typeCondition.text) !== undefined)) visitRoot(below.selectionSet, type, visited)
    }
  }
  for (const { selectionSet, type } of document.operations) if (type !== "query") visitRoot(selectionSet, type, new Set())
  // Each fragment is visited once for all operations, so the work does not grow with their number.
  const visited = new Set<string>()
  for (const { selectionSet, type } of document.operations) {
    if (type !== "subscription") continue
    visitSelections(selectionSet, fragments, visited, isAlwaysRead, (directive) => {
      const condition = argumentOf(directive, "if")
      const canBeFalse = condition?.kind === "Variable" || (condition?.kind === "Boolean" && !condition.value)
      if (isKnown(directive) && !canBeFalse) report(`A subscription cannot use "@${directive.name}" without an argument "if" that can be false`, [directive.offset])
    })
  }
}
