import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parse } from "yaml"
import type { Violation } from "./violation.ts"

interface Manifest {
  readonly name?: string
  readonly version?: string
  readonly private?: boolean
  readonly exports?: Readonly<Record<string, string | Readonly<Record<string, string>>>>
  readonly scripts?: Readonly<Record<string, string>>
  readonly dependencies?: Readonly<Record<string, string>>
  readonly optionalDependencies?: Readonly<Record<string, string>>
  readonly bundleDependencies?: unknown
  readonly bundledDependencies?: unknown
  readonly peerDependencies?: Readonly<Record<string, string>>
}

const libraryName = "@nkootstra/effect-graphql"
const installScripts = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"]

export const readManifest = (packageRoot: string): Manifest =>
  JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as Manifest

/** The files the manifest exposes to consumers under one export condition. */
export const exportedFiles = (packageRoot: string, condition: "types" | "default"): ReadonlyArray<string> =>
  Object.values(readManifest(packageRoot).exports ?? {}).flatMap((target) => {
    const file = typeof target === "string" ? undefined : target[condition]
    return file === undefined ? [] : [join(packageRoot, file)]
  })

/** Whether `version` is in a range of the form `^major.minor.patch`. */
const acceptsVersion = (range: string, version: string): boolean => {
  const [floor, installed] = [/^\^(4)\.(\d+)\.(\d+)$/.exec(range), /^(\d+)\.(\d+)\.(\d+)$/.exec(version)]
    .map((match) => match?.slice(1).map(Number))
  if (floor === undefined || installed === undefined || floor[0] !== installed[0]) return false
  const [, floorMinor = 0, floorPatch = 0] = floor
  const [, minor = 0, patch = 0] = installed
  return minor > floorMinor || (minor === floorMinor && patch >= floorPatch)
}

export const inspectManifest = (packageRoot: string, lockfile: string): ReadonlyArray<Violation> => {
  const violations: Array<Violation> = []
  const report = (message: string) => violations.push({ check: "manifest", location: "package.json", message })
  const manifest = readManifest(packageRoot)

  if (manifest.name !== libraryName) report(`the package must be named ${libraryName}`)
  if (manifest.private === true) report("the library must stay publishable")
  for (const field of ["dependencies", "optionalDependencies"] as const) {
    for (const name of Object.keys(manifest[field] ?? {})) report(`${name} is not an approved runtime dependency`)
  }
  if (manifest.bundleDependencies !== undefined || manifest.bundledDependencies !== undefined) {
    report("the library must not bundle dependencies")
  }
  const peers = Object.keys(manifest.peerDependencies ?? {})
  if (peers.length !== 1 || peers[0] !== "effect") report(`effect must be the only peer, found: ${peers.join(", ")}`)
  for (const script of installScripts) {
    if (manifest.scripts?.[script] !== undefined) report(`the ${script} script would run on a consumer's machine`)
  }

  if (manifest.exports?.["."] === undefined) report("without an export for `.` consumers can import every file")
  const loadedBy = new Map<string | undefined, string>()
  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    if (subpath === "./package.json" && target === "./package.json") continue
    if (typeof target === "string") {
      report(`export ${subpath} must declare \`types\` and then \`default\``)
      continue
    }
    const conditions = Object.keys(target)
    if (conditions.join() !== "types,default") {
      report(`export ${subpath} must declare \`types\` and then \`default\`, found: ${conditions.join(", ")}`)
    }
    const described = /^(.+)\.d\.ts$/.exec(target["types"] ?? "")?.[1]
    if (described === undefined || `${described}.js` !== target["default"]) {
      report(`export ${subpath} describes ${target["types"]}, but loads ${target["default"]}`)
    }
    const other = loadedBy.get(target["default"])
    if (other !== undefined) report(`export ${subpath} is a second name for ${other}`)
    loadedBy.set(target["default"], subpath)
    for (const file of Object.values(target)) {
      if (!file.startsWith("./dist/")) report(`export ${subpath} must start with ./dist/, found: ${file}`)
      if (!existsSync(join(packageRoot, file))) report(`export ${subpath} points at a missing file: ${file}`)
    }
  }

  const { packages } = parse(readFileSync(lockfile, "utf8")) as { packages: Record<string, unknown> }
  const versions = Object.keys(packages).filter((id) => id.startsWith("effect@"))
  if (versions.length !== 1) {
    violations.push({
      check: "manifest",
      location: "pnpm-lock.yaml",
      message: `exactly one version of effect must be installed, found: ${versions.join(", ")}`
    })
  }
  const locked = versions[0]?.slice("effect@".length) ?? ""
  const installed = JSON.parse(readFileSync(join(packageRoot, "node_modules/effect/package.json"), "utf8")) as Manifest
  if (installed.version !== locked) report(`effect ${installed.version} is installed, but ${locked} is locked; run pnpm install`)
  const range = manifest.peerDependencies?.["effect"] ?? ""
  if (!acceptsVersion(range, locked)) {
    report(`the effect peer must be a range such as ^4.2.2 that includes the installed version, found: ${range}`)
  }
  return violations
}
