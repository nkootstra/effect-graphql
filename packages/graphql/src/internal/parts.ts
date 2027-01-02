/**
 * Decides which fields of an object come in a later part of the response, from
 * the proposal for incremental delivery: https://github.com/graphql/graphql-spec/pull/1110
 *
 * The proposal lets a service ignore any single use of `@defer`, but not a part
 * of one. So a response key always belongs to one part as a whole here, and a
 * `@defer` that would need more than that is ignored: one that selects the same
 * field as another, or more below a field that comes earlier.
 */
import { type Budget, type Fragments } from "./fragments.ts"
import type { DirectiveNode, FieldNode, NameNode, SelectionNode, SelectionSetNode } from "./language/ast.ts"
import type { Part } from "./operation.ts"
import { responseKeyOf } from "./validation.ts"

/** A use of `@defer` around fields of one object, or the object itself when it has no directive. */
interface Scope {
  readonly directive?: DirectiveNode
  readonly around?: Scope
  readonly fields: Map<string, Set<FieldNode>>
  isIgnored: boolean
}

interface DivideOptions {
  readonly fragments: Fragments
  /** Whether a fragment with this type condition applies to the object. */
  readonly applies: (condition: NameNode | undefined) => boolean
  readonly reads: (selection: SelectionNode) => boolean
  /** Whether a directive is an active `@defer`. */
  readonly isActive: (directive: DirectiveNode) => boolean
  /** How much this may still read for the request. A document can use one fragment in very many parts. */
  readonly budget: Budget
  /** Is told for each use of `@defer` whether it is ignored, or has no field that does not come earlier. */
  readonly onDecided?: ((directive: DirectiveNode, isIgnored: boolean) => void) | undefined
}

/** The scope that the fields of this one belong to, when those around it that are ignored count as absent. */
const homeOf = (scope: Scope): Scope => scope.isIgnored && scope.around !== undefined ? homeOf(scope.around) : scope
const isAround = (outer: Scope, inner: Scope): boolean => outer === inner || (inner.around !== undefined && isAround(outer, inner.around))

/** The part of each response key that comes later. It is empty when nothing does, and also when the budget is used up. */
export const divide = (
  selectionSets: ReadonlyArray<SelectionSetNode>,
  { applies, budget, fragments, isActive, onDecided, reads }: DivideOptions
): ReadonlyMap<string, Part> => {
  const root: Scope = { fields: new Map<string, Set<FieldNode>>(), isIgnored: false }
  const scopes: Array<Scope> = []
  const collect = ({ selections }: SelectionSetNode, scope: Scope, seen: Set<string>): void => {
    for (const selection of selections) {
      if (!(budget.left-- > 0)) return
      if (!reads(selection)) continue
      if (selection.kind === "Field") {
        const key = responseKeyOf(selection)
        scope.fields.set(key, (scope.fields.get(key) ?? new Set()).add(selection))
        continue
      }
      const fragment = selection.kind === "InlineFragment" ? selection : fragments.get(selection.name)
      if (fragment === undefined || !applies(fragment.typeCondition)) continue
      const directive = selection.directives.find(isActive)
      if (directive !== undefined) {
        const inner: Scope = { directive, around: scope, fields: new Map<string, Set<FieldNode>>(), isIgnored: false }
        scopes.push(inner)
        collect(fragment.selectionSet, inner, new Set())
      } else if (selection.kind === "InlineFragment") collect(fragment.selectionSet, scope, seen)
      else if (!seen.has(selection.name)) {
        seen.add(selection.name)
        collect(fragment.selectionSet, scope, seen)
      }
    }
  }
  const seen = new Set<string>()
  for (const selectionSet of selectionSets) collect(selectionSet, root, seen)
  if (scopes.length === 0) return new Map<string, Part>()

  /** Gives each key to the scope that has it first, and ignores every other scope that needs more of it. */
  const assign = (): ReadonlyMap<string, Scope> | undefined => {
    const users = new Map<string, Map<Scope, Set<FieldNode>>>()
    for (const scope of [root, ...scopes]) {
      const home = homeOf(scope)
      for (const [key, nodes] of scope.fields) {
        budget.left -= nodes.size
        const uses = users.get(key) ?? new Map<Scope, Set<FieldNode>>()
        users.set(key, uses)
        const known = uses.get(home) ?? new Set()
        uses.set(home, known)
        for (const node of nodes) known.add(node)
      }
    }
    const homes = new Map<string, Scope>()
    let isSettled = true
    for (const [key, uses] of users) {
      // Comparing each use with each other one is work too.
      budget.left -= uses.size ** 2
      if (budget.left < 0) return undefined
      const outermost = [...uses.keys()].find((scope) => [...uses.keys()].every((other) => isAround(scope, other)))
      const earlier = outermost && uses.get(outermost)
      for (const [scope, nodes] of uses) {
        if (scope === outermost || scope === root) continue
        if (earlier !== undefined && [...nodes].every((node) => node.selectionSet === undefined || earlier.has(node))) continue
        scope.isIgnored = true
        isSettled = false
      }
      if (outermost !== undefined) homes.set(key, outermost)
    }
    return isSettled ? homes : undefined
  }
  let homes: ReadonlyMap<string, Scope> | undefined
  while (homes === undefined && budget.left >= 0) homes = assign()
  if (homes === undefined || budget.left < 0) homes = new Map<string, Scope>()

  const used = new Set(homes.values())
  const parts = new Map<Scope, Part>()
  const partOf = (scope: Scope | undefined): Part | undefined => {
    if (scope === undefined || scope === root) return undefined
    // One without a field of its own is never announced, so what is inside it waits for the one around it.
    if (!used.has(scope)) return partOf(scope.around)
    const known = parts.get(scope)
    if (known !== undefined) return known
    const around = partOf(scope.around)
    const label = scope.directive?.arguments.find(({ name }) => name === "label")?.value
    const part: Part = { ...(label?.kind === "String" ? { label: label.text } : {}), ...(around === undefined ? {} : { around }) }
    parts.set(scope, part)
    return part
  }
  for (const scope of scopes) if (scope.directive !== undefined) onDecided?.(scope.directive, !used.has(scope))
  return new Map([...homes].flatMap(([key, scope]) => {
    const part = partOf(scope)
    return part === undefined ? [] : [[key, part] as const]
  }))
}
