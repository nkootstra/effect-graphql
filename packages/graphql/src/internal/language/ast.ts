/** Every node has the position of its first character in the document, counted from 0 in UTF-16 code units. */
interface Node {
  readonly offset: number
}

/** A document whose definitions a request may contain. */
export interface DocumentNode {
  readonly operations: ReadonlyArray<OperationNode>
  readonly fragments: ReadonlyArray<FragmentNode>
  /**
   * The first definition of a type system, found by its keyword. The document
   * was not read any further, because a request may not contain one, so what
   * follows the keyword may also have mistakes.
   */
  readonly typeSystemDefinition?: Node
}

export type OperationType = "query" | "mutation" | "subscription"

export interface OperationNode extends Node {
  readonly type: OperationType
  readonly name?: NameNode
  readonly variables: ReadonlyArray<VariableDefinitionNode>
  readonly directives: ReadonlyArray<DirectiveNode>
  readonly selectionSet: SelectionSetNode
}

export interface NameNode extends Node {
  readonly text: string
}

/** Starts at its `$`, also after a description, because that is the place an error should point to. */
export interface VariableDefinitionNode extends Node {
  readonly name: string
  readonly type: TypeNode
  readonly defaultValue?: ValueNode
  readonly directives: ReadonlyArray<DirectiveNode>
}

export type TypeNode =
  | Node & { readonly kind: "Named"; readonly name: string }
  | Node & { readonly kind: "List"; readonly item: TypeNode }
  | Node & { readonly kind: "NonNull"; readonly inner: TypeNode }

export interface DirectiveNode extends Node {
  readonly name: string
  readonly arguments: ReadonlyArray<ArgumentNode>
}

/** `{}` has no selections, and a field without braces has no selection set. */
export interface SelectionSetNode extends Node {
  readonly selections: ReadonlyArray<SelectionNode>
}

export type SelectionNode = FieldNode | FragmentSpreadNode | InlineFragmentNode

export interface FieldNode extends Node {
  readonly kind: "Field"
  readonly alias?: string
  readonly name: string
  readonly arguments: ReadonlyArray<ArgumentNode>
  readonly directives: ReadonlyArray<DirectiveNode>
  readonly selectionSet?: SelectionSetNode
}

export interface FragmentSpreadNode extends Node {
  readonly kind: "FragmentSpread"
  readonly name: string
  readonly directives: ReadonlyArray<DirectiveNode>
}

export interface InlineFragmentNode extends Node {
  readonly kind: "InlineFragment"
  readonly typeCondition?: NameNode
  readonly directives: ReadonlyArray<DirectiveNode>
  readonly selectionSet: SelectionSetNode
}

export interface FragmentNode extends Node {
  readonly name: string
  readonly typeCondition: NameNode
  readonly directives: ReadonlyArray<DirectiveNode>
  readonly selectionSet: SelectionSetNode
}

/** An argument of a field or directive, or a member of an input object. */
export interface ArgumentNode extends Node {
  readonly name: string
  readonly value: ValueNode
}

/**
 * A value as it is written. Numbers keep their text, because `4` and `4.0` are
 * different literals and the same JavaScript number.
 */
export type ValueNode =
  | Node & { readonly kind: "Variable"; readonly name: string }
  | Node & { readonly kind: "Int"; readonly text: string }
  | Node & { readonly kind: "Float"; readonly text: string }
  | Node & { readonly kind: "String"; readonly text: string }
  | Node & { readonly kind: "Boolean"; readonly value: boolean }
  | Node & { readonly kind: "Null" }
  | Node & { readonly kind: "Enum"; readonly name: string }
  | Node & { readonly kind: "List"; readonly items: ReadonlyArray<ValueNode> }
  | Node & { readonly kind: "Object"; readonly fields: ReadonlyArray<ArgumentNode> }
