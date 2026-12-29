import { readFileSync, realpathSync } from "node:fs"
import { createRequire, isBuiltin } from "node:module"
import { relative, sep } from "node:path"
import { init, parse } from "es-module-lexer"
import { packageOwner } from "./owner.ts"
import type { Violation } from "./violation.ts"

await init

/**
 * Follows the built JavaScript the way a runtime would, including into Effect,
 * and reports anything other than the library and Effect that gets loaded.
 */
export const inspectModules = (entryPoints: ReadonlyArray<string>, libraryName: string): ReadonlyArray<Violation> => {
  const violations: Array<Violation> = []
  const chains = new Map<string, ReadonlyArray<string>>()
  const effectRoots = new Set<string>()
  for (const entry of entryPoints) chains.set(realpathSync(entry), [])

  for (const [file, chain] of chains) {
    const owner = packageOwner(file)
    const path = [...chain, owner === undefined ? file : `${owner.name}/${relative(owner.root, file)}`]
    const report = (message: string) =>
      violations.push({ check: "import-graph", location: path[0] ?? file, message: `${message}: ${path.join(" -> ")}` })

    if (owner?.name === "effect") {
      effectRoots.add(owner.root)
      if (relative(owner.root, file).split(sep).includes("testing")) {
        report("test modules of Effect cannot be part of the library")
        continue
      }
    } else if (owner?.name !== libraryName) {
      report("only `effect` may be loaded by the library")
      continue
    }

    for (const reference of parse(readFileSync(file, "utf8"), file)[0]) {
      if (reference.type === "import-meta") continue
      const { specifier } = reference
      if (specifier === undefined || (reference.type === "dynamic" && reference.glob)) {
        if (owner.name === libraryName) report("a dynamic import needs a literal name")
        continue
      }
      if (isBuiltin(specifier)) {
        report(`the portable core cannot load ${specifier}`)
        continue
      }
      try {
        const target = realpathSync(createRequire(file).resolve(specifier))
        if (!chains.has(target)) chains.set(target, path)
      } catch {
        report(`cannot resolve ${specifier}`)
      }
    }
  }
  if (effectRoots.size > 1) {
    violations.push({
      check: "import-graph",
      location: libraryName,
      message: `more than one copy of effect is loaded: ${[...effectRoots].join(", ")}`
    })
  }
  return violations
}
