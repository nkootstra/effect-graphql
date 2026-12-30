import type { DocumentNode, FieldNode, FragmentNode, FragmentSpreadNode, NameNode, OperationNode, SelectionNode, SelectionSetNode, ValueNode } from "./language/ast.ts"

/** The fragments of a document by name. */
export type Fragments = ReadonlyMap<string, FragmentNode>

/** A name of the document in a message. A long one is cut off, because many errors can have the same name. */
export const quote = (text: string): string => JSON.stringify(text.length > 100 ? `${text.slice(0, 100)}…` : text)

/** How many more selections may be read, over all operations. */
export interface Budget {
  left: number
}

/** A use of a named fragment, with how many selection sets are around it. */
interface Spread {
  readonly node: FragmentSpreadNode
  readonly level: number
}

/** What a definition contains itself, without the fragments that it uses. */
interface Outline {
  readonly spreads: ReadonlyArray<Spread>
  /** How deep its selection sets, lists and input objects contain each other, as the parser counts them. */
  readonly depth: number
}

/** How deep the lists and input objects of a value contain each other. */
const nestingOf = (value: ValueNode): number =>
  value.kind === "List" ? value.items.reduce((most, item) => Math.max(most, 1 + nestingOf(item)), 1)
    : value.kind === "Object" ? value.fields.reduce((most, field) => Math.max(most, 1 + nestingOf(field.value)), 1)
    : 0

const outlineOf = (selectionSet: SelectionSetNode): Outline => {
  const spreads: Array<Spread> = []
  let depth = 0
  const visit = ({ selections }: SelectionSetNode, level: number) => {
    depth = Math.max(depth, level)
    for (const selection of selections) {
      const given = [...selection.directives.flatMap((directive) => directive.arguments), ...selection.kind === "Field" ? selection.arguments : []]
      for (const { value } of given) depth = Math.max(depth, level + nestingOf(value))
      if (selection.kind === "FragmentSpread") spreads.push({ node: selection, level })
      else if (selection.selectionSet !== undefined) visit(selection.selectionSet, level + 1)
    }
  }
  visit(selectionSet, 1)
  return { spreads, depth }
}

/** How the definitions of a document use its fragments. */
export interface FragmentUse {
  readonly fragments: Fragments
  /** Whether every operation can be read with its fragments in place: none contains itself, and none gets deeper than the limit. */
  readonly isBounded: boolean
  /** The definitions that an operation consists of: itself and each fragment that it uses, once. Absent when nothing is left of the budget. */
  readonly partsOf: (operation: OperationNode, budget: Budget) => ReadonlyArray<OperationNode | FragmentNode> | undefined
}

/**
 * Checks how a document uses its fragments. The work grows with the size of
 * the document, also when fragments use each other many times. It keeps its own
 * stack, because a chain of fragments can be longer than calls can be deep.
 */
export const readFragments = (
  { fragments: declared, operations }: DocumentNode,
  maximumDepth: number,
  report: (message: string, offsets: ReadonlyArray<number>) => void
): FragmentUse => {
  const fragments = new Map<string, FragmentNode>()
  // Of fragments with the same name, which is an error, the first one counts.
  for (const fragment of declared) if (!fragments.has(fragment.name)) fragments.set(fragment.name, fragment)
  const outlines = new Map<OperationNode | FragmentNode, Outline>()
  for (const definition of [...operations, ...fragments.values()]) outlines.set(definition, outlineOf(definition.selectionSet))

  /** The depth of each fragment with the ones in it, or 0 while that is not known yet. */
  const depths = new Map<string, number>()
  let isBounded = true
  const enter = (definition: OperationNode | FragmentNode, name?: string) => {
    const { depth = 0, spreads = [] } = outlines.get(definition) ?? {}
    if (name !== undefined) depths.set(name, 0)
    return { name, spreads: spreads[Symbol.iterator](), depth, level: 0 }
  }
  const depthOf = (definition: OperationNode | FragmentNode, name?: string): number => {
    const open = [enter(definition, name)]
    let result = 0
    for (let current = open.at(-1); current !== undefined; current = open.at(-1)) {
      const next = current.spreads.next()
      if (next.done === true) {
        open.pop()
        if (current.name !== undefined) depths.set(current.name, current.depth)
        const around = open.at(-1)
        if (around === undefined) result = current.depth
        else around.depth = Math.max(around.depth, around.level + current.depth)
        continue
      }
      const { level, node } = next.value
      const fragment = fragments.get(node.name)
      const known = depths.get(node.name)
      if (fragment === undefined) report(`The document has no fragment ${quote(node.name)}`, [node.offset])
      else if (known === undefined) {
        current.level = level
        open.push(enter(fragment, node.name))
      } else if (known === 0) {
        isBounded = false
        report(`The fragment ${quote(node.name)} contains itself`, [node.offset])
      } else current.depth = Math.max(current.depth, level + known)
    }
    return result
  }

  for (const operation of operations) {
    // Written so that a limit that is not a number refuses everything, instead of nothing.
    if (depthOf(operation) <= maximumDepth) continue
    isBounded = false
    report(`The operation is nested more than ${maximumDepth} levels deep, with its fragments in place`, [operation.offset])
  }
  for (const fragment of fragments.values()) {
    if (depths.has(fragment.name)) continue
    report(`No operation uses the fragment ${quote(fragment.name)}`, [fragment.offset])
  }
  // A fragment that is not used can still contain itself.
  for (const fragment of fragments.values()) if (!depths.has(fragment.name)) depthOf(fragment, fragment.name)

  const partsOf = (operation: OperationNode, budget: Budget) => {
    const parts = new Set<OperationNode | FragmentNode>([operation])
    // A Set also visits the entries that are added during the loop.
    for (const part of parts) {
      for (const { node } of outlines.get(part)?.spreads ?? []) {
        if (!(budget.left-- > 0)) return undefined
        const fragment = fragments.get(node.name)
        if (fragment !== undefined) parts.add(fragment)
      }
    }
    return [...parts]
  }
  return { fragments, isBounded, partsOf }
}

/** A part of a document with the type that it selects from. */
export interface On<Type, Node> {
  readonly parent: Type
  readonly node: Node
}

/**
 * The fields of selection sets that merge, with those of their fragments, in
 * the order of the response. A fragment adds nothing the second time, so this
 * reads no more than the document has. `within` gives the type that a fragment
 * selects from, or undefined when it selects nothing. It leaves out what
 * `reads` is false for, which is asked once for each selection.
 */
export const fieldsOf = <Type>(
  selectionSets: ReadonlyArray<On<Type, SelectionSetNode>>,
  fragments: Fragments,
  within: (parent: Type, condition: NameNode | undefined) => Type | undefined,
  reads: (selection: SelectionNode) => boolean
): ReadonlyArray<On<Type, FieldNode>> => {
  const fields: Array<On<Type, FieldNode>> = []
  const seen = new Set<string>()
  const enter = (parent: Type, condition: NameNode | undefined, selectionSet: SelectionSetNode) => {
    const type = within(parent, condition)
    if (type !== undefined) collect({ parent: type, node: selectionSet })
  }
  const collect = ({ node: { selections }, parent }: On<Type, SelectionSetNode>) => {
    for (const selection of selections) {
      if (!reads(selection)) continue
      if (selection.kind === "Field") fields.push({ parent, node: selection })
      else if (selection.kind === "InlineFragment") enter(parent, selection.typeCondition, selection.selectionSet)
      else if (!seen.has(selection.name)) {
        seen.add(selection.name)
        const fragment = fragments.get(selection.name)
        if (fragment !== undefined) enter(parent, fragment.typeCondition, fragment.selectionSet)
      }
    }
  }
  selectionSets.forEach(collect)
  return fields
}
