import type {
  ArgumentNode,
  DirectiveNode,
  DocumentNode,
  FieldNode,
  FragmentNode,
  NameNode,
  OperationNode,
  SelectionNode,
  SelectionSetNode,
  TypeNode,
  ValueNode,
  VariableDefinitionNode
} from "../../src/internal/language/ast.ts"

/** Numbers from 0 up to 1 that only depend on the seed (mulberry32). */
export const seededRandom = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const names = ["a", "B", "_", "query", "fragment", "type", "extend", "true1", "nullable", "x_9"]
const ignored = [" ", "\t", ",", "\n", "\r\n", "\r", "\uFEFF", "# { \" é 😀\n", "#\r"]
/** Parts of a quoted string, as written and as meant. */
const quoted = [["a", "a"], [" ", " "], ["#", "#"], ["é", "é"], ["😀", "😀"], ["\\n", "\n"], ["\\\"", "\""], ["\\u0041", "A"], ["\\u{1F600}", "😀"], ["\\uD83D\\uDE00", "😀"]] as const
/** Block strings, as written and as meant. */
const blocks = [["", ""], ["a", "a"], ["\n    a\n      b\n  ", "a\n  b"], ["\\\"\"\"", "\"\"\""], ["\r\n\ta\r\tb", "a\nb"], ["\\n", "\\n"]] as const

/**
 * Writes a random document of the whole executable grammar, and builds the tree
 * that belongs to it while it writes. The parser is not involved.
 */
export const generateDocument = (random: () => number): { readonly text: string; readonly tree: DocumentNode } => {
  let text = ""
  /** The last token could swallow the next one, as in `a b` or `"" ""`. */
  let needsSpace = false
  let depth = 0

  const below = (limit: number) => Math.floor(random() * limit)
  const pick = <A>(items: ReadonlyArray<A>): A => {
    const item = items[below(items.length)]
    if (item === undefined) throw new Error("Nothing to pick from")
    return item
  }
  const chance = (part: number) => random() < part
  const times = <A>(least: number, most: number, make: () => A): ReadonlyArray<A> =>
    Array.from({ length: least + below(most - least + 1) }, make)

  const write = (token: string): number => {
    const isWord = !/^[!$&()=@[\]{|}:]$/.test(token)
    if (needsSpace && isWord) text += pick(ignored)
    while (chance(0.3)) text += pick(ignored)
    const offset = text.length
    text += token
    needsSpace = isWord
    return offset
  }
  const name = (): NameNode => {
    const chosen = pick(names)
    return { offset: write(chosen), text: chosen }
  }
  const nested = <A>(make: () => A): A => {
    depth++
    const result = make()
    depth--
    return result
  }

  const string = (): ValueNode => {
    if (chance(0.3)) {
      const [source, value] = pick(blocks)
      return { kind: "String", offset: write(`"""${source}"""`), text: value }
    }
    const parts = times(0, 4, () => pick(quoted))
    return { kind: "String", offset: write(`"${parts.map(([source]) => source).join("")}"`), text: parts.map(([, value]) => value).join("") }
  }
  const value = (constant: boolean): ValueNode => {
    const leaves: ReadonlyArray<() => ValueNode> = [
      string,
      () => {
        const digits = pick(["0", "-0", "7", "-12", "12345678901234567890"])
        return { kind: "Int", offset: write(digits), text: digits }
      },
      () => {
        const digits = pick(["0.0", "4.0", "-1.50", "1e3", "6.02E+23", "1e-7"])
        return { kind: "Float", offset: write(digits), text: digits }
      },
      () => ({ kind: "Boolean", offset: write("true"), value: true }),
      () => ({ kind: "Boolean", offset: write("false"), value: false }),
      () => ({ kind: "Null", offset: write("null") }),
      () => {
        const { offset, text: member } = name()
        return { kind: "Enum", offset, name: member }
      },
      ...(constant ? [] : [(): ValueNode => {
        const offset = write("$")
        return { kind: "Variable", offset, name: name().text }
      }])
    ]
    if (depth > 4 || chance(0.7)) return pick(leaves)()
    return nested(() => {
      if (chance(0.5)) {
        const offset = write("[")
        const items = times(0, 3, () => value(constant))
        write("]")
        return { kind: "List", offset, items }
      }
      const offset = write("{")
      const fields = times(0, 3, () => argument(constant))
      write("}")
      return { kind: "Object", offset, fields }
    })
  }
  const argument = (constant: boolean): ArgumentNode => {
    const { offset, text: key } = name()
    write(":")
    return { offset, name: key, value: value(constant) }
  }
  const parenthesized = <A>(make: () => A): ReadonlyArray<A> => {
    if (chance(0.7)) return []
    write("(")
    const items = times(1, 3, make)
    write(")")
    return items
  }
  const directives = (constant: boolean): ReadonlyArray<DirectiveNode> =>
    chance(0.8) ? [] : times(1, 2, () => {
      const offset = write("@")
      return { offset, name: name().text, arguments: parenthesized(() => argument(constant)) }
    })

  const selectionSet = (): SelectionSetNode =>
    nested(() => {
      const offset = write("{")
      const selections = times(0, 4, selection)
      write("}")
      return { offset, selections }
    })
  const typeCondition = (): NameNode => {
    write("on")
    return name()
  }
  const selection = (): SelectionNode => {
    if (chance(0.75)) return field()
    const offset = write("...")
    if (chance(0.5)) return { kind: "FragmentSpread", offset, name: name().text, directives: directives(false) }
    return {
      kind: "InlineFragment",
      offset,
      ...(chance(0.5) ? { typeCondition: typeCondition() } : {}),
      directives: directives(false),
      selectionSet: selectionSet()
    }
  }
  const field = (): FieldNode => {
    const { offset, text: first } = name()
    const isAlias = chance(0.3)
    if (isAlias) write(":")
    return {
      kind: "Field",
      offset,
      ...(isAlias ? { alias: first, name: name().text } : { name: first }),
      arguments: parenthesized(() => argument(false)),
      directives: directives(false),
      ...(depth < 6 && chance(0.4) ? { selectionSet: selectionSet() } : {})
    }
  }

  const type = (): TypeNode => {
    let result: TypeNode
    if (depth < 6 && chance(0.3)) {
      const offset = write("[")
      const item = nested(type)
      write("]")
      result = { kind: "List", offset, item }
    } else {
      const { offset, text: named } = name()
      result = { kind: "Named", offset, name: named }
    }
    if (chance(0.7)) return result
    write("!")
    return { kind: "NonNull", offset: result.offset, inner: result }
  }
  const variable = (): VariableDefinitionNode => {
    if (chance(0.2)) string()
    const offset = write("$")
    const variableName = name().text
    write(":")
    const variableType = type()
    const hasDefault = chance(0.4)
    if (hasDefault) write("=")
    return { offset, name: variableName, type: variableType, ...(hasDefault ? { defaultValue: value(true) } : {}), directives: directives(true) }
  }

  const operations: Array<OperationNode> = []
  const fragments: Array<FragmentNode> = []
  for (let left = 1 + below(3); left > 0; left--) {
    if (chance(0.3)) {
      const set = selectionSet()
      operations.push({ offset: set.offset, type: "query", variables: [], directives: [], selectionSet: set })
      continue
    }
    const description = chance(0.2) ? string().offset : undefined
    if (chance(0.7)) {
      const operation = pick(["query", "mutation", "subscription"] as const)
      const offset = write(operation)
      operations.push({
        offset: description ?? offset,
        type: operation,
        ...(chance(0.6) ? { name: name() } : {}),
        variables: parenthesized(variable),
        directives: directives(false),
        selectionSet: selectionSet()
      })
    } else {
      const offset = write("fragment")
      fragments.push({
        offset: description ?? offset,
        name: name().text,
        typeCondition: typeCondition(),
        directives: directives(false),
        selectionSet: selectionSet()
      })
    }
  }
  while (chance(0.3)) text += pick(ignored)
  return { text, tree: { operations, fragments } }
}

/** Damages a text in one to three places: removes, repeats or replaces a short part. */
export const damage = (text: string, random: () => number): string => {
  const parts = ["{", "}", "(", ")", "[", "]", "\"", "\"\"\"", "\\", "\\u{", "\\uD800", "$", ":", "!", "@", "...", ".", "-", "0", "1e", "#", "\n", "\uD83D", "\u0000", "é", "on", "null", "type T {"]
  let result = text
  for (let left = 1 + Math.floor(random() * 3); left > 0; left--) {
    const start = Math.floor(random() * (result.length + 1))
    const end = start + Math.floor(random() * 4)
    const removed = result.slice(start, end)
    const kind = random()
    const replacement = kind < 0.3 ? "" : kind < 0.4 ? removed + removed : parts[Math.floor(random() * parts.length)] ?? ""
    result = result.slice(0, start) + replacement + result.slice(end)
  }
  return result
}
