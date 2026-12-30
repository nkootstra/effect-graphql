import { Result } from "effect"
import type {
  ArgumentNode,
  DirectiveNode,
  DocumentNode,
  FieldNode,
  FragmentNode,
  FragmentSpreadNode,
  InlineFragmentNode,
  NameNode,
  OperationNode,
  OperationType,
  SelectionNode,
  SelectionSetNode,
  TypeNode,
  ValueNode,
  VariableDefinitionNode
} from "./ast.ts"
import { makeScanner, SyntaxProblem, type Token } from "./scanner.ts"
import { type DocumentLimits, exceedsBytes, maximumDepth, type Problem } from "./source.ts"

const operationTypes: ReadonlySet<string> = new Set<OperationType>(["query", "mutation", "subscription"])
const isOperationType = (text: string): text is OperationType => operationTypes.has(text)

const typeSystemKeywords: ReadonlySet<string> = new Set(["schema", "scalar", "type", "interface", "union", "enum", "input", "directive"])
/** The definitions that may have a description, unlike `extend` and a query without a keyword. */
const describable: ReadonlySet<string> = new Set([...operationTypes, "fragment", ...typeSystemKeywords])

const describeToken = ({ kind, text }: Token): string =>
  kind === "End" ? "the end of the document" : kind === "String" ? "a string" : JSON.stringify(text)

/**
 * Reads a document with the grammar of executable documents. It reads all of
 * that grammar, also what the library cannot run, so that a mistake in the text
 * and an unsupported feature are different errors.
 *
 * The limits hold while reading: nothing is kept of the text that follows the
 * place where one is exceeded.
 */
export const parseDocument = (text: string, limits: DocumentLimits): Result.Result<DocumentNode, Problem> => {
  if (exceedsBytes(text, limits.bytes)) return Result.fail({ message: `The document has more than ${limits.bytes} bytes` })
  try {
    return Result.succeed(readDocument(text, limits))
  } catch (error) {
    if (error instanceof SyntaxProblem) return Result.fail({ message: error.message, offset: error.offset })
    throw error
  }
}

const readDocument = (text: string, limits: DocumentLimits): DocumentNode => {
  const scan = makeScanner(text, limits.tokens)
  let token = scan()
  const deepest = Math.min(limits.depth, maximumDepth)
  let depth = 0

  const unexpected = (expected: string) => new SyntaxProblem(`Expected ${expected}, found ${describeToken(token)}`, token.offset)

  /** Returns the current token and moves to the next one. */
  const take = (): Token => {
    const taken = token
    token = scan()
    return taken
  }
  const expect = (kind: Token["kind"]): Token => {
    if (token.kind !== kind) throw unexpected(kind === "Name" ? "a name" : JSON.stringify(kind))
    return take()
  }
  const skip = (kind: Token["kind"]): boolean => {
    if (token.kind !== kind) return false
    take()
    return true
  }
  const isAtEnd = () => token.kind === "End"
  const isKeyword = (word: string) => token.kind === "Name" && token.text === word

  /** Reads what is between two tokens, which each count as one level of nesting. */
  const nested = <A>(open: "{" | "[", read: () => A): A => {
    // Written so that a limit that is not a number refuses everything, instead of nothing.
    if (token.kind === open && !(++depth <= deepest)) {
      throw new SyntaxProblem(`The document is nested more than ${deepest} levels deep`, token.offset)
    }
    expect(open)
    const result = read()
    depth--
    return result
  }
  const until = <A>(close: Token["kind"], read: () => A): ReadonlyArray<A> => {
    const items: Array<A> = []
    while (!skip(close)) items.push(read())
    return items
  }
  /** A pair of parentheses may be left out, but may not be empty. */
  const parenthesized = <A>(read: () => A): ReadonlyArray<A> => skip("(") ? [read(), ...until(")", read)] : []

  const readName = (): NameNode => {
    const { offset, text: name } = expect("Name")
    return { offset, text: name }
  }

  const readValue = (constant: boolean): ValueNode => {
    const { kind, offset } = token
    switch (kind) {
      case "[":
        return { kind: "List", offset, items: nested("[", () => until("]", () => readValue(constant))) }
      case "{":
        return { kind: "Object", offset, fields: nested("{", () => until("}", () => readArgument(constant))) }
      case "Int":
      case "Float":
      case "String":
        return { kind, offset, text: take().text }
      case "$":
        expect("$")
        // The token after it is read by now, so one that is not valid is the problem and not the variable.
        if (constant) throw new SyntaxProblem("A variable cannot be used here", offset)
        return { kind: "Variable", offset, name: expect("Name").text }
      case "Name": {
        const { text: name } = take()
        if (name === "true" || name === "false") return { kind: "Boolean", offset, value: name === "true" }
        return name === "null" ? { kind: "Null", offset } : { kind: "Enum", offset, name }
      }
      default:
        throw unexpected("a value")
    }
  }
  const readVariable = (): string => {
    expect("$")
    return expect("Name").text
  }
  const readArgument = (constant: boolean): ArgumentNode => {
    const { offset, text: name } = readName()
    expect(":")
    return { offset, name, value: readValue(constant) }
  }

  const readDirectives = (constant: boolean): ReadonlyArray<DirectiveNode> => {
    const directives: Array<DirectiveNode> = []
    while (token.kind === "@") {
      const { offset } = take()
      directives.push({ offset, name: expect("Name").text, arguments: parenthesized(() => readArgument(constant)) })
    }
    return directives
  }

  const readSelectionSet = (): SelectionSetNode => ({
    offset: token.offset,
    selections: nested("{", () => until("}", readSelection))
  })
  const readSelection = (): SelectionNode => token.kind === "..." ? readFragmentUse() : readField()
  const readField = (): FieldNode => {
    const first = readName()
    const name = skip(":") ? readName().text : undefined
    return {
      kind: "Field",
      offset: first.offset,
      ...(name === undefined ? { name: first.text } : { alias: first.text, name }),
      arguments: parenthesized(() => readArgument(false)),
      directives: readDirectives(false),
      ...(token.kind === "{" ? { selectionSet: readSelectionSet() } : {})
    }
  }
  const readFragmentUse = (): FragmentSpreadNode | InlineFragmentNode => {
    const { offset } = expect("...")
    if (token.kind === "Name" && !isKeyword("on")) {
      return { kind: "FragmentSpread", offset, name: take().text, directives: readDirectives(false) }
    }
    return {
      kind: "InlineFragment",
      offset,
      ...(isKeyword("on") ? { typeCondition: readTypeCondition() } : {}),
      directives: readDirectives(false),
      selectionSet: readSelectionSet()
    }
  }
  const readTypeCondition = (): NameNode => {
    if (!isKeyword("on")) throw unexpected(`"on"`)
    take()
    return readName()
  }

  const readType = (): TypeNode => {
    const { offset } = token
    const type: TypeNode = token.kind === "["
      ? {
        kind: "List",
        offset,
        item: nested("[", () => {
          const item = readType()
          expect("]")
          return item
        })
      }
      : { kind: "Named", offset, name: readName().text }
    return skip("!") ? { kind: "NonNull", offset, inner: type } : type
  }

  const readVariableDefinition = (): VariableDefinitionNode => {
    // A description documents the variable for readers of the document and has no effect.
    skip("String")
    const { offset } = token
    const name = readVariable()
    expect(":")
    return {
      offset,
      name,
      type: readType(),
      ...(skip("=") ? { defaultValue: readValue(true) } : {}),
      directives: readDirectives(true)
    }
  }

  const readOperation = (offset: number, type: OperationType): OperationNode => {
    take()
    return {
      offset,
      type,
      ...(token.kind === "Name" ? { name: readName() } : {}),
      variables: parenthesized(readVariableDefinition),
      directives: readDirectives(false),
      selectionSet: readSelectionSet()
    }
  }
  const readFragment = (offset: number): FragmentNode => {
    take()
    if (isKeyword("on")) throw unexpected("the name of a fragment")
    return {
      offset,
      name: readName().text,
      typeCondition: readTypeCondition(),
      directives: readDirectives(false),
      selectionSet: readSelectionSet()
    }
  }

  const operations: Array<OperationNode> = []
  const fragments: Array<FragmentNode> = []
  do {
    const { offset } = token
    const described = skip("String")
    const { kind, text: keyword } = token
    if (described && (kind === "{" || (kind === "Name" && !describable.has(keyword)))) {
      throw new SyntaxProblem("A description has to be followed by a definition with a keyword", offset)
    }
    if (kind === "{") operations.push({ offset, type: "query", variables: [], directives: [], selectionSet: readSelectionSet() })
    else if (kind === "Name" && isOperationType(keyword)) operations.push(readOperation(offset, keyword))
    else if (kind === "Name" && keyword === "fragment") fragments.push(readFragment(offset))
    else if (kind === "Name" && (typeSystemKeywords.has(keyword) || keyword === "extend")) {
      return { operations, fragments, typeSystemDefinition: { offset } }
    } else throw unexpected("a definition")
  } while (!isAtEnd())
  return { operations, fragments }
}
