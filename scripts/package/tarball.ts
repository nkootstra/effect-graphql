import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, posix, relative, sep } from "node:path"

type ExportTarget = string | null | { readonly [condition: string]: ExportTarget }

interface PackedManifest {
  readonly name?: string
  readonly files?: ReadonlyArray<string>
  readonly private?: boolean
  readonly engines?: { readonly node?: string }
  /** pnpm can replace other fields, such as `exports`, with values from here. */
  readonly publishConfig?: Readonly<Record<string, unknown>>
  readonly repository?: { readonly url?: string; readonly directory?: string }
  readonly exports?: Readonly<Record<string, ExportTarget>>
  readonly scripts?: Readonly<Record<string, string>>
  readonly dependencies?: Readonly<Record<string, string>>
  readonly devDependencies?: Readonly<Record<string, string>>
  readonly optionalDependencies?: Readonly<Record<string, string>>
  readonly peerDependencies?: Readonly<Record<string, string>>
  readonly peerDependenciesMeta?: unknown
}

const allowed = /^(package\.json|README\.md|LICENSE|dist\/([\w-]+\/)*[\w-]+(\.[\w-]+)*\.(js|d\.ts))$/
const internalWords = /^(tests?|testing|testdata|specs?|fixtures?|mocks?|snapshots?)$/i
/** The words in a path, as in `dist/userFixtures.js` or `dist/testing/users.js`. */
const wordsOf = (file: string): ReadonlyArray<string> =>
  file.replace(/([a-z0-9])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$2 ").split(/[^A-Za-z]+/)
const isInternal = (file: string): boolean => wordsOf(file).some((word) => internalWords.test(word))
/** The application chooses its server, so no file may need the one of a runtime. */
const serverModule = /^(@effect\/platform|(node:)?http(s|2)?$)/
const httpModule = /^effect\/http/
/**
 * What a compiled file imports, also in a type. This searches the text, because the publish
 * job uses this file without installing a parser. It also finds an import in a comment or a
 * string, which is better than a missed one.
 */
const importsOf = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(/\b(?:from|import)\s*\(?\s*["'`]([^"'`]+)/g)].map(([, specifier = ""]) => specifier)
/**
 * The files that a file of the archive loads, itself included. A type counts too, because a program that uses
 * only the root would have to resolve it.
 */
const reachedFrom = (entry: string, texts: ReadonlyMap<string, string>): ReadonlySet<string> => {
  const reached = new Set([entry])
  for (const file of reached) {
    for (const specifier of importsOf(texts.get(file) ?? "").filter((name) => name.startsWith("."))) {
      const target = posix.join(posix.dirname(file), specifier)
      // A bundler and the types of an older `moduleResolution` also find a file without its extension.
      const files = /\.[jt]s$/.test(target) ? [target] : [`${target}.js`, `${target}/index.js`]
      for (const found of files) reached.add(entry.endsWith(".d.ts") ? found.replace(/(\.d)?\.[jt]s$/, ".d.ts") : found)
    }
  }
  return reached
}
/** The import paths of the library. A new one is a reviewed addition to its public API. */
const importPaths = [".", "./http", "./package.json"]
/** The Node versions that CI tests. */
const supportedNode = "^22.18.0 || ^24.11.0 || ^26.0.0"
const requiredFiles = ["package.json", "README.md", "LICENSE", "dist/index.js", "dist/index.d.ts", "dist/http.js", "dist/http.d.ts"]
const credentials = [
  /_authToken|:_(auth|password)\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:npm|gh[oprsu]|github_pat)_\w{30,}/,
  /\w*(?:SECRET|API_KEY|TOKEN|PASSWORD)\w*\s*=\s*["']?[\w+/-]{16,}/,
  // An Authorization header, a JSON Web Token and a password in a URL.
  /authorization\W+(?:bearer|basic)\s+[\w+/=.-]{8,}/i,
  /\beyJ[\w-]{10,}\.eyJ/,
  /:\/\/[^\s/:@]+:[^\s/@]+@/
]

/** A home directory or a source file: a path from the machine of the author ended up in the archive. */
const localPath = /(\/Users|\/home|\\Users)[/\\]+[^\s/\\]|packages[/\\]+graphql[/\\]+(src|dist)\b/

/** Written next to an archive, so that a later step can recognize it. */
export interface PackRecord {
  readonly commit: string
  readonly filename: string
  readonly integrity: string
}

export const recordName = "pack-record.json"

/** The value npm records for an archive, in the format of `dist.integrity`. */
export const integrityOf = (tarball: string): string =>
  `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`

/** Lists everything in a packed library that should not be published. */
export const inspectTarball = (tarball: string, checkout: string): ReadonlyArray<string> => {
  const problems: Array<string> = []
  const directory = mkdtempSync(join(tmpdir(), "inspect-tarball-"))
  try {
    const { status, stderr } = spawnSync("tar", ["-xzf", tarball, "-C", directory], { encoding: "utf8" })
    if (status !== 0) throw new Error(`Cannot unpack ${tarball}\n${stderr}`)
    const root = join(directory, "package")
    // A glob would skip everything below a hidden directory.
    const files = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll(sep, "/"))
    const texts = new Map(files.map((file) => [file, readFileSync(join(root, file), "utf8")]))

    for (const [file, text] of texts) {
      if (!allowed.test(file) || isInternal(file)) problems.push(`${file} is not on the list of publishable files`)
      if (file.startsWith("dist/") && importsOf(text).some((specifier) => serverModule.test(specifier))) {
        problems.push(`${file} needs the HTTP server of one runtime`)
      }
      if (text.includes(checkout) || localPath.test(text)) problems.push(`${file} contains a path of the machine that built it`)
      if (credentials.some((pattern) => pattern.test(text))) problems.push(`${file} looks like it contains a credential`)
    }
    for (const entry of ["dist/index.js", "dist/index.d.ts"]) {
      for (const file of reachedFrom(entry, texts)) {
        if (importsOf(texts.get(file) ?? "").some((specifier) => httpModule.test(specifier))) {
          problems.push(`${entry} loads ${file}, which needs a module for HTTP`)
        }
      }
    }
    for (const file of requiredFiles) {
      if (!files.includes(file)) problems.push(`${file} is missing`)
    }
    if (files.includes("package.json")) {
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as PackedManifest
      problems.push(...inspectPackedManifest(manifest, files))
    }
    return problems
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const inspectPackedManifest = (manifest: PackedManifest, files: ReadonlyArray<string>): ReadonlyArray<string> => {
  const problems: Array<string> = []
  const expect = (field: string, actual: unknown, expected: unknown) => {
    if (actual !== expected) problems.push(`package.json ${field} is ${String(actual)}, expected ${String(expected)}`)
  }
  expect("name", manifest.name, "@nkootstra/effect-graphql")
  expect("private", manifest.private, undefined)
  // Without this list, a new file in the package directory would be published by default.
  expect("files", JSON.stringify(manifest.files), JSON.stringify(["dist"]))
  expect("publishConfig", JSON.stringify(manifest.publishConfig), JSON.stringify({ access: "public" }))
  expect("exports", Object.keys(manifest.exports ?? {}).join(), importPaths.join())
  expect("repository.url", manifest.repository?.url, "git+https://github.com/nkootstra/effect-graphql.git")
  expect("repository.directory", manifest.repository?.directory, "packages/graphql")
  expect("engines.node", manifest.engines?.node, supportedNode)
  expect("peerDependencies", Object.keys(manifest.peerDependencies ?? {}).join(), "effect")
  expect("peerDependenciesMeta", JSON.stringify(manifest.peerDependenciesMeta), undefined)
  expect("scripts", Object.keys(manifest.scripts ?? {}).join(), "")
  const { dependencies, devDependencies, optionalDependencies, peerDependencies } = manifest
  for (const group of [dependencies, devDependencies, optionalDependencies, peerDependencies]) {
    for (const [name, range] of Object.entries(group ?? {})) {
      // A path, or a protocol such as `workspace:` or `file:`.
      if (/^([./~]|[a-z+]+:)/i.test(range) && !/^~\d/.test(range)) problems.push(`package.json ${name} uses ${range}`)
    }
  }
  for (const file of Object.values(manifest.exports ?? {}).flatMap(targetsOf)) {
    if (!files.includes(file.replace(/^\.\//, ""))) problems.push(`package.json exports a missing file: ${file}`)
  }
  return problems
}

const targetsOf = (target: ExportTarget): ReadonlyArray<string> => {
  if (target === null) return []
  return typeof target === "string" ? [target] : Object.values(target).flatMap(targetsOf)
}
