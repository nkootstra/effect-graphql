import { describe, expect, it } from "@effect/vitest"
import { Result } from "effect"
import type { DocumentNode, FieldNode, ValueNode } from "../../src/internal/language/ast.ts"
import { parseDocument } from "../../src/internal/language/parser.ts"
import { type DocumentLimits, makeLocator, maximumDepth } from "../../src/internal/language/source.ts"
import { damage, generateDocument, seededRandom } from "../fixtures/documents.ts"

const limits: DocumentLimits = { bytes: 100_000, tokens: 10_000, depth: 50, selections: 10_000, errors: 10 }

const read = (text: string, change: Partial<DocumentLimits> = {}): DocumentNode => {
  const result = parseDocument(text, { ...limits, ...change })
  if (Result.isFailure(result)) throw new Error(`${result.failure.message} at ${result.failure.offset} in ${JSON.stringify(text)}`)
  return result.success
}
/** `line:column message` for a document that cannot be read. */
const problem = (text: string, change: Partial<DocumentLimits> = {}): string => {
  const result = parseDocument(text, { ...limits, ...change })
  if (Result.isSuccess(result)) return "no problem"
  const { message, offset } = result.failure
  if (offset === undefined) return message
  const { column, line } = makeLocator(text)(offset)
  return `${line}:${column} ${message}`
}

const fieldsOf = (text: string): ReadonlyArray<FieldNode> =>
  read(text).operations.flatMap(({ selectionSet }) => selectionSet.selections).filter((selection) => selection.kind === "Field")
const valueOf = (literal: string): ValueNode | undefined => fieldsOf(`{ f(a: ${literal}) }`)[0]?.arguments[0]?.value

describe("literals", () => {
  it.each<readonly [string, Partial<ValueNode>]>([
    ["4", { kind: "Int", text: "4" }],
    ["-0", { kind: "Int", text: "-0" }],
    ["4.0", { kind: "Float", text: "4.0" }],
    ["-1.5e+10", { kind: "Float", text: "-1.5e+10" }],
    ["0E0", { kind: "Float", text: "0E0" }],
    ["true", { kind: "Boolean", value: true }],
    ["\"true\"", { kind: "String", text: "true" }],
    ["null", { kind: "Null" }],
    ["\"null\"", { kind: "String", text: "null" }],
    ["RED", { kind: "Enum", name: "RED" }],
    ["\"RED\"", { kind: "String", text: "RED" }],
    ["$x", { kind: "Variable", name: "x" }]
  ])("%s keeps its kind and its text", (literal, node) => {
    expect(valueOf(literal)).toEqual({ ...node, offset: 7 })
  })

  it("reads lists and objects, with or without commas", () => {
    expect(valueOf("[1, [], {b: 2 c: $d}]")).toEqual({
      kind: "List",
      offset: 7,
      items: [
        { kind: "Int", offset: 8, text: "1" },
        { kind: "List", offset: 11, items: [] },
        {
          kind: "Object",
          offset: 15,
          fields: [
            { offset: 16, name: "b", value: { kind: "Int", offset: 19, text: "2" } },
            { offset: 21, name: "c", value: { kind: "Variable", offset: 24, name: "d" } }
          ]
        }
      ]
    })
  })

  it.each([
    [String.raw`""`, ""],
    [String.raw`"a # , é 😀"`, "a # , é 😀"],
    [String.raw`"\"\\\/\b\f\n\r\t"`, "\"\\/\b\f\n\r\t"],
    [String.raw`"\u00e9\u{e9}\u{0000001F600}\uD83D\uDE00"`, "éé😀😀"],
    [`""""""`, ""],
    [`"""a"b""c"""`, `a"b""c`],
    [`"""a\n  b"""`, "a\nb"],
    [String.raw`"""\n \u0041 \""" """`, String.raw`\n \u0041 """ `],
    [`"""\n    Hello,\n      World!\n\n    Yours,\n      GraphQL.\n  """`, "Hello,\n  World!\n\nYours,\n  GraphQL."],
    [`"""  first\r\n\r\t  two\r   \n  three"""`, "  first\n\n two\n \nthree"],
    [`"""\n \t \n"""`, ""]
  ])("%j is the text %j", (literal, text) => {
    expect(valueOf(literal)).toEqual({ kind: "String", offset: 7, text })
  })
})

describe("the grammar", () => {
  it("tells a field without a selection set from one with an empty selection set", () => {
    const [absent, empty] = fieldsOf("{ a b {} }")
    expect(absent).toEqual({ kind: "Field", offset: 2, name: "a", arguments: [], directives: [] })
    expect(empty?.selectionSet).toEqual({ offset: 6, selections: [] })
  })

  it("ignores commas, comments, line endings and byte order marks around every token", () => {
    expect(fieldsOf("\uFEFF#c\r{,\ta\uFEFF:,b#}\n(\r\nc:1,,),}#")).toMatchObject([{ alias: "a", name: "b", arguments: [{ name: "c" }] }])
  })

  it("allows a description on definitions with a keyword and on variables", () => {
    const { operations, fragments } = read(`"one" query Q("two" $a: Int) { a } """three""" fragment F on Q { a }`)
    expect(operations.map(({ name, offset, variables }) => [name?.text, offset, variables.map((variable) => variable.offset)])).toEqual([["Q", 0, [20]]])
    expect(fragments.map(({ name, offset }) => [name, offset])).toEqual([["F", 35]])
  })

  it.each(["schema { query: Q }", "scalar S", "type T {", "interface I", "union U", "enum E", "input I", "directive @d on FIELD", "extend type T", `"text" type T`])(
    "recognizes %s after an operation, and stops there",
    (definition) => {
      expect(read(`{ a } ${definition}`)).toMatchObject({ operations: [{ offset: 0 }], typeSystemDefinition: { offset: 6 } })
      expect(read(definition)).toEqual({ operations: [], fragments: [], typeSystemDefinition: { offset: 0 } })
    }
  )

  it.each([
    ["", "1:1 Expected a definition, found the end of the document"],
    [" # nothing", "1:11 Expected a definition, found the end of the document"],
    ["{ a", "1:4 Expected a name, found the end of the document"],
    ["{ a } }", `1:7 Expected a definition, found "}"`],
    ["query", `1:6 Expected "{", found the end of the document`],
    ["querx { a }", `1:1 Expected a definition, found "querx"`],
    [`"text" { a }`, "1:1 A description has to be followed by a definition with a keyword"],
    [`"text" extend type T { a: Int }`, "1:1 A description has to be followed by a definition with a keyword"],
    [`"text" "text" query { a }`, "1:8 Expected a definition, found a string"],
    ["query Q() { a }", `1:9 Expected "$", found ")"`],
    ["query ($a: Int = $b) { a }", "1:18 A variable cannot be used here"],
    ["query ($a: Int = $\") { a }", "1:27 A string has no end"],
    ["query ($a: Int = [$b]) { a }", "1:19 A variable cannot be used here"],
    ["query ($a: T = {b: $c}) { a }", "1:20 A variable cannot be used here"],
    ["query ($a: Int @d(b: $c)) { a }", "1:22 A variable cannot be used here"],
    ["query ($a: Int!!) { a }", `1:16 Expected "$", found "!"`],
    ["{ a() }", `1:5 Expected a name, found ")"`],
    ["{ a(b 1) }", `1:7 Expected ":", found "1"`],
    ["{ a(b: ) }", `1:8 Expected a value, found ")"`],
    ["{ a: b: c }", `1:7 Expected a name, found ":"`],
    ["{ ... on }", `1:10 Expected a name, found "}"`],
    ["{ ... }", `1:7 Expected "{", found "}"`],
    ["fragment on on T { a }", `1:10 Expected the name of a fragment, found "on"`],
    ["fragment F { a }", `1:12 Expected "on", found "{"`]
  ])("rejects %j", (text, expected) => {
    expect(problem(text)).toBe(expected)
  })
})

describe("the tokens", () => {
  it.each([
    ["{ a? }", `1:4 Unexpected "?"`],
    ["{ é }", "1:3 Unexpected the character U+00E9"],
    ["{ 😀 }", "1:3 Unexpected the character U+1F600"],
    ["{ a\u00A0}", "1:4 Unexpected the character U+00A0"],
    ["{ ..a }", `1:3 Unexpected "."`],
    ["{ f(a: 00) }", "1:9 A number may not start with 0"],
    ["{ f(a: -01) }", "1:10 A number may not start with 0"],
    ["{ f(a: -) }", `1:9 Expected a digit, found ")"`],
    ["{ f(a: 1.) }", `1:10 Expected a digit, found ")"`],
    ["{ f(a: 1.a) }", `1:10 Expected a digit, found "a"`],
    ["{ f(a: .5) }", `1:8 Unexpected "."`],
    ["{ f(a: 1e) }", `1:10 Expected a digit, found ")"`],
    ["{ f(a: 1.2.3) }", `1:11 Unexpected "." after a number`],
    ["{ f(a: 0x1) }", `1:9 Unexpected "x" after a number`],
    ["{ f(a: 1.5b) }", `1:11 Unexpected "b" after a number`],
    ["{ f(a: 1_000) }", `1:9 Unexpected "_" after a number`],
    ["{ f(a: \"b) }", "1:13 A string has no end"],
    ["{ f(a: \"b\n\") }", "1:10 A string has no end"],
    ["{ f(a: \"\"\"b\n\"\") }", "2:6 A block string has no end"],
    [String.raw`{ f(a: "b\q") }`, "1:10 Invalid escape sequence"],
    [String.raw`{ f(a: "\u12G4") }`, "1:9 Invalid escape sequence"],
    [String.raw`{ f(a: "\u{}") }`, "1:9 Invalid escape sequence"],
    [String.raw`{ f(a: "\u{110000}") }`, "1:9 Invalid escape sequence"],
    [String.raw`{ f(a: "\u{D800}") }`, "1:9 Invalid escape sequence"],
    [String.raw`{ f(a: "\u{1F600") }`, "1:9 Invalid escape sequence"],
    [String.raw`{ f(a: "\uDEAD") }`, "1:9 Invalid escape sequence"],
    [String.raw`{ f(a: "\uD83D") }`, "1:9 Invalid escape sequence"],
    [String.raw`{ f(a: "\uD83D\u0041") }`, "1:9 Invalid escape sequence"],
    ["{ f(a: \"\uD83D\") }", "1:9 Unexpected the character U+D83D, which is half of a character"],
    ["{ f(a: \"\"\"\uDE00\"\"\") }", "1:11 Unexpected the character U+DE00, which is half of a character"],
    ["# \uD83D\n{ a }", "1:3 Unexpected the character U+D83D, which is half of a character"]
  ])("rejects %j", (text, expected) => {
    expect(problem(text)).toBe(expected)
  })

  it.each([
    ["\n\n  ?", "3:3"],
    ["\r\r  ?", "3:3"],
    ["\r\n\r\n  ?", "3:3"],
    ["#a\n#b\r\n#c\r ?", "4:2"],
    ["\"\"\"\n\r\n\"\"\" ?", "3:5"],
    // Columns count UTF-16 code units.
    ["\"😀\" ?", "1:6"]
  ])("finds the line and column in %j", (text, place) => {
    expect(problem(text)).toMatch(new RegExp(`^${place} Unexpected "\\?"`))
  })
})

describe("limits", () => {
  it.each([["a", 1], ["é", 2], ["€", 3], ["😀", 4], ["\uD83D", 3], ["\uDE00", 3]])("count %s as %i bytes", (character, bytes) => {
    // Nothing after a type system definition is read, so half a surrogate pair is no other problem.
    const text = `type T #${character.repeat(10)}`
    expect(problem(text, { bytes: 8 + 10 * bytes })).toBe("no problem")
    expect(problem(text, { bytes: 7 + 10 * bytes })).toBe(`The document has more than ${7 + 10 * bytes} bytes`)
  })

  it("count tokens, and leave what follows unread", () => {
    expect(problem("{ a b c } # five", { tokens: 5 })).toBe("no problem")
    expect(problem("{ a b c d } ?", { tokens: 5 })).toBe("1:11 The document has more than 5 tokens")
  })

  it.each([
    ["selection sets", 101, (levels: number) => "{a".repeat(levels) + "}".repeat(levels)],
    ["inline fragments", 201, (levels: number) => "{...".repeat(levels - 1) + "{}" + "}".repeat(levels - 1)],
    ["lists", 55, (levels: number) => `{f(a:${"[".repeat(levels - 1)}${"]".repeat(levels - 1)})}`],
    ["objects", 153, (levels: number) => `{f(a:${"{b:".repeat(levels - 2)}{}${"}".repeat(levels - 2)})}`],
    ["constant lists", 62, (levels: number) => `query($a:T=${"[".repeat(levels)}${"]".repeat(levels)}){b}`],
    ["types", 60, (levels: number) => `query($a:${"[".repeat(levels)}T${"]".repeat(levels)}){b}`]
  ])("hold for the depth of %s, however deep the text goes", (_name, column, nest) => {
    const roomy = { bytes: 10_000_000, tokens: 10_000_000 }
    expect(problem(nest(50), roomy)).toBe("no problem")
    expect(problem(nest(51), roomy)).toBe(`1:${column} The document is nested more than 50 levels deep`)
    expect(problem(nest(500_000), roomy)).toBe(problem(nest(51), roomy))
    // A limit that is too high cannot make a document exhaust the stack.
    const careless = { ...roomy, depth: Infinity }
    expect(problem(nest(maximumDepth), careless)).toBe("no problem")
    expect(problem(nest(500_000), careless)).toMatch(new RegExp(`^1:\\d+ The document is nested more than ${maximumDepth} levels deep$`))
    expect(problem(nest(500_000), { ...roomy, depth: NaN })).toMatch(/^1:\d+ The document is nested/)
  })

  it("let depth end again, so that siblings do not add up", () => {
    expect(problem(`{${"a{b(c:[[1]])}".repeat(200)}}`, { depth: 4 })).toBe("no problem")
  })
})

// The seeds are fixed, so a failure repeats. Its message has the document.
describe("generated documents", () => {
  const seeds = Array.from({ length: 300 }, (_, seed) => seed)

  it("are read as the tree that they were written from", () => {
    for (const seed of seeds) {
      const { text, tree } = generateDocument(seededRandom(seed))
      expect(read(text), `seed ${seed}: ${JSON.stringify(text)}`).toEqual(tree)
    }
  })

  it("give a tree or one problem inside the text when they are damaged", () => {
    let rejected = 0
    for (const seed of seeds) {
      const random = seededRandom(seed)
      const { text } = generateDocument(random)
      for (let round = 0; round < 10; round++) {
        const damaged = damage(text, random)
        const result = parseDocument(damaged, limits)
        if (Result.isSuccess(result)) continue
        rejected++
        const { message, offset = -1 } = result.failure
        expect(message, `seed ${seed}`).not.toBe("")
        expect(offset >= 0 && offset <= damaged.length, `seed ${seed}: ${JSON.stringify(damaged)}`).toBe(true)
      }
    }
    // Shows that the damage does something.
    expect(rejected).toBeGreaterThan(1000)
  })
})
