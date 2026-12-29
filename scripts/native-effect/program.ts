import { existsSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import {
  isAsExpression,
  isAwaitExpression,
  isBindingElement,
  isCallOrNewExpression,
  isElementAccessExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportExpression,
  isImportTypeNode,
  isLiteralTypeNode,
  isModuleDeclaration,
  isObjectBindingPattern,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isPropertyDeclaration,
  isQualifiedName,
  isStringLiteral,
  isStringLiteralLikeNode,
  isShorthandPropertyAssignment,
  isTaggedTemplateExpression,
  isTypeNode,
  isVariableDeclaration,
  type Node,
  type ObjectBindingPattern,
  type SourceFile,
  SyntaxKind,
  type TypeNode
} from "typescript/ast"
import {
  API,
  type Checker,
  type CompilerOptions,
  ModuleKind,
  type Program,
  ScriptTarget,
  type Symbol as TsSymbol,
  SymbolFlags,
  type Type,
  TypeFlags,
  TypeFormatFlags
} from "typescript/sync"
import { isInside, packageOwner } from "./owner.ts"
import { replacedMembers, findEffectRule, forbiddenGlobals } from "./rules.ts"
import type { Violation } from "./violation.ts"

export interface ProgramInput {
  /** Every file to inspect. */
  readonly files: ReadonlyArray<string>
  /** Files a consumer can import. Import chains are reported from here. */
  readonly entryPoints: ReadonlyArray<string>
  /** The names each entry point must export, types included. */
  readonly publicApi?: ReadonlyMap<string, ReadonlyArray<string>>
  /** The directory that relative imports may not leave. */
  readonly root: string
}

interface ImportEdge {
  readonly from: string
  readonly specifier: string
  readonly location: string
}

const compilerOptions = {
  module: ModuleKind.NodeNext,
  target: ScriptTarget.ES2023,
  lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  types: [],
  strict: true,
  allowImportingTsExtensions: true,
  noEmit: true
} satisfies CompilerOptions

/**
 * Inspects library source, or the declarations built from it, with the type
 * checker. Names are judged by the symbol they resolve to, so import aliases,
 * destructuring and re-exports do not hide a forbidden call.
 */
export const inspectProgram = (input: ProgramInput): ReadonlyArray<Violation> => {
  const api = new API({ cwd: input.root })
  try {
    const snapshot = api.createSnapshot({
      createPrograms: [{ rootFiles: input.files, compilerOptions }]
    })
    const [program] = snapshot.operation.createdPrograms
    return new Inspection(program, program.getProject().checker, input).run()
  } finally {
    api.close()
  }
}

class Inspection {
  readonly violations: Array<Violation> = []
  readonly edges: Array<ImportEdge> = []
  readonly program: Program
  readonly checker: Checker
  readonly input: ProgramInput

  constructor(program: Program, checker: Checker, input: ProgramInput) {
    this.program = program
    this.checker = checker
    this.input = input
  }

  run(): ReadonlyArray<Violation> {
    for (const file of this.input.files) {
      const source = this.program.getSourceFile(file)
      if (source === undefined) throw new Error(`The compiler did not load ${file}`)
      this.inspectNodes(source)
      this.inspectReferences(source)
      this.inspectExports(file)
    }
    this.inspectImports()
    return this.violations
  }

  inspectNodes(source: SourceFile): void {
    const visit = (node: Node): void => {
      this.inspectNode(node, source)
      node.forEachChild(visit)
    }
    source.forEachChild(visit)
  }

  /** `/// <reference>` adds types or files that no import mentions. */
  inspectReferences(source: SourceFile): void {
    if (/^\s*\/\/\/\s*<reference\b/m.test(source.text)) {
      this.violations.push({
        check: "import-graph",
        location: this.name(source.fileName),
        message: "a reference directive adds a dependency that no import shows"
      })
    }
  }

  inspectNode(node: Node, source: SourceFile): void {
    const location = this.locate(node, source)
    const report = (check: Violation["check"], message: string) => this.violations.push({ check, location, message })

    if (isIdentifier(node)) this.inspectIdentifier(node, location)
    if (isElementAccessExpression(node)) this.inspectComputedAccess(node.expression, node.argumentExpression, location)
    if (isObjectBindingPattern(node)) this.inspectDestructuring(node, location)
    if (isTypeNode(node)) this.inspectType(node, report)
    if (isAwaitExpression(node) || node.kind === SyntaxKind.AwaitKeyword) report("runtime-ownership", "`await` leaves the Effect runtime")
    if (node.kind === SyntaxKind.AsyncKeyword) report("runtime-ownership", "an async function leaves the Effect runtime")
    if ((isCallOrNewExpression(node) || isTaggedTemplateExpression(node)) && !isImportExpression(node)) {
      const type = this.checker.getTypeAtLocation(node)
      if (isPromise(type)) report("runtime-ownership", "this call returns a Promise")
    }
    if (producesValue(node)) {
      const type = this.typeText(node)
      if (type === "any" && !isCastTo(node, /^unknown$/)) {
        report("public-types", "this value is `any`; decode it or write `as unknown`")
      } else if (type !== "any" && /\bany\b/.test(type) && this.usesBuiltIn(node) && !isCastTo(node, /^(Readonly)?Array<unknown>$/)) {
        report("public-types", `this built-in returns \`${type}\`; write its type arguments, or type its input`)
      }
    }
    if (isModuleDeclaration(node) && (isStringLiteral(node.name) || node.name.text === "global")) {
      report("public-types", "changes the types of other modules in every consumer")
    }
    if (isCallOrNewExpression(node) && isIdentifier(node.expression) && node.expression.text === "Date" && !node.arguments?.length) {
      report("runtime-ownership", "reading the current `Date` bypasses the Clock service")
    }
    this.collectImport(node, source, location)
  }

  typeText(node: Node): string {
    return this.checker.typeToString(this.checker.getTypeAtLocation(node), undefined, TypeFormatFlags.NoTruncation)
  }

  /**
   * Whether the node calls JavaScript itself, as in `new Map()` or `Object.entries(input)`.
   * Types of Effect also contain `any` in places that callers never see.
   */
  usesBuiltIn(node: Node): boolean {
    if (!isCallOrNewExpression(node)) return false
    // `new Map()` is empty, so a declared type fits it. A call returns values that may not.
    if (node.kind === SyntaxKind.NewExpression && isAnnotated(node.parent)) return false
    const callee = isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression
    return this.checker.getSymbolAtLocation(callee)?.declarations.some(({ path }) => libraryFile.test(path)) === true
  }

  /** Judges the resolved type, because `ReturnType<typeof f>` names neither `any` nor `Promise`. */
  inspectType(node: TypeNode, report: (check: Violation["check"], message: string) => void): void {
    const type = this.checker.getTypeFromTypeNode(node)
    if ((type.flags & TypeFlags.Any) !== 0) report("public-types", "`any` erases the errors and services of a caller")
    if (isPromise(type)) report("public-types", "a Promise hides the errors and services of an Effect")
  }

  inspectIdentifier(node: Node & { readonly text: string }, location: string): void {
    const symbol = this.resolve(
      // `{ Effect }` declares a property and reads a variable; the variable is what matters.
      isShorthandPropertyAssignment(node.parent)
        ? this.checker.getShorthandAssignmentValueSymbol(node.parent)
        : this.checker.getSymbolAtLocation(node)
    )
    // Effect's declarations need the DOM types, so host globals resolve here as well.
    const reason = forbiddenGlobals.get(node.text) ??
      (symbol?.declarations.some(({ path }) => /\/lib\.dom[\w.]*$/.test(path)) ? "host globals belong to the application" : undefined)
    // A symbol with a parent is a member such as `options.process`, not the global.
    // `Function` can also be the module of that name in Effect.
    const isGlobal = symbol === undefined || (symbol.getParent() === undefined && effectModuleOf(symbol) === undefined)
    if (reason !== undefined && isGlobal) {
      this.violations.push({ check: "runtime-ownership", location, message: `\`${node.text}\`: ${reason}` })
    }
    if (symbol === undefined) return
    const service = replacedMembers.get(`${symbol.getParent()?.name}.${symbol.name}`)
    if (service !== undefined && isForeign(symbol)) this.violations.push({ check: "runtime-ownership", location, message: service })
    this.inspectEffectSymbol(symbol, location)
    if (effectModuleOf(symbol) !== undefined && usesNamespaceAsValue(node)) {
      this.violations.push({
        check: "runtime-ownership",
        location,
        message: `\`${node.text}\` is an Effect module used as a value, which hides the functions it reaches`
      })
    }
  }

  /** `const { now } = Date` names only the new variable, so its members are looked up on the type. */
  inspectDestructuring(pattern: ObjectBindingPattern, location: string): void {
    if (!isVariableDeclaration(pattern.parent) || pattern.parent.initializer === undefined) return
    const owner = this.checker.getTypeAtLocation(pattern.parent.initializer).getSymbol()
    if (owner === undefined || !isForeign(owner)) return
    for (const { name, propertyName } of pattern.elements) {
      const member = propertyName ?? name
      const message = member !== undefined && isIdentifier(member) ? replacedMembers.get(`${owner.name}.${member.text}`) : undefined
      if (message !== undefined) this.violations.push({ check: "runtime-ownership", location, message })
    }
  }

  inspectEffectSymbol(symbol: TsSymbol, location: string): void {
    const parent = symbol.getParent()
    const module = parent === undefined ? undefined : effectModuleOf(parent)
    if (module === undefined) return
    const reason = findEffectRule(module, symbol.name)?.reason ?? this.asyncConversion(symbol)
    if (reason !== undefined) {
      this.violations.push({ check: "runtime-ownership", location, message: `${module}.${symbol.name} ${reason}` })
    }
  }

  /** A function of Effect with a Promise or async iterator in its signature crosses the runtime boundary. */
  asyncConversion(symbol: TsSymbol): string | undefined {
    if ((symbol.flags & (SymbolFlags.Function | SymbolFlags.Variable)) === 0) return undefined
    const signature = this.checker.typeToString(
      this.checker.getTypeOfSymbol(symbol),
      undefined,
      TypeFormatFlags.NoTruncation
    )
    return /\b(Promise|PromiseLike|AsyncIterable|AsyncIterator|AsyncGenerator|ReadableStream)</.test(signature)
      ? "converts between Effect and Promise-based code inside the library"
      : undefined
  }

  /** `Effect[name]` is judged by the literal type of `name`, and rejected when it has none. */
  inspectComputedAccess(target: Node, argument: Node, location: string): void {
    const namespace = this.resolve(this.checker.getTypeAtLocation(target).getSymbol())
    if (namespace === undefined || effectModuleOf(namespace) === undefined) return
    const names = literalNames(this.checker.getTypeAtLocation(argument))
    if (names === undefined) {
      this.violations.push({
        check: "runtime-ownership",
        location,
        message: "computed access to an Effect module must use a literal name"
      })
      return
    }
    for (const exported of this.checker.getExportsOfModule(namespace)) {
      const symbol = this.resolve(exported)
      if (symbol !== undefined && names.includes(exported.name)) this.inspectEffectSymbol(symbol, location)
    }
  }

  /** Star re-exports name nothing in the syntax tree, so the resolved exports are checked as well. */
  inspectExports(file: string): void {
    const module = this.checker.getSymbolOfSourceFile(file)
    if (module === undefined) return
    const location = `${this.name(file)} exports`
    const exports = this.checker.getExportsOfModule(module)
    const names = exports.map(({ name }) => name).toSorted().join(", ")
    const isPublic = this.input.publicApi !== undefined && this.input.entryPoints.includes(file)
    const expected = this.input.publicApi?.get(file)?.toSorted().join(", ")
    if (isPublic && names !== expected) {
      this.violations.push({
        check: "public-types",
        location,
        message: `the public API is \`${names}\`, but it is declared as \`${expected ?? "not public"}\``
      })
    }
    for (const exported of exports) {
      const symbol = this.resolve(exported)
      if (symbol === undefined) continue
      this.inspectEffectSymbol(symbol, `${location} ${exported.name}`)
      if (effectModuleOf(symbol) === undefined) continue
      for (const member of this.checker.getExportsOfModule(symbol)) {
        const target = this.resolve(member)
        if (target !== undefined) this.inspectEffectSymbol(target, `${location} ${exported.name}.${member.name}`)
      }
    }
  }

  collectImport(node: Node, source: SourceFile, location: string): void {
    const add = (specifier: string) => this.edges.push({ from: source.fileName, specifier, location })
    if ((isImportDeclaration(node) || isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
      if (isStringLiteralLikeNode(node.moduleSpecifier)) add(node.moduleSpecifier.text)
    } else if (isImportTypeNode(node)) {
      if (isLiteralTypeNode(node.argument) && isStringLiteralLikeNode(node.argument.literal)) {
        add(node.argument.literal.text)
      }
    } else if (isExternalModuleReference(node) && isStringLiteralLikeNode(node.expression)) {
      add(node.expression.text)
    } else if (isCallOrNewExpression(node) && isImportExpression(node.expression)) {
      const [argument] = node.arguments ?? []
      if (argument !== undefined && isStringLiteralLikeNode(argument)) add(argument.text)
      else this.violations.push({ check: "import-graph", location, message: "a dynamic import needs a literal name" })
    }
  }

  inspectImports(): void {
    const chains = this.chainsFromEntryPoints()
    for (const { from, specifier, location } of this.edges) {
      const chain = [...(chains.get(from) ?? [from])].map((file) => this.name(file)).join(" -> ")
      const report = (message: string) =>
        this.violations.push({ check: "import-graph", location, message: `${message}: ${chain} -> ${specifier}` })
      if (specifier.startsWith(".")) {
        const target = resolve(dirname(from), specifier)
        if (!isInside(this.input.root, target)) report("a relative import leaves the library")
        else if (resolveInput(target) === undefined) report("a relative import does not exist")
      } else if (/^effect\/(.+\/)?testing(\/|$)/.test(specifier)) {
        report("test modules of Effect cannot be part of the library")
      } else if (specifier !== "effect" && !specifier.startsWith("effect/")) {
        report("only `effect` may be imported by the library")
      }
    }
  }

  chainsFromEntryPoints(): ReadonlyMap<string, ReadonlyArray<string>> {
    const chains = new Map<string, ReadonlyArray<string>>(this.input.entryPoints.map((file) => [file, [file]]))
    for (const [file, chain] of chains) {
      for (const { from, specifier } of this.edges) {
        if (from !== file || !specifier.startsWith(".")) continue
        const target = resolveInput(resolve(dirname(from), specifier))
        if (target !== undefined && !chains.has(target)) chains.set(target, [...chain, target])
      }
    }
    return chains
  }

  resolve(symbol: TsSymbol | undefined): TsSymbol | undefined {
    return symbol !== undefined && (symbol.flags & SymbolFlags.Alias) !== 0
      ? this.checker.getAliasedSymbol(symbol)
      : symbol
  }

  locate(node: Node, source: SourceFile): string {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
    return `${this.name(source.fileName)}:${line + 1}`
  }

  name(file: string): string {
    return relative(dirname(this.input.root), file)
  }
}

/** The path of an Effect module below its build output, such as `Effect` or `http/HttpRouter`. */
const effectModuleOf = (symbol: TsSymbol): string | undefined => {
  if ((symbol.flags & SymbolFlags.ValueModule) === 0) return undefined
  const file = symbol.name.replace(/^"|"$/g, "")
  const owner = packageOwner(file)
  return owner?.name === "effect" ? relative(owner.root, file).replace(/^dist\//, "") : undefined
}

/** Whether JavaScript or Effect declares the symbol, and not the library. */
const isForeign = (symbol: TsSymbol): boolean =>
  symbol.declarations.some(({ path }) => libraryFile.test(path) || path.includes("/effect/dist/"))

/** A declaration file of JavaScript itself. */
const libraryFile = /\/lib\.[\w.]+$/

const isCastTo = ({ parent }: Node, type: RegExp): boolean => isAsExpression(parent) && type.test(parent.type.getText())

const isAnnotated = (node: Node): boolean =>
  (isVariableDeclaration(node) || isPropertyDeclaration(node) || isParameterDeclaration(node)) && node.type !== undefined

/** The places where a value of a dependency or of `any[]` can enter the code without an annotation. */
const producesValue = (node: Node): boolean =>
  isElementAccessExpression(node) ||
  isPropertyAccessExpression(node) ||
  isTaggedTemplateExpression(node) ||
  (isCallOrNewExpression(node) && !isImportExpression(node)) ||
  // A pattern such as `{ id }` has no type of its own; the names in it do.
  ((isVariableDeclaration(node) || isBindingElement(node) || isParameterDeclaration(node)) && node.name?.kind === SyntaxKind.Identifier)

const isPromise = (type: Type | undefined): boolean => /^Promise(Like)?$/.test(type?.getSymbol()?.name ?? "")

const literalNames = (type: Type): ReadonlyArray<string> | undefined => {
  if (type.isUnionType()) {
    const names = type.getTypes().map(literalNames)
    return names.every((name) => name !== undefined) ? names.flat() : undefined
  }
  return (type.flags & TypeFlags.StringLiteral) !== 0 && type.isStringLiteralType() ? [type.value] : undefined
}

const usesNamespaceAsValue = (node: Node): boolean => {
  const { parent } = node
  if (isPropertyAccessExpression(parent)) return parent.name === node ? usesNamespaceAsValue(parent) : false
  if (isElementAccessExpression(parent)) return parent.expression !== node
  if (isQualifiedName(parent)) return false
  return !declaresOrExportsName(parent)
}

const declaresOrExportsName = (parent: Node): boolean =>
  parent.kind === SyntaxKind.NamespaceImport ||
  parent.kind === SyntaxKind.NamespaceExport ||
  parent.kind === SyntaxKind.ImportSpecifier ||
  parent.kind === SyntaxKind.ExportSpecifier ||
  parent.kind === SyntaxKind.ImportClause

/** Built files import `./x.js`; the inspected file is `./x.ts` or `./x.d.ts`. */
const resolveInput = (target: string): string | undefined =>
  [target, target.replace(/\.js$/, ".ts"), target.replace(/\.[jt]s$/, ".d.ts")].find((file) => existsSync(file))
