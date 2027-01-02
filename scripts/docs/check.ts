import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Block, readBlocks } from "./blocks.ts"
import { readLinks } from "./links.ts"

/** The blocks that this check knows. It compiles `ts` only, so a block with another name for TypeScript would be skipped. */
const languages = ["ts", "sh", "json", "graphql", "text"]

/** The text right before the output of a program. */
export const printsText = "This prints:"

const looksLikeTypeScript = /^\s*(?:import\s.*\sfrom\s*["']|(?:export\s+)?(?:const|let|class|function)\s+[\w{[]|(?:await|yield\*)\s)/m

/** The file that the reader runs with a command, such as `main.ts` for `node main.ts`. */
const fileToRun = ({ language, text }: Block): string | undefined =>
  language === "sh" ? /^(?:\$ )?(?:node|npx tsx|tsx)(?: -\S+)* (?:\.\/)?(\S+\.ts)\s*$/m.exec(text)?.[1] : undefined

/** The program whose output comes next: the block before, or the one that the command before runs. */
const programBefore = (previous: Block | undefined): Block | undefined => {
  if (previous === undefined || previous.language === "ts") return previous
  const file = fileToRun(previous)
  if (file === undefined) return undefined
  for (let block = previous.previous; block !== undefined; block = block.previous) if (block.file === file) return block
  return undefined
}

/** A block of GraphQL is an example for the reader when it is a request, and can be what `toSDL` prints when it is a schema. */
const isRequest = ({ language, text }: Block): boolean => language === "graphql" && /^(?:\s|#.*\n)*(?:\{|query\b|mutation\b|subscription\b|fragment\b)/.test(text)

interface Program {
  readonly document: string
  readonly block: Block
  /** What the document says that the program prints. */
  readonly output: Block | undefined
}

/** The programs of one document, or what keeps them from being checked. */
const readPrograms = (document: string, markdown: string): { readonly programs: ReadonlyArray<Program>; readonly problems: ReadonlyArray<string> } => {
  const problems: Array<string> = []
  let blocks: ReadonlyArray<Block>
  try {
    blocks = readBlocks(markdown)
  } catch (error) {
    return { programs: [], problems: [`${document}: ${error instanceof Error ? error.message : String(error)}`] }
  }
  const report = (block: Block, problem: string) => problems.push(`${document}:${block.line}: ${problem}`)
  const outputs = new Map<Block, Block>()
  const files = new Set<string>()
  for (const block of blocks) {
    const { file, introduction, language, previous } = block
    if (!languages.includes(language)) report(block, `The language ${JSON.stringify(language)} is not one of ${languages.join(", ")}`)
    if (language === "ts") {
      if (introduction === printsText) report(block, `"${printsText}" is for the output of a program, and this is TypeScript`)
      // Some file systems cannot tell two names apart that differ in capitals only.
      const name = file?.toLowerCase()
      if (name !== undefined && files.has(name)) report(block, `Another block is ${file} too`)
      if (name !== undefined) files.add(name)
      if (name !== undefined && /^line-\d+\.ts$/.test(name)) report(block, `This check uses ${file} for a block without a name`)
      if (file?.endsWith(".test.ts") !== true && /\bfrom\s*["'](?:vitest|@effect\/vitest)["']/.test(block.text)) {
        report(block, "Nothing runs this test. Write a name such as `// schema.test.ts` in its first line")
      }
      if (/@ts-(?:nocheck|ignore|expect-error)\b/.test(block.text)) report(block, "The block turns off the compiler")
      if (/^[^/\n]*\bdeclare\s+global\s*\{/m.test(block.text)) report(block, "The block declares names for other blocks, which then do not have to import them")
    } else if (introduction === printsText) {
      const program = programBefore(previous)
      if (program !== undefined && outputs.has(program)) report(block, "The program has another output before this one")
      else if (program !== undefined) outputs.set(program, block)
      else report(block, `"${printsText}" does not follow a program`)
    } else if (language !== "sh" && looksLikeTypeScript.test(block.text)) {
      report(block, "This looks like TypeScript, and only a `ts` block is compiled")
    } else if (language !== "sh" && !isRequest(block) && previous !== undefined &&
      (previous.language === "ts" || previous.introduction === printsText || fileToRun(previous) !== undefined)) {
      report(block, `Nothing checks this result. Write "${printsText}" right before it`)
    }
  }
  const programs = blocks.filter(({ language }) => language === "ts")
    .map((block) => ({ document, block, output: outputs.get(block) }))
  return { programs, problems }
}

/** The files that a block imports from the directory that it is in. */
const importsOf = ({ text }: Block): ReadonlyArray<string> => [...text.matchAll(/\b(?:from|import)\s*\(?\s*["']\.\/([^"']+)["']/g)].map(([, file = ""]) => file)

/** What keeps the documents that build one application from sharing their files. */
const checkShared = (programs: ReadonlyArray<Program>, documents: Readonly<Record<string, string>>): ReadonlyArray<string> => {
  const problems: Array<string> = []
  const files = new Map<string, string>()
  for (const { block, document } of programs) {
    const name = block.file?.toLowerCase()
    if (name === undefined) continue
    const other = files.get(name)
    if (other !== undefined && other !== document) problems.push(`${document}:${block.line}: A block of ${other} is ${block.file} too`)
    files.set(name, document)
  }
  for (const { block, document } of programs) {
    for (const file of importsOf(block)) {
      const other = files.get(file.toLowerCase())
      if (other === undefined || other === document) continue
      if (!readLinks(document, documents[document] ?? "").some((link) => link.file === other)) {
        problems.push(`${document}:${block.line}: The reader cannot find ${file}. Link to ${other}, which shows it`)
      }
    }
  }
  return problems
}

/**
 * Compiles every TypeScript block of the documents, runs each one that is followed by its output, and runs the tests.
 *
 * A block is a module of its own. It can import another block only by the name that the reader sees in its first line,
 * so nothing that a block uses is hidden. That block is in the same document, or in one of `shared` that this one links to.
 */
export const checkDocuments = (
  documents: Readonly<Record<string, string>>,
  options: {
    /** The `tsconfig.json` that the reader is told to use. */
    readonly tsconfig: string
    /** The `tsc` to check with. */
    readonly compiler: string
    /** The command of Vitest, for the blocks with a name such as `schema.test.ts`. */
    readonly vitest: string
    /** The documents that build one application together, so that a block can import a named one of the others. */
    readonly shared?: ReadonlyArray<string>
    /** The packages that a block can import, and where they are. */
    readonly packages: Readonly<Record<string, string>>
  }
): { readonly compiled: number; readonly ran: number; readonly tested: number; readonly problems: ReadonlyArray<string> } => {
  const read = Object.entries(documents).map(([document, markdown]) => readPrograms(document, markdown))
  const isShared = (document: string) => options.shared?.includes(document) === true
  const programs = read.flatMap((document) => document.programs).map((program) => {
    const { block, document } = program
    // No block can have a name with this dot, so the blocks without a name keep apart too.
    const path = isShared(document)
      ? `shared/${block.file ?? `${document.replaceAll(/\W/g, "-")}.line-${block.line}.ts`}`
      : `${document}/${block.file ?? `line-${block.line}.ts`}`
    return { ...program, path }
  })
  const problems = [
    ...read.flatMap((document) => document.problems),
    ...checkShared(programs.filter(({ document }) => isShared(document)), documents)
  ]
  // Without a file, the compiler only says that there is none.
  if (programs.length === 0) return { compiled: 0, ran: 0, tested: 0, problems }
  const tests = programs.filter(({ block }) => block.file?.endsWith(".test.ts"))
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "effect-graphql-docs-")))
  const run = (file: string, args: ReadonlyArray<string>) => {
    const { error, status, stderr, stdout } = spawnSync(process.execPath, [file, ...args], {
      cwd: directory,
      encoding: "utf8",
      maxBuffer: 100_000_000,
      timeout: 60_000
    })
    return { ok: error === undefined && status === 0, stdout, stderr: error === undefined ? stderr : `${error.message}\n${stderr}` }
  }
  try {
    for (const [name, target] of Object.entries(options.packages)) {
      mkdirSync(join(directory, "node_modules", name, ".."), { recursive: true })
      symlinkSync(target, join(directory, "node_modules", name), "junction")
    }
    writeFileSync(join(directory, "package.json"), `{ "private": true, "type": "module" }`)
    writeFileSync(join(directory, "tsconfig.json"), options.tsconfig)
    for (const { block, path } of programs) {
      mkdirSync(join(directory, path, ".."), { recursive: true })
      // The empty lines give each line the number that it has in the document.
      writeFileSync(join(directory, path), "\n".repeat(block.line) + block.text)
    }
    const compilation = run(options.compiler, ["--pretty", "false"])
    if (!compilation.ok) {
      const documentOf = new Map(programs.map(({ document, path }) => [path, document]))
      const inDocument = compilation.stdout.trim()
        .replace(/^(.+\.ts)\((\d+),(\d+)\)/gm, (_, path: string, line: string, column: string) => `${documentOf.get(path) ?? path}:${line}:${column}`)
      problems.push(`${inDocument}\n${compilation.stderr}`.trim())
    }
    for (const { block, document, output, path } of programs) {
      if (output === undefined) continue
      const { ok, stderr, stdout } = run(path, [])
      if (!ok) problems.push(`${document}:${block.line}: The program fails\n${stderr}`.trim())
      // A reader cannot see how many empty lines there are at the end.
      else if (stdout.trimEnd() !== output.text.trimEnd()) {
        problems.push(`${document}:${output.line}: The program prints something else\n  actual:   ${stdout.trimEnd()}\n  expected: ${output.text.trimEnd()}`)
      }
    }
    if (tests.length > 0) {
      const { ok, stderr, stdout } = run(options.vitest, ["run", "--no-color", "--reporter=dot"])
      if (!ok) problems.push(`${[...new Set(tests.map(({ document }) => document))].join(", ")}: A test fails\n${stdout}\n${stderr}`.trim())
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  return { compiled: programs.length, ran: programs.filter(({ output }) => output !== undefined).length, tested: tests.length, problems }
}

/** The `tsconfig.json` in the installation instructions of a README. */
export const readTsconfig = (readme: string): string => {
  const found = readBlocks(readme).find(({ language, text }) => language === "json" && text.includes(`"compilerOptions"`))
  if (found === undefined) throw new Error("The README has no tsconfig.json")
  return found.text
}
