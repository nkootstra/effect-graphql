/**
 * Decides which fields of an object come in a later part of the response, from
 * the proposal for incremental delivery: https://github.com/graphql/graphql-spec/pull/1110
 *
 * Several uses of `@defer` can select the same field. It then runs once, and
 * belongs to all of them. A field that is also selected without `@defer` comes
 * with the object itself.
 */
import type { Budget, Fragments } from "./fragments.ts"
import type { DirectiveNode, FieldNode, NameNode, SelectionNode, SelectionSetNode } from "./language/ast.ts"
import type { DeferUse, Part } from "./operation.ts"
import { responseKeyOf } from "./validation.ts"

/** A selection set below a field, with the use of `@defer` that the field is in. */
export interface Source {
  readonly node: SelectionSetNode
  readonly use: DeferUse | undefined
}

/** What an object selects, and the uses of `@defer` that the object itself belongs to. */
export interface Deferred {
  readonly sources: ReadonlyArray<Source>
  readonly given: ReadonlySet<DeferUse>
  /** Whether the object comes with a part whose place can be further up, so that it needs a `subPath`. */
  readonly isMoved?: boolean
}

/** Finds the uses of `@defer` of one request. Objects of different types with the same selections get the same ones, so that they can share a plan. */
export const makeDeferUses = () => {
  const known = new Map<DeferUse | undefined, Map<DirectiveNode, Map<number, DeferUse>>>()
  let last = 0
  return (directive: DirectiveNode, depth: number, around: DeferUse | undefined): DeferUse => {
    const inside = known.get(around) ?? new Map<DirectiveNode, Map<number, DeferUse>>()
    known.set(around, inside)
    const depths = inside.get(directive) ?? new Map<number, DeferUse>()
    inside.set(directive, depths)
    const label = directive.arguments.find(({ name }) => name === "label")?.value
    const use = depths.get(depth) ?? { number: last++, directive, depth, ...(label?.kind === "String" ? { label: label.text } : {}), ...(around === undefined ? {} : { around }) }
    depths.set(depth, use)
    return use
  }
}

interface DivideOptions {
  readonly fragments: Fragments
  /** How many fields are around the object. */
  readonly depth: number
  /** Whether a fragment with this type condition applies to the object. */
  readonly applies: (condition: NameNode | undefined) => boolean
  readonly reads: (selection: SelectionNode) => boolean
  /** Whether a directive is an active `@defer`. */
  readonly isActive: (directive: DirectiveNode) => boolean
  readonly useOf: ReturnType<typeof makeDeferUses>
  /** How much may still be read for the request. Without any left it ignores every other `@defer`, and what is below an object comes with it. */
  readonly budget: Budget
  /** Is told for each use of `@defer` whether it is ignored. One that is not can still be ignored below a field. */
  readonly onDecided?: ((directive: DirectiveNode, isIgnored: boolean) => void) | undefined
}

/** When a field comes. */
export interface DividedField {
  /** Absent when it comes with the object. */
  readonly part?: Part
  readonly below: Deferred
}

/** The uses that are not inside another one of them. That one has to arrive first, and then has the field. */
const outermost = (uses: ReadonlySet<DeferUse>): ReadonlyArray<DeferUse> =>
  [...uses].filter((use) => {
    for (let around = use.around; around !== undefined; around = around.around) if (uses.has(around)) return false
    return true
  })

/** Names a set of uses, in whichever order they are. */
const keyOf = (uses: Iterable<DeferUse>): string => [...uses].map(({ number }) => number).toSorted((one, other) => one - other).join(" ")

/** Divides the fields of an object by their response keys, and says how many selections it read. */
export const divide = (
  { given, isMoved = false, sources }: Deferred,
  { applies, budget, depth, fragments, isActive, onDecided, reads, useOf }: DivideOptions
): { readonly fields: ReadonlyMap<string, DividedField>; readonly read: number } => {
  /** The nodes of each field in each use. Two fields above can bring the same one, and reading it again would double at each level. */
  const found = new Map<string, Map<DeferUse | undefined, Set<FieldNode>>>()
  let read = 0
  /** `visited` has where each fragment was read: without `@defer`, or in which of them. Inside the same one it adds nothing the second time. */
  const collect = ({ selections }: SelectionSetNode, use: DeferUse | undefined, visited: Map<string, Set<DirectiveNode | undefined>>): void => {
    const place = use?.directive
    for (const selection of selections) {
      read++
      budget.left--
      if (!reads(selection)) continue
      if (selection.kind === "Field") {
        const key = responseKeyOf(selection)
        const uses = found.get(key) ?? new Map<DeferUse | undefined, Set<FieldNode>>()
        found.set(key, uses)
        const nodes = uses.get(use) ?? new Set<FieldNode>()
        uses.set(use, nodes)
        nodes.add(selection)
        continue
      }
      const fragment = selection.kind === "InlineFragment" ? selection : fragments.get(selection.name)
      if (fragment === undefined || !applies(fragment.typeCondition)) continue
      const active = selection.directives.find(isActive)
      const isIgnored = budget.left < 0
      if (active !== undefined) onDecided?.(active, isIgnored)
      const own = isIgnored ? undefined : active
      if (selection.kind === "FragmentSpread") {
        const places = visited.get(selection.name) ?? new Set<DirectiveNode | undefined>()
        visited.set(selection.name, places)
        // What comes earlier has all of it.
        if (places.has(undefined) || places.has(own ?? place)) continue
        places.add(own ?? place)
      }
      collect(fragment.selectionSet, own === undefined ? use : useOf(own, depth, use), visited)
    }
  }
  // Each source has a record of its own, as in the proposal. With one for all, a `@defer` that several parts repeat
  // would belong to the first of them only, and its fields would be lost in silence when that one fails.
  const rest = new Set<SelectionSetNode>()
  for (const { node, use } of sources) {
    if (budget.left >= 0) collect(node, use, new Map<string, Set<DirectiveNode | undefined>>())
    else {
      rest.add(node)
      if (use !== undefined) onDecided?.(use.directive, true)
    }
  }
  const together = new Map<string, Set<DirectiveNode | undefined>>()
  for (const node of rest) collect(node, undefined, together)

  const parts = new Map<string, { readonly part: Part; readonly uses: ReadonlySet<DeferUse> }>()
  const fields = new Map<string, DividedField>()
  const givenKey = keyOf(given)
  for (const [key, nodes] of found) {
    const uses = new Set([...nodes.keys()].flatMap((use) => use === undefined ? [] : [use]))
    const own = nodes.has(undefined) ? [] : outermost(uses)
    const partKey = keyOf(own)
    const known = own.length === 0 || partKey === givenKey ? undefined : parts.get(partKey) ?? { part: { uses: own }, uses: new Set(own) }
    if (known !== undefined) parts.set(partKey, known)
    fields.set(key, {
      ...(known === undefined ? {} : { part: known.part }),
      below: {
        given: known?.uses ?? given,
        isMoved: known === undefined ? isMoved : own.some((use) => use.depth !== depth),
        sources: [...nodes].flatMap(([use, same]) => [...same].flatMap(({ selectionSet }) => selectionSet === undefined ? [] : [{ node: selectionSet, use }]))
      }
    })
  }
  return { fields, read }
}
