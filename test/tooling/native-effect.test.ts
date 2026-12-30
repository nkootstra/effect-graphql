import { cpSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { inspectManifest } from "../../scripts/native-effect/manifest.ts"
import { inspectModules } from "../../scripts/native-effect/modules.ts"
import { inspectProgram } from "../../scripts/native-effect/program.ts"
import { effectRules } from "../../scripts/native-effect/rules.ts"
import { formatViolation } from "../../scripts/native-effect/violation.ts"
import { repositoryRoot, temporaryDirectory, writeFiles } from "./support.ts"

const libraryName = "@nkootstra/effect-graphql"
const lockfile = join(repositoryRoot, "pnpm-lock.yaml")

/** A library outside the repository that resolves the repository's Effect. */
const library = (files: Readonly<Record<string, string>>, manifest: Readonly<Record<string, unknown>> = {}): string => {
  const root = temporaryDirectory()
  writeFiles(root, {
    ...files,
    "package.json": JSON.stringify({
      name: libraryName,
      type: "module",
      peerDependencies: { effect: "^4.2.2" },
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
      ...manifest
    })
  })
  symlinkSync(join(repositoryRoot, "packages/graphql/node_modules"), join(root, "node_modules"))
  return root
}

const inspectSource = (files: Readonly<Record<string, string>>): ReadonlyArray<string> => {
  const root = library(files)
  const paths = Object.keys(files).filter((path) => path.startsWith("src/")).map((path) => join(root, path))
  return inspectProgram({ files: paths, entryPoints: [join(root, "src/index.ts")], root: join(root, "src") })
    .map(formatViolation)
}
const inspectIndex = (source: string) => inspectSource({ "src/index.ts": source })

describe("source inspection", () => {
  it("accepts Effect composition, and names that only look forbidden", () => {
    expect(inspectSource({
      "src/index.ts": `import { Array as Arr, ConfigProvider, Effect, Function, Stream } from "effect"
import * as Fiber from "effect/Fiber"
import * as Fx from "effect"
export const two = Fx.Effect.succeed(2)
import { runSync } from "./internal/plan.ts"
export const total = Effect.gen(function*() {
  const fiber = yield* Effect.forkChild(Stream.runCollect(Stream.make(1, 2)))
  return runSync(yield* Fiber.join(fiber))
})
export const pair = Effect.gen(function*() {
  const [first, { length, ...rest }] = yield* Effect.all([Effect.succeed(1), Effect.succeed({ length: 2, unit: "m" })])
  return [first, length, rest.unit].map((value) => String(value))
})
export interface Options { readonly process: string }
export const options: Options = { process: "batch" }
export const name = options.process
export const raw = JSON.parse("1") as unknown
export const epoch = new Date(0)
export const first = (value: unknown): unknown => Arr.isArray(value) ? value[0] : undefined
export const settings = ConfigProvider.fromEnvRecord({})
export const add = Function.dual<(n: number) => (self: number) => number, (self: number, n: number) => number>(2, (self, n) => self + n)
export interface Reference { readonly defaultValue: unknown }
export const initial = (reference: Reference): unknown => reference.defaultValue
export const both = (reference: Reference): unknown => { const { defaultValue } = reference; return defaultValue }
export const seen: Map<string, number> = new Map()
export const names = new Set(["a"])
export class Entries<K, V> { readonly all: Map<K, V> = new Map() }
export const pairs = (input: Readonly<Record<string, number>>) => new Map(Object.entries(input).map(([key, value]) => [key, value] as const))
export const values = (input: object) => Object.values(input) as ReadonlyArray<unknown>
`,
      "src/internal/plan.ts": `export const runSync = (values: ReadonlyArray<number>): number => values.length\n`
    })).toEqual([])
  })

  it.each([
    ["a renamed import", `import { runPromise as go } from "effect/Effect"\nexport const start = go`, "Effect.runPromise"],
    ["a renamed module", `import { Effect as Fx } from "effect"\nexport const start = Fx.runFork`, "Effect.runFork"],
    ["destructuring", `import * as Fx from "effect/Effect"\nconst { runSync: go } = Fx\nexport const start = go`, "Effect.runSync"],
    ["a string key", `import { Effect } from "effect"\nexport const start = Effect["runSyncExit"]`, "Effect.runSyncExit"],
    ["a constant key", `import { Effect } from "effect"\nconst key = "runCallback"\nexport const start = Effect[key]`, "Effect.runCallback"],
    ["a computed key", `import { Effect } from "effect"\nexport const start = (key: keyof typeof Effect) => Effect[key]`, "Effect.runFork"],
    ["an unknown key", `import { Effect } from "effect"\ndeclare const key: string\nexport const start = Effect[key]`, "computed access"],
    ["a namespace passed on", `import { Effect } from "effect"\nexport const all = Object.values(Effect)`, "used as a value"],
    ["a shorthand property", `import { Effect } from "effect"\nconst { Effect: { runSync: go } } = { Effect }\nexport const start = go`, "used as a value"],
    ["an ownerless scope", `import { Effect, Scope } from "effect"\nexport const f = Effect.forkIn(Effect.never, Scope.makeUnsafe())`, "Scope.makeUnsafe"],
    ["a scope that nobody closes", `import { Effect, Scope } from "effect"\nexport const f = Effect.flatMap(Scope.make(), (scope) => Effect.forkIn(Effect.never, scope))`, "Scope.make creates a scope"],
    ["an atom registry", `import { AtomRegistry } from "effect/reactivity"\nexport const f = AtomRegistry.make`, "AtomRegistry.make starts a runtime"],
    ["the current fiber", `import { Fiber } from "effect"\nexport const f = Fiber.getCurrent`, "Fiber.getCurrent reads"],
    ["an untyped context", `import { Context } from "effect"\nexport const f = Context.makeUnsafe<string>`, "Context.makeUnsafe hides"],
    ["the default services", `import { Clock, Context } from "effect"\nexport const f = () => Context.get(Context.empty(), Clock.Clock)`, "Context.empty drops"],
    ["an unchecked service", `import { Clock, Context, Effect } from "effect"\nexport const f = Effect.map(Effect.context<never>(), (context) => Context.getUnsafe(context, Clock.Clock))`, "Context.getUnsafe hides"],
    ["a throwing decoder", `import { Schema } from "effect"\nexport const f = Schema.decodeUnknownSync(Schema.String)`, "Schema.decodeUnknownSync"],
    ["a decoder that returns an Exit", `import { Schema } from "effect"\nexport const f = Schema.decodeUnknownExit(Schema.String)`, "Schema.decodeUnknownExit runs an Effect apart"],
    ["a named re-export", `export { runFork as launch } from "effect/Effect"`, "Effect.runFork"],
    ["a star re-export", `export * from "effect/Effect"`, "index.ts exports runPromise: Effect.runPromise"],
    ["a namespace re-export", `export * as Fx from "effect/Effect"`, "Effect.runPromise"],
    ["a managed runtime", `import { ManagedRuntime } from "effect"\nexport const make = ManagedRuntime.make`, "ManagedRuntime.make"],
    ["a runtime instance", `import type { ManagedRuntime } from "effect"\nexport const f = (runtime: ManagedRuntime.ManagedRuntime<never, never>) => runtime`, "ManagedRuntime.ManagedRuntime"],
    ["an unsafe clock", `import { DateTime } from "effect"\nexport const f = () => DateTime.nowUnsafe()`, "DateTime.nowUnsafe"],
    ["an unsafe expiry check", `import { DateTime } from "effect"\nexport const f = DateTime.isPastUnsafe`, "DateTime.isPastUnsafe"],
    ["the host environment", `import { ConfigProvider } from "effect"\nexport const f = ConfigProvider.fromEnv`, "ConfigProvider.fromEnv"],
    ["a detached fiber", `import { Effect } from "effect"\nexport const f = Effect.forkDetach(Effect.void)`, "Effect.forkDetach"],
    ["an HTTP handler", `import { HttpRouter } from "effect/http"\nexport const f = HttpRouter.toWebHandler`, "HttpRouter.toWebHandler"],
    ["an async iterable", `import { Stream } from "effect"\nexport const f = Stream.toAsyncIterable`, "Stream.toAsyncIterable"],
    ["a web stream", `import { Stream } from "effect"\nexport const f = Stream.toReadableStream`, "Stream.toReadableStream"],
    ["a wrapped async iterable", `import { Stream } from "effect"\nexport const f = Stream.fromAsyncIterable`, "Stream.fromAsyncIterable"],
    ["a wrapped Promise", `import { Effect } from "effect"\nexport const f = Effect.tryPromise`, "Effect.tryPromise"]
  ])("rejects a runtime or Promise reached through %s", (_name, source, message) => {
    expect(inspectIndex(source).join("\n")).toContain(message)
  })

  it.each([
    ["an async function", "export const f = async () => 1", "an async function"],
    ["await", "export const f = async (x: { readonly then: never }) => { await x }", "`await`"],
    ["the Promise global", "export const f = Promise.resolve(1)", "`Promise`"],
    ["a Promise in a type", "export type F = () => Promise<number>", "`Promise`"],
    ["an API that returns a Promise", `import { Schema } from "effect"\nexport const f = (u: unknown) => Schema.decodeUnknownPromise(Schema.String)(u)`, "returns a Promise"],
    ["a timer", "export const f = () => setTimeout(() => {}, 1)", "`setTimeout`"],
    ["globalThis", "export const f = globalThis", "`globalThis`"],
    ["a microtask", "export const f = () => queueMicrotask(() => {})", "`queueMicrotask`"],
    ["for await", "declare const xs: ReadonlyArray<number>\nfor await (const x of xs) void x\nexport {}", "`await`"],
    ["the system clock", "export const f = () => Date.now()", "bypasses the Clock"],
    ["a collection without types", "export const f = (): ReadonlyMap<number, string> => { const cache = new Map(); cache.set(1, 42); return cache }", "returns `Map<any, any>`"],
    ["a change to global types", "declare global { interface GraphQLContext { readonly userId: string } }\nexport {}", "changes the types of other modules"],
    ["a change to a module", `declare module "effect" { interface Extra { readonly userId: string } }\nexport {}`, "changes the types of other modules"],
    ["a destructured clock", "const { now } = Date\nexport const f = now", "bypasses the Clock"],
    ["a destructured and renamed guard", "const { isArray: check } = Array\nexport const f = check", "narrows to `any[]`"],
    ["the current date", "export const f = () => new Date().toISOString()", "reading the current `Date`"],
    ["ambient randomness", "export const f = () => Math.random()", "bypasses the Random"],
    ["code from text", `export const f = Function("return 1")`, "`Function`"],
    ["a host global", `export const f = () => fetch("https://example.com")`, "host globals belong"],
    ["an HTTP adapter over web globals", `export const respond = (body: string) => new Response(body)`, "host globals belong"],
    ["a call that returns any", "export const count = (text: string): number => JSON.parse(text).count", "this value is `any`"],
    ["a cast that hides any", "export const read = (text: string) => JSON.parse(text) as string", "this value is `any`"],
    ["an item of any[]", "export const first = (value: unknown): number => Array.isArray(value) ? value[0] : 0", "this value is `any`"],
    ["a destructured any", "export const f = (value: unknown): number => { if (!Array.isArray(value)) return 0; const [first] = value; return first }", "this value is `any`"],
    ["values of an object", "export const names = (input: object): Array<string> => Object.values(input)", "returns `any[]`"],
    ["values under a declared type", "export const f = (input: object) => { const values: Array<string> = Object.values(input); return values }", "returns `any[]`"],
    ["entries of an object", "export const f = (input: object): Record<string, number> => Object.fromEntries(Object.entries(input))", "returns `[string, any][]`"],
    ["an unchecked array", "export const f = (body: string): number => (JSON.parse(body) as ReadonlyArray<unknown>).length", "this value is `any`"],
    ["a loop over any[]", "export const f = (value: unknown): number => { if (Array.isArray(value)) for (const item of value) return item; return 0 }", "this value is `any`"],
    ["the native array guard", "export const names = (value: unknown): Array<string> => Array.isArray(value) ? value : []", "use `isArray` from `effect/Array`"],
    ["the default of a service", `import { Clock } from "effect"\nexport const f = () => Clock.Clock.defaultValue().currentTimeMillisUnsafe()`, "`defaultValue` ignores the service"],
    ["an inferred any", "export type R = () => ReturnType<typeof JSON.parse>", "`any`"],
    ["an inferred Promise", `export type R = ReturnType<Response["text"]>`, "a Promise hides"],
    ["any", "export const f = (x: any) => x", "`any`"]
  ])("rejects %s", (_name, source, message) => {
    expect(inspectIndex(source).join("\n")).toContain(message)
  })

  it("reports the import chain from the public entry point", () => {
    expect(inspectSource({
      "src/index.ts": `export { parse } from "./internal/language.ts"\n`,
      "src/internal/language.ts": `export { parse } from "graphql"\n`
    })).toEqual([
      "[import-graph] src/internal/language.ts:1: only `effect` may be imported by the library: " +
      "src/index.ts -> src/internal/language.ts -> graphql"
    ])
  })

  it.each([
    ["a reference directive", `/// <reference types="node" preserve="true" />\nexport {}`, "a reference directive"],
    ["a type import", `export type S = import("graphql").GraphQLSchema`, "-> graphql"],
    ["a dynamic import", `export const f = () => import("graphql")`, "-> graphql"],
    ["a computed import", "export const f = (name: string) => import(name)", "literal name"],
    ["an Effect test module", `export { layer } from "effect/testing/TestClock"`, "test modules of Effect"],
    ["a nested Effect test module", `import "effect/ui/testing/Locator"`, "test modules of Effect"],
    ["a Node module", `export { readFileSync } from "node:fs"`, "-> node:fs"],
    ["a file outside the library", `export * from "../test/fixture.ts"`, "leaves the library"]
  ])("rejects %s", (_name, source, message) => {
    const violations = inspectSource({ "src/index.ts": source, "test/fixture.ts": "export const x = 1\n" })
    expect(violations.join("\n")).toContain(message)
  })

  it("compares the exported names, types included, with the declared public API", () => {
    const root = library({ "src/index.ts": "export interface Schema { readonly name: string }\n" })
    const index = join(root, "src/index.ts")
    const inspect = (names: ReadonlyArray<string>) =>
      inspectProgram({ files: [index], entryPoints: [index], publicApi: new Map([[index, names]]), root: join(root, "src") })
        .map(formatViolation).join("\n")

    expect(inspect(["Schema"])).toBe("")
    expect(inspect([])).toContain("the public API is `Schema`")
    expect(inspectProgram({ files: [index], entryPoints: [index], publicApi: new Map(), root: join(root, "src") }).map(formatViolation).join())
      .toContain("declared as `not public`")
  })

  it("has no rule that the installed Effect version made obsolete", async () => {
    for (const { module, exportName } of effectRules) {
      const exports: unknown = await import(join(repositoryRoot, "packages/graphql/node_modules/effect/dist", `${module}.js`))
      expect(Object.keys(exports as object).filter((name) => exportName.test(name)), module).not.toEqual([])
    }
  })
})

const inspectBuild = (files: Readonly<Record<string, string>>) => {
  const root = library(files)
  return inspectModules([join(root, "dist/index.js")], libraryName).map(formatViolation).join("\n")
}

describe("built module inspection", () => {
  it("accepts a build that loads only Effect", () => {
    expect(inspectBuild({
      "dist/index.js": `export * from "./internal.js"\n`,
      "dist/internal.js": `import { Effect } from "effect"\nexport const one = Effect.succeed(1)\n`
    })).toBe("")
  })

  it("follows Effect to a Node-only module", () => {
    expect(inspectBuild({ "dist/index.js": `export * from "effect/ui/html/HtmlServerVite"\n` })).toContain("cannot load node:")
  })

  it("rejects an Effect test module", () => {
    expect(inspectBuild({ "dist/index.js": `export * from "effect/testing/TestClock"\n` })).toContain("test modules of Effect")
  })

  it("rejects a package that is not Effect", () => {
    expect(inspectBuild({ "dist/index.js": `import "vitest"\n` })).toContain("only `effect` may be loaded")
  })

  it("rejects a second copy of Effect", () => {
    const root = library({
      "dist/index.js": `import "effect/Option"\nimport "./vendor/node_modules/effect/dist/Option.js"\n`
    })
    cpSync(join(repositoryRoot, "packages/graphql/node_modules/effect"), join(root, "dist/vendor/node_modules/effect"), {
      recursive: true,
      dereference: true
    })
    expect(inspectModules([join(root, "dist/index.js")], libraryName).map(formatViolation).join("\n"))
      .toContain("more than one copy of effect")
  })
})

const inspectPackage = (manifest: Readonly<Record<string, unknown>>) =>
  inspectManifest(library({ "dist/index.js": "", "dist/index.d.ts": "" }, manifest), lockfile).map(formatViolation).join("\n")

describe("manifest inspection", () => {
  it("accepts a package whose only dependency is the Effect peer", () => {
    expect(inspectPackage({})).toBe("")
  })

  it.each([
    ["a runtime dependency", { dependencies: { graphql: "17.2.0" } }, "graphql is not an approved runtime dependency"],
    ["an optional dependency", { optionalDependencies: { graphql: "17.2.0" } }, "graphql is not an approved"],
    ["a second peer", { peerDependencies: { effect: "^4.2.2", graphql: "*" } }, "effect must be the only peer"],
    ["a peer range for every version", { peerDependencies: { effect: "*" } }, "must be a range such as ^4.2.2"],
    ["a peer range above the tested version", { peerDependencies: { effect: "^4.3.0" } }, "includes the installed version, found: ^4.3.0"],
    ["a second name for one file", { exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" }, "./internal": { types: "./dist/index.d.ts", default: "./dist/index.js" } } }, "./internal is a second name for ."],
    ["bundled code", { bundledDependencies: ["effect"] }, "must not bundle"],
    ["an install script", { scripts: { postinstall: "node x.js" } }, "postinstall"],
    ["another name", { name: "effect-graphql" }, "must be named"],
    ["a private library", { private: true }, "publishable"],
    ["an export without a file", { exports: { ".": { types: "./a.d.ts", default: "./a.js" } } }, "missing file: ./a.js"],
    ["no export map", { exports: undefined, main: "./dist/index.js" }, "consumers can import every file"],
    ["types for another file", { exports: { ".": { types: "./dist/index.d.ts", default: "./dist/other.js" } } }, "but loads ./dist/other.js"],
    ["types that are not declarations", { exports: { ".": { types: "./dist/index.js", default: "./dist/index.js" } } }, "describes ./dist/index.js"],
    ["a target without ./", { exports: { ".": { types: "dist/index.d.ts", default: "dist/index.js" } } }, "must start with ./dist/"],
    ["an export outside the build", { exports: { ".": { types: "./lib/index.d.ts", default: "./lib/index.js" } } }, "must start with ./dist/"],
    ["an export that is only a path", { exports: { ".": "./dist/index.js" } }, "must declare `types`"],
    ["an export without types", { exports: { ".": { default: "./package.json" } } }, "must declare `types`"]
  ])("rejects %s", (_name, manifest, message) => {
    expect(inspectPackage(manifest)).toContain(message)
  })

  it("rejects an installation that is behind the lockfile", () => {
    const root = library({ "dist/index.js": "", "dist/index.d.ts": "", "lock.yaml": "packages:\n  effect@4.9.0: {}\n" })
    expect(inspectManifest(root, join(root, "lock.yaml")).map(formatViolation).join("\n"))
      .toBe("[manifest] package.json: effect 4.2.2 is installed, but 4.9.0 is locked; run pnpm install")
  })

  it("rejects a lockfile with two Effect versions", () => {
    const root = library({ "lock.yaml": "packages:\n  effect@4.2.2: {}\n  effect@4.2.1: {}\n" })
    expect(inspectManifest(root, join(root, "lock.yaml")).map(formatViolation).join("\n"))
      .toContain("exactly one version of effect")
  })
})
