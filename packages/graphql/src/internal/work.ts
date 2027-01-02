import { Array as Arr } from "effect"
import type { OutputDefinition, PublicError } from "./definition.ts"
import type { Fragments } from "./fragments.ts"
import type { NameNode, SelectionNode, SelectionSetNode } from "./language/ast.ts"
import { type CompositePlan, fieldOf, isComposite, namedType, type Registry } from "./registry.ts"
import { sizeOf } from "./scalars.ts"

/** How much a text adds to the work of what it belongs to. It is long before it takes more time than the rest, but it does fill the response. */
const workOfText = (text: string): number => Math.floor(text.length / 100)

/** The work of one field of an object. A client chooses the key, and every object has it again. */
export const workOfField = (responseKey: string): number => 1 + workOfText(responseKey)

/** How much the value of a scalar or an enum adds to the work of its field or item. */
export const workOfLeaf = (json: unknown): number =>
  typeof json === "string" ? workOfText(json) : typeof json === "object" && json !== null ? sizeOf(json) - 1 : 0

/** The work of an error. Every one repeats its path and all places of its field in the document. */
export const workOfError = ({ code = "", message }: PublicError, path: ReadonlyArray<string | number>, places: number): number =>
  path.reduce<number>((sum, part) => sum + (typeof part === "string" ? workOfField(part) : 1), 1 + workOfText(message) + workOfText(code) + places)

/** The work of a part that comes later: saying where it will come with its label, and that it is complete. */
export const workOfPart = (label: string | undefined, path: ReadonlyArray<string | number>): number =>
  workOfError({ message: label ?? "" }, path, 1)

/** Larger numbers are not exact. No limit is larger, and a sum of these stays finite. */
const most = Number.MAX_SAFE_INTEGER
const atMost = (work: number): number => Math.min(work, most)

/**
 * Estimates the work of a selection set as `limits.work` counts it, if every
 * list has `listSize` items. Selections that merge and fragments for different
 * types count separately. A fragment and a selection that is left out count as
 * one too, because reading them for the type of an object is work. So this is
 * never too low for a response without errors, long texts, and objects or lists
 * in a scalar. Each fragment is read once, so this takes no longer than reading
 * the document.
 */
export const estimateWork = <R>(
  selectionSet: SelectionSetNode,
  root: CompositePlan<R>,
  { fragments, listSize, reads, types }: {
    readonly fragments: Fragments
    readonly listSize: number
    readonly reads: (selection: SelectionNode) => boolean
    readonly types: Registry<R>
  }
): number => {
  const known = new Map<string, number>()
  const ofValue = (type: OutputDefinition<R>, below: number): number =>
    type.kind === "NonNull" ? ofValue(type.inner, below) : type.kind === "List" ? atMost(listSize * (1 + ofValue(type.item, below))) : below
  const on = (parent: CompositePlan<R>, condition: NameNode | undefined, node: SelectionSetNode) => {
    const type = condition === undefined ? parent : types.get(condition.text)
    return isComposite(type) ? ofObject(type, node) : 0
  }
  const ofSelection = (parent: CompositePlan<R>, selection: SelectionNode): number => {
    if (!reads(selection)) return 1
    if (selection.kind === "InlineFragment") return 1 + on(parent, selection.typeCondition, selection.selectionSet)
    if (selection.kind === "FragmentSpread") {
      const fragment = fragments.get(selection.name)
      const work = known.get(selection.name) ?? (fragment === undefined ? 0 : on(parent, fragment.typeCondition, fragment.selectionSet))
      known.set(selection.name, work)
      return 1 + work
    }
    const output = fieldOf(parent, selection.name)?.output
    const type = types.get(namedType(output)?.name ?? "")
    const below = selection.selectionSet !== undefined && isComposite(type) ? ofObject(type, selection.selectionSet) : 0
    return workOfField(selection.alias ?? selection.name) + (output === undefined ? 0 : ofValue(output, below))
  }
  const ofObject = (parent: CompositePlan<R>, { selections }: SelectionSetNode): number =>
    Arr.reduce(selections, 0, (sum, selection) => atMost(sum + ofSelection(parent, selection)))
  return ofObject(root, selectionSet)
}
