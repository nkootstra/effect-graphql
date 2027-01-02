import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { readBlocks } from "../../scripts/docs/blocks.ts"
import { checkDocuments, readTsconfig } from "../../scripts/docs/check.ts"
import { checkLinks, readAnchors, readLinks } from "../../scripts/docs/links.ts"
import { copyRepository, git, repositoryRoot, run } from "./support.ts"

const compiler = join(repositoryRoot, "node_modules/typescript/bin/tsc")
const vitest = join(repositoryRoot, "node_modules/vitest/vitest.mjs")
const tsconfig = `{ "compilerOptions": { "module": "NodeNext", "target": "ES2023", "types": [], "strict": true, "allowImportingTsExtensions": true, "noEmit": true } }`
const check = (...lines: ReadonlyArray<string>) =>
  checkDocuments({ "docs/page.md": lines.join("\n") }, { tsconfig, compiler, vitest, packages: {} })

const greeting = ["```ts", "// greeting.ts", `export const greeting = "Hello"`, "```"]
const program = ["```ts", `import { greeting } from "./greeting.ts"`, "console.log(greeting)", "```"]

describe("the blocks of a document", () => {
  it("have their text, their place, and the name in their first line", () => {
    expect(readBlocks("# Title\n\n```ts\n// main.ts\nrun()\n```\n\nThis prints:\n\n```json\n1\n```\n")).toMatchObject([
      { language: "ts", text: "// main.ts\nrun()\n", line: 3, file: "main.ts", introduction: "", previous: undefined },
      { language: "json", text: "1\n", line: 10, file: undefined, introduction: "This prints:", previous: { line: 3 } }
    ])
  })

  it("do not follow one of an earlier section", () => {
    expect(readBlocks("```ts\n```\nText\n## Next\n```json\n```\n")[1]).toMatchObject({ introduction: "", previous: undefined })
  })

  it("can have a shorter fence inside", () => {
    expect(readBlocks("````text\n```ts\n```\n````\n")).toMatchObject([{ language: "text", text: "```ts\n```\n" }])
  })

  it("are read when a line only mentions a comment of HTML", () => {
    expect(readBlocks("Write `<!--` for a comment.\n\n    <!-- code\n\n```ts\n```\n")).toMatchObject([{ line: 5 }])
    expect(readBlocks("Text <!--\n```ts\n```\n-->\n```sh\n```\n")).toMatchObject([{ language: "sh" }])
  })

  it("cannot be read after a comment of HTML without an end", () => {
    expect(() => readBlocks("Text\n<!--\n```ts\n```\n")).toThrow("The comment at line 2 does not end")
  })

  it.each([
    ["has no end", "Text\n```ts\nrun()\n", "The block at line 2 does not end"],
    ["is part of a list", "- ```ts\n  run()\n  ```\n", "The block at line 1 is not at the start of its line"],
    ["is indented", "1. Text\n\n   ```ts\n   run()\n   ```\n", "The block at line 3 is not at the start of its line"]
  ])("cannot be read when one %s", (_, markdown, problem) => {
    expect(() => readBlocks(markdown)).toThrow(problem)
  })
})

/** Two pages that build one application. */
const checkPages = (first: ReadonlyArray<string>, second: ReadonlyArray<string>) =>
  checkDocuments({ "docs/first.md": first.join("\n"), "docs/second.md": second.join("\n") }, {
    tsconfig,
    compiler,
    vitest,
    shared: ["docs/first.md", "docs/second.md"],
    packages: {}
  })
/** A page with a test that expects this greeting. */
const checkTest = (expected: string) =>
  checkDocuments({
    "docs/page.md": [...greeting, "```ts", "// greeting.test.ts", `import { expect, it } from "vitest"`, `import { greeting } from "./greeting.ts"`, `it("greets", () => { expect(greeting).toBe("${expected}") })`, "```"].join("\n")
  }, { tsconfig, compiler, vitest, packages: { vitest: join(repositoryRoot, "node_modules/vitest") } })

describe("the check of a document", () => {
  it("accepts programs that import each other by the name in their first line, and print what it says", () => {
    expect(check(...greeting, ...program, "This prints:", "```text", "Hello", "```")).toEqual({ compiled: 2, ran: 1, tested: 0, problems: [] })
  })

  it.each([
    ["has an error of types", ["```ts", "export const size: number = \"1\"", "```"], "docs/page.md:2:14: error TS2322"],
    ["uses a name that nothing declares", ["Text", "```ts", "console.log(1)", "serve(route)", "```"], "docs/page.md:4:1: error TS2304: Cannot find name 'serve'"],
    ["uses a name of another block without an import", [...greeting, "```ts", "console.log(greeting)", "```"], "docs/page.md:6:13: error TS2304: Cannot find name 'greeting'"],
    ["imports a file that no block is", program, "docs/page.md:2:26: error TS2307"],
    ["has the name of another one", [...greeting, ...greeting], "docs/page.md:5: Another block is greeting.ts too"],
    ["fails when it runs", ["```ts", "throw new Error(\"No\")", "```", "This prints:", "```text", "```"], "docs/page.md:1: The program fails"],
    ["has the name of another one in capitals", [...greeting, "```ts", "// Greeting.ts", "```"], "docs/page.md:5: Another block is Greeting.ts too"],
    ["has a name that the check uses", ["```ts", "// line-3.ts", "```"], "docs/page.md:1: This check uses line-3.ts"],
    ["imports one that the reader cannot see", ["<!--", ...greeting, "-->", ...program], "docs/page.md:8:26: error TS2307"],
    ["turns off the compiler", ["```ts", "// @ts-nocheck", "serve(route)", "```"], "docs/page.md:1: The block turns off the compiler"],
    ["hides an error from the compiler", ["```ts", "// @ts-expect-error", "serve(route)", "```"], "docs/page.md:1: The block turns off the compiler"],
    ["declares a name for the others", ["```ts", "export {}", "declare global { var route: string }", "```"], "docs/page.md:1: The block declares names for other blocks"],
    ["has no language", ["```", "serve(route)", "```"], "docs/page.md:1: The language \"\" is not one of"],
    ["is TypeScript in a block of text", ["```text", "const server = serve(route)", "```"], "docs/page.md:1: This looks like TypeScript"],
    ["is part of a list", ["- ```ts", "  serve(route)", "  ```"], "docs/page.md: The block at line 1 is not at the start of its line"],
    ["is TypeScript under another name", ["```typescript", "serve(route)", "```"], "docs/page.md:1: The language \"typescript\" is not one of"]
  ])("rejects a block that %s", (_, lines, problem) => {
    expect(check(...lines).problems.join("\n")).toContain(problem)
  })

  it("accepts commands, requests and comments that only look like something else", () => {
    expect(check(
      "```sh", "function deploy {", "}", "```",
      "```ts", "// Do not declare global state.", "```",
      "```graphql", "# The client sends:", "{ user }", "```"
    ).problems).toEqual([])
  })

  it("rejects a result that the program does not print", () => {
    expect(check(...greeting, ...program, "This prints:", "```text", "Goodbye", "```").problems).toEqual([
      "docs/page.md:10: The program prints something else\n  actual:   Hello\n  expected: Goodbye"
    ])
  })

  it("runs the file that a command names, and compares what comes after the command", () => {
    const page = ["```ts", "// main.ts", "console.log(1)", "```", ...greeting, "```sh", "node main.ts", "```", "This prints:", "```text"]

    expect(check(...page, "1", "```")).toEqual({ compiled: 2, ran: 1, tested: 0, problems: [] })
    expect(check(...page, "2", "```").problems).toEqual(["docs/page.md:13: The program prints something else\n  actual:   1\n  expected: 2"])
  })

  it("rejects a result that it would not compare", () => {
    expect(check(...greeting, ...program, "The result:", "```json", "1", "```").problems).toEqual([
      "docs/page.md:10: Nothing checks this result. Write \"This prints:\" right before it"
    ])
    expect(check(...greeting, ...program, "This prints:", "```text", "Hello", "```", "And:", "```text", "1", "```").problems).toEqual([
      "docs/page.md:14: Nothing checks this result. Write \"This prints:\" right before it"
    ])
    expect(check("```ts", "// main.ts", "```", "Request:", "```graphql", "{ a }", "```", "# Next", "```ts", "```", "```graphql", "type A { a: ID }", "```").problems).toEqual([
      "docs/page.md:11: Nothing checks this result. Write \"This prints:\" right before it"
    ])
    expect(check(...greeting, ...program, "```sh", "node --no-warnings main.ts", "```", "```text", "1", "```").problems).toEqual([
      "docs/page.md:12: Nothing checks this result. Write \"This prints:\" right before it"
    ])
    expect(check("```ts", "// main.ts", "console.log(1)", "```", "This prints:", "```text", "2", "```", "```sh", "node main.ts", "```", "This prints:", "```text", "1", "```").problems).toEqual([
      "docs/page.md:13: The program has another output before this one",
      "docs/page.md:6: The program prints something else\n  actual:   1\n  expected: 2"
    ])
    expect(check("This prints:", ...greeting).problems).toEqual([
      "docs/page.md:2: \"This prints:\" is for the output of a program, and this is TypeScript"
    ])
    expect(check("```sh", "ls", "```", "This prints:", "```text", "a", "```").problems).toEqual([
      "docs/page.md:5: \"This prints:\" does not follow a program"
    ])
  })

  it("keeps the files of two documents apart", () => {
    const { problems } = checkDocuments({ "a.md": greeting.join("\n"), "b.md": program.join("\n") }, { tsconfig, compiler, vitest, packages: {} })
    expect(problems.join("\n")).toContain("b.md:2:26: error TS2307")
  })

  describe("with others that build the same application", () => {
    const link = "[greeting.ts](first.md#greeting)"
    it("accepts a file of a page that it links to", () => {
      expect(checkPages(greeting, [link, ...program, "This prints:", "```text", "Hello", "```"])).toEqual({ compiled: 2, ran: 1, tested: 0, problems: [] })
    })

    it("rejects a file of a page that it does not link to", () => {
      expect(checkPages(greeting, program).problems).toEqual(["docs/second.md:1: The reader cannot find greeting.ts. Link to docs/first.md, which shows it"])
    })

    it("rejects a file that another page has too", () => {
      expect(checkPages(greeting, greeting).problems).toEqual(["docs/second.md:1: A block of docs/first.md is greeting.ts too"])
      const capitals = greeting.map((line) => line.replace("greeting.ts", "Greeting.ts"))
      expect(checkPages(greeting, capitals).problems).toContain("docs/second.md:1: A block of docs/first.md is Greeting.ts too")
    })

    it("gives the place of an error in its own page", () => {
      expect(checkPages(greeting, ["Text", "```ts", "serve(route)", "```"]).problems.join("\n")).toContain("docs/second.md:3:1: error TS2304: Cannot find name 'serve'")
    })
  })

  it("runs the tests in it", { timeout: 60_000 }, () => {
    expect(checkTest("Hello")).toEqual({ compiled: 2, ran: 0, tested: 1, problems: [] })
    const failed = checkTest("Goodbye").problems.join("\n")
    expect(failed).toContain("docs/page.md: A test fails")
    expect(failed).toContain("expected 'Hello' to be 'Goodbye'")
  })

  it.each(["// greeting.test.ts ", "// greeting.spec.ts", "// Greets someone"])("rejects a test that nothing runs, with the first line %j", (line) => {
    expect(check("```ts", line, `import { it } from "vitest"`, "```").problems)
      .toContain("docs/page.md:1: Nothing runs this test. Write a name such as `// schema.test.ts` in its first line")
  })

  it("needs the configuration that the reader gets", () => {
    expect(readTsconfig("```json\n{}\n```\n```json\n{ \"compilerOptions\": {} }\n```\n")).toBe("{ \"compilerOptions\": {} }\n")
    expect(() => readTsconfig("```json\n{}\n```\n")).toThrow("The README has no tsconfig.json")
  })
})

describe("the links of a document", () => {
  const files = ["docs/page.md", "docs/other.md", "library/README.md", "src"]
  const checkPage = (text: string, document = "docs/page.md") =>
    checkLinks({ "docs/other.md": "# Other\n\n## `@defer` and more", [document]: text }, {
      exists: (path) => files.includes(path),
      shownElsewhere: ["library/README.md"]
    })
  const address = "https://github.com/nkootstra/effect-graphql/blob/main"

  it("are the ones that the reader sees", () => {
    expect(readLinks("docs/page.md", ["[a](other.md) [`b`](#b)", "`[c](no.md)` <a href=\"../src\">", "[d]: other.md#d", "```sh", "[e](no.md)", "```", "[f](https://example.com/no.md)", `[g](${address}/src)`, `<${address}/docs/other.md>`].join("\n")))
      .toMatchObject([
        { line: 1, file: "docs/other.md", anchor: undefined },
        { line: 1, file: "docs/page.md", anchor: "b" },
        { line: 2, file: "src" },
        { line: 3, file: "docs/other.md", anchor: "d" },
        { line: 8, file: "src", isAbsolute: true },
        { line: 9, file: "docs/other.md", isAbsolute: true }
      ])
  })

  it("find a heading by the name that GitHub gives it", () => {
    expect([...readAnchors("# What's `a.b()`?\n## Same\n### Same\n```sh\n# no\n```\n## [Link](x.md) two-three_four\n")]).toEqual(["whats-ab", "same", "same-1", "link-two-three_four"])
  })

  it("are accepted when there is such a file and such a heading", () => {
    expect(checkPage("# Page\n[a](#page) [b](other.md#defer-and-more) [c](../src) [d](https://example.com)")).toEqual([])
    expect(checkPage(`# Page\n[a](#page) [b](${address}/docs/other.md#other)`, "library/README.md")).toEqual([])
  })

  it.each([
    ["a file that does not exist", "[a](no.md)", "docs/page.md:1: The repository has no such file: no.md"],
    ["a file on GitHub that does not exist", `[a](${address}/no.md)`, `docs/page.md:1: The repository has no such file: ${address}/no.md`],
    ["a heading that does not exist", "Text\n[a](other.md#no)", "docs/page.md:2: The document has no such heading: other.md#no"],
    ["a heading that the same page does not have", "[a](#no)", "docs/page.md:1: The document has no such heading: #no"],
    ["a heading of a file that is not checked", "[a](../src#no)", "docs/page.md:1: Nothing checks the headings of this file: ../src#no"]
  ])("are rejected for %s", (_, text, problem) => {
    expect(checkPage(text)).toEqual([problem])
  })

  it("are left alone in a document with a block that does not end, which the check of the blocks reports", () => {
    expect(checkPage("[a](no.md)\n```sh")).toEqual([])
    expect(check("[a](no.md)", "```sh").problems).toEqual(["docs/page.md: The block at line 2 does not end"])
  })

  it("need the whole address in a document that npm also shows", () => {
    expect(checkPage("[a](../docs/other.md)", "library/README.md")).toEqual(["library/README.md:1: This link needs the whole address on GitHub: ../docs/other.md"])
  })
})

describe("check-docs", () => {
  it("accepts the documents, and finds each fault in the README of the library", { timeout: 120_000 }, () => {
    const root = copyRepository()
    git(root, "init", "--quiet")
    const build = run(root, process.execPath, [compiler, "-p", "packages/graphql/tsconfig.build.json"])
    expect(build.stdout).toBe("")
    const path = join(root, "packages/graphql/README.md")
    const readme = readFileSync(path, "utf8")
    const checkWith = (...changes: ReadonlyArray<readonly [string, string]>) => {
      writeFileSync(path, changes.reduce((text, [from, to]) => {
        expect(text).toContain(from)
        return text.replace(from, to)
      }, readme))
      return run(root, process.execPath, ["scripts/check-docs.ts"])
    }

    const accepted = checkWith()
    expect(accepted.stderr).toBe("")
    expect(accepted.stdout).toMatch(/^PASS \d+ blocks compile/)
    expect(accepted.status).toBe(0)

    const wrong = checkWith(["HttpRouter.serve(route)", "HttpRouter.serve(GraphQL)"], [`{"data":{"user":{"name":"Ada"}}}`, `{"data":{"user":{"name":"Bob"}}}`], ["docs/schema.md)", "docs/scheme.md)"], ["docs/errors.md)", "packages/graphql/dist/index.js)"])
    expect(wrong.stderr).toMatch(/packages\/graphql\/README\.md:\d+:\d+: error TS2304: Cannot find name 'GraphQL'/)
    expect(wrong.stderr).toContain("The program prints something else")
    expect(wrong.stderr).toMatch(/packages\/graphql\/README\.md:\d+: The repository has no such file: .*docs\/scheme\.md/)
    // The build made this file, and GitHub does not have it.
    expect(wrong.stderr).toMatch(/The repository has no such file: .*dist\/index\.js/)
    expect(wrong.status).toBe(1)

    // The types are the ones of the build, and not of the source.
    writeFileSync(join(root, "packages/graphql/dist/Schema.d.ts"), "export {}\n")
    const untyped = checkWith()
    expect(untyped.stderr).toMatch(/dist\/index\.d\.ts.* error TS2305: .* no exported member 'compile'/)
    expect(untyped.status).toBe(1)
  })
})
