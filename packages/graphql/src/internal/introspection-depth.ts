import type { Fragments } from "./fragments.ts"
import type { DocumentNode, FieldNode, SelectionNode, SelectionSetNode } from "./language/ast.ts"

/** How many lists of the schema may be inside each other, which is what the arguments of the fields of the types need. */
export const maximumLists = 2

const lists: ReadonlySet<string> = new Set(["fields", "args", "interfaces", "possibleTypes", "enumValues", "inputFields", "locations"])

/**
 * The uses of `__schema` and `__type` that nest too many lists. Types refer to
 * each other in circles, so each list more could multiply the result by the
 * number of fields of a type. Expects operations without circles of fragments
 * and with a limited depth. A fragment that no operation uses has no such
 * limit, and is an error already.
 */
export const findDeepIntrospection = ({ operations }: DocumentNode, fragments: Fragments): ReadonlyArray<FieldNode> => {
  const known = new Map<string, number>()
  /** How many lists are inside each other at most. Reads each fragment once. */
  const listsIn = ({ selections }: SelectionSetNode): number =>
    selections.reduce((most, selection) => Math.max(most, listsOf(selection)), 0)
  const listsOf = (selection: SelectionNode): number => {
    if (selection.kind !== "FragmentSpread") {
      const inside = selection.selectionSet === undefined ? 0 : listsIn(selection.selectionSet)
      return selection.kind === "Field" && lists.has(selection.name) ? inside + 1 : inside
    }
    const fragment = fragments.get(selection.name)
    const found = known.get(selection.name) ?? (fragment === undefined ? 0 : listsIn(fragment.selectionSet))
    known.set(selection.name, found)
    return found
  }
  const found: Array<FieldNode> = []
  const visited = new Set<string>()
  const visit = ({ selections }: SelectionSetNode) => {
    for (const selection of selections) {
      if (selection.kind === "FragmentSpread") {
        const fragment = visited.has(selection.name) ? undefined : fragments.get(selection.name)
        visited.add(selection.name)
        if (fragment !== undefined) visit(fragment.selectionSet)
      } else if (selection.selectionSet === undefined) continue
      else if (selection.kind === "Field" && (selection.name === "__schema" || selection.name === "__type")) {
        if (listsIn(selection.selectionSet) > maximumLists) found.push(selection)
      } else visit(selection.selectionSet)
    }
  }
  for (const { selectionSet } of operations) visit(selectionSet)
  return found
}
