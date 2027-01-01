import { appendFileSync, chmodSync, readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, it } from "vitest"
import { checkConsumer } from "../../scripts/package/consumer.ts"
import { inspectTarball, integrityOf } from "../../scripts/package/tarball.ts"
import { commit, copyRepository, git, repositoryRoot, run, temporaryDirectory, writeFiles } from "./support.ts"

const manifest = JSON.parse(readFileSync(join(repositoryRoot, "packages/graphql/package.json"), "utf8")) as Readonly<
  Record<string, unknown>
>
const readme = readFileSync(join(repositoryRoot, "packages/graphql/README.md"), "utf8")
const checkout = "/home/someone/effect-graphql"
const versions = { effect: "4.2.2", typescript: "7.1.2" }

/** Packs a good library with some files or manifest fields replaced. */
const archive = (
  files: Readonly<Record<string, string>> = {},
  fields: Readonly<Record<string, unknown>> = {},
  without: ReadonlyArray<string> = []
): string => {
  const directory = temporaryDirectory()
  const contents: Record<string, string> = {
    "package/package.json": JSON.stringify({ ...manifest, ...fields }),
    "package/README.md": readme,
    "package/LICENSE": "MIT\n",
    "package/dist/index.js": "export {}\n",
    "package/dist/index.d.ts": "export {}\n",
    "package/dist/http.js": `import { HttpRouter } from "effect/http"\nexport const { use } = HttpRouter\n`,
    "package/dist/http.d.ts": `export * from "effect/http"\n`
  }
  for (const [path, text] of Object.entries(files)) contents[`package/${path}`] = text
  for (const path of without) delete contents[`package/${path}`]
  writeFiles(directory, contents)
  const { status, stderr } = run(directory, "tar", ["-czf", "library.tgz", "package"])
  if (status !== 0) throw new Error(stderr)
  return join(directory, "library.tgz")
}

describe("archive inspection", () => {
  it("accepts the files and manifest of the library", () => {
    expect(inspectTarball(archive({ "dist/latest.js": "export {}\n", "dist/Specification.js": "export {}\n" }), checkout)).toEqual([])
  })

  it.each([
    ["source", { "src/index.ts": "export {}\n" }, "src/index.ts is not on the list"],
    ["a fixture in the build output", { "dist/fixtures/users.js": "export {}\n" }, "dist/fixtures/users.js is not on"],
    ["a file in a hidden directory", { "dist/.cache/config.json": "{}\n" }, "dist/.cache/config.json is not on"],
    ["a compiled file in a hidden directory", { "dist/.cache/config.js": "export {}\n" }, "dist/.cache/config.js is not on"],
    ["a mock", { "dist/__mocks__/users.js": "export {}\n" }, "dist/__mocks__/users.js is not on"],
    ["a test module", { "dist/parser.spec.js": "export {}\n" }, "dist/parser.spec.js is not on"],
    ["a hidden file", { ".npmrc": "registry=x\n" }, ".npmrc is not on the list"],
    ["an npm token", { "dist/index.js": "// //registry.npmjs.org/:_authToken=abc\n" }, "looks like it contains a credential"],
    ["a GitHub token", { "README.md": `github_pat_${"a".repeat(22)}_${"b".repeat(59)}\n` }, "README.md looks like it contains"],
    ["a checkout path", { "dist/index.js": `// ${checkout}/src/index.ts\n` }, "contains a path of the machine"],
    ["a path of another checkout", { "dist/index.js": "// /Users/someone/code/src/index.ts\n" }, "contains a path of the machine"],
    ["npm credentials", { "README.md": "//registry.npmjs.org/:_auth=YWxpY2U6eA==\n" }, "README.md looks like it contains"],
    ["a fixture in camel case", { "dist/userFixtures.js": "export {}\n" }, "dist/userFixtures.js is not on"],
    ["a fixture after an acronym", { "dist/GraphQLFixtures.js": "export {}\n" }, "dist/GraphQLFixtures.js is not on"],
    ["a basic authorization header", { "README.md": "Authorization: Basic YWRhOnNlY3JldA==\n" }, "README.md looks like it contains"],
    ["a home directory with a space", { "dist/index.js": "// C:\\Users\\Ada L\\index.ts\n" }, "contains a path of the machine"],
    ["a numbered fixture", { "dist/fixture1.js": "export {}\n" }, "dist/fixture1.js is not on"],
    ["a snapshot", { "dist/__snapshots__/users.js": "export {}\n" }, "dist/__snapshots__/users.js is not on"],
    ["a mock in Pascal case", { "dist/MockUsers.js": "export {}\n" }, "dist/MockUsers.js is not on"],
    ["a testing directory", { "dist/testing/users.js": "export {}\n" }, "dist/testing/users.js is not on"],
    ["a path of another build directory", { "dist/index.js": "// /tmp/build/packages/graphql/src/index.ts\n" }, "contains a path of the machine"],
    ["a Windows path", { "dist/index.js": `const file = "C:\\\\Users\\\\ada\\\\index.ts"\n` }, "contains a path of the machine"],
    ["a bearer token", { "README.md": "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.x\n" }, "README.md looks like it contains"],
    ["a secret from the environment", { "README.md": "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCY\n" }, "README.md looks like it contains"],
    ["a password in a URL", { "README.md": "https://ada:secret@registry.example.com/\n" }, "README.md looks like it contains"],
    ["an npm access token", { "README.md": `npm_${"a".repeat(36)}\n` }, "README.md looks like it contains"],
    ["a private key", { "README.md": "-----BEGIN PRIVATE KEY-----\n" }, "README.md looks like it contains"],
    ["an OpenSSH private key", { "README.md": "-----BEGIN OPENSSH PRIVATE KEY-----\n" }, "README.md looks like it contains"],
    ["a JSON Web Token", { "README.md": "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.x\n" }, "README.md looks like it contains"],
    ["a test helper in camel case", { "dist/testHelpers.js": "export {}\n" }, "dist/testHelpers.js is not on"]
  ])("rejects %s", (_name, files, problem) => {
    expect(inspectTarball(archive(files), checkout).join("\n")).toContain(problem)
  })

  it.each([
    ["a platform package", "dist/route.js", `import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"\n`],
    ["a platform package in a type", "dist/http.d.ts", `export declare const layer: import("@effect/platform-node").NodeHttpServer\n`],
    ["the server of Node", "dist/http.js", `import { createServer } from "node:http"\n`]
  ])("rejects a file that needs %s", (_name, file, text) => {
    expect(inspectTarball(archive({ [file]: text }), checkout)).toEqual([`${file} needs the HTTP server of one runtime`])
  })

  it.each([
    ["an import", { "dist/index.js": `import { HttpRouter } from "effect/http"\n` }, "dist/index.js", "dist/index.js"],
    ["a minified import of one module", { "dist/index.js": `import*as HttpRouter from"effect/http/HttpRouter"\n` }, "dist/index.js", "dist/index.js"],
    ["a dynamic import", { "dist/index.js": `export const load = () => import("effect/http")\n` }, "dist/index.js", "dist/index.js"],
    ["a re-export", { "dist/index.js": `export * from "effect/http-api"\n` }, "dist/index.js", "dist/index.js"],
    ["the module for HTTP", { "dist/index.js": `export * from "./http.js"\n` }, "dist/index.js", "dist/http.js"],
    ["a file without its extension", { "dist/index.js": `export * from "./http"\n` }, "dist/index.js", "dist/http.js"],
    ["a directory", { "dist/index.d.ts": `export * from "./server"\n`, "dist/server/index.d.ts": `export * from "effect/http"\n` }, "dist/index.d.ts", "dist/server/index.d.ts"],
    ["another file", { "dist/index.js": `import "./internal/a.js"\n`, "dist/internal/a.js": `import "../b.js"\n`, "dist/b.js": `import "effect/http"\n` }, "dist/index.js", "dist/b.js"],
    ["a type", { "dist/index.d.ts": `export declare const route: import("effect/http").HttpRouter.HttpRouter\n` }, "dist/index.d.ts", "dist/index.d.ts"],
    ["a type after a URL", { "dist/index.d.ts": 'export type Route = (url: `https://${string}`, request: import("effect/http").HttpServerRequest.HttpServerRequest) => void\n' }, "dist/index.d.ts", "dist/index.d.ts"],
    ["a type of another file, by its source name", { "dist/index.d.ts": `export * from "./http.ts"\n` }, "dist/index.d.ts", "dist/http.d.ts"]
  ])("rejects a root that needs HTTP by %s", (_name, files, entry, file) => {
    expect(inspectTarball(archive(files), checkout)).toEqual([`${entry} loads ${file}, which needs a module for HTTP`])
  })

  it("does not take a mention of HTTP for an import", () => {
    const library = archive({
      "README.md": `import { HttpRouter } from "effect/http"\n`,
      "dist/index.js": `/** An HTTP server can send this. See "https://example.com/http". */\nimport "http-errors"\nexport const from = "effect/http"\n`
    })
    expect(inspectTarball(library, checkout)).toEqual([])
  })

  it.each(["gho", "ghp", "ghr", "ghs", "ghu"])("rejects a GitHub token that starts with %s", (prefix) => {
    const library = archive({ "README.md": `${prefix}_${"a".repeat(36)}\n` })
    expect(inspectTarball(library, checkout)).toEqual(["README.md looks like it contains a credential"])
  })

  it("rejects the path of a checkout outside a home directory", () => {
    const library = archive({ "dist/index.js": "// /opt/build/effect-graphql/index.ts\n" })
    expect(inspectTarball(library, "/opt/build/effect-graphql")).toEqual(["dist/index.js contains a path of the machine that built it"])
  })

  it.each(["README.md", "LICENSE", "dist/index.js", "dist/index.d.ts", "dist/http.js", "dist/http.d.ts"])("rejects an archive without %s", (file) => {
    expect(inspectTarball(archive({}, {}, [file]), checkout)).toContain(`${file} is missing`)
  })

  it("rejects an archive without a manifest", () => {
    expect(inspectTarball(archive({}, {}, ["package.json"]), checkout)).toEqual(["package.json is missing"])
  })

  it.each([
    ["another scope", { name: "@someone/effect-graphql" }, "package.json name is @someone/effect-graphql"],
    ["restricted access", { publishConfig: { access: "restricted" } }, `publishConfig is {"access":"restricted"}`],
    ["other publishing options", { publishConfig: { access: "public", exports: {} } }, "package.json publishConfig is"],
    ["an unknown import path", { exports: { ...(manifest["exports"] as object), "./internal": "./dist/index.js" } }, "package.json exports is .,./http,./package.json,./internal"],
    ["no import path for HTTP", { exports: { ".": "./dist/index.js", "./package.json": "./package.json" } }, "package.json exports is .,./package.json, expected"],
    ["a local development dependency", { devDependencies: { helper: "file:../helper" } }, "helper uses file:../helper"],
    ["a relative development dependency", { devDependencies: { helper: "../helper" } }, "helper uses ../helper"],
    ["a nested export without a file", { exports: { ".": { import: { default: "./dist/other.js" } } } }, "missing file: ./dist/other.js"],
    ["the repository of a fork", { repository: { url: "git+https://github.com/someone/effect-graphql.git", directory: "packages/graphql" } }, "repository.url is git+https://github.com/someone"],
    ["another directory", { repository: { url: "git+https://github.com/nkootstra/effect-graphql.git", directory: "." } }, "repository.directory is ."],
    ["the private flag", { private: true }, "package.json private is true"],
    ["no Effect peer", { peerDependencies: {} }, "package.json peerDependencies is "],
    ["a wider Node range", { engines: { node: ">=18" } }, "package.json engines.node is >=18"],
    ["an optional peer", { peerDependenciesMeta: { effect: { optional: true } } }, "package.json peerDependenciesMeta is"],
    ["no list of files", { files: undefined }, "package.json files is undefined"],
    ["a script", { scripts: { postinstall: "node x.js" } }, "package.json scripts is postinstall"],
    ["a workspace range", { dependencies: { other: "workspace:*" } }, "other uses workspace:*"],
    ["a local optional dependency", { optionalDependencies: { helper: "file:../helper" } }, "helper uses file:../helper"],
    ["a local peer", { peerDependencies: { effect: "file:../effect" } }, "effect uses file:../effect"],
    ["an export without a file", { exports: { ".": "./dist/route.js" } }, "missing file: ./dist/route.js"]
  ])("rejects a manifest with %s", (_name, fields, problem) => {
    expect(inspectTarball(archive({}, fields), checkout).join("\n")).toContain(problem)
  })
})

/** Packs a copy of this repository after a change to it. */
const pack = (change: (root: string) => void) => {
  const root = copyRepository()
  change(root)
  // The record of an archive names its commit.
  git(root, "init", "--quiet")
  commit(root)
  return run(root, process.execPath, ["scripts/check-package.ts", "pack", "--out", join(root, "../packed")])
}

describe("check:package pack", () => {
  it("shows the errors of a build, also when they are longer than 1 MB", { timeout: 120_000 }, () => {
    const { status, stderr } = pack((root) => writeFiles(root, {
      "packages/graphql/src/index.ts": Array.from({ length: 20_000 }, (_, index) => `export const value${index}: string = ${index}\n`).join("")
    }))
    expect(stderr).toContain("pnpm run build exited with")
    expect(stderr).toContain("index.ts(1,14): error TS2322")
    expect(status).toBe(1)
  })

  it("rejects an archive with an internal file", { timeout: 120_000 }, () => {
    const { status, stderr } = pack((root) => writeFiles(root, { "packages/graphql/src/fixtures/users.ts": "export {}\n" }))
    expect(stderr).toContain("dist/fixtures/users.js is not on the list")
    expect(status).toBe(1)
  })

  it("rejects a manifest that publint rejects", { timeout: 120_000 }, () => {
    const { status, stderr } = pack((root) => {
      const file = "packages/graphql/package.json"
      writeFiles(root, { [file]: JSON.stringify({ ...manifest, main: "./dist/missing.js" }) })
    })
    expect(stderr).toContain("publint")
    expect(status).toBe(1)
  })

  it("rejects declarations that attw cannot resolve", { timeout: 120_000 }, () => {
    const { status, stderr } = pack((root) => writeFiles(root, {
      "packages/graphql/src/other.ts": "export {}\n",
      // Node needs the file extension here. The comment hides that from the compiler, but not from users.
      "packages/graphql/src/index.ts": "// @ts-ignore\nexport * from \"./other\"\n"
    }))
    expect(stderr).toContain("bin/attw")
    expect(stderr).toContain("Internal resolution error")
    expect(status).toBe(1)
  })
})

describe("isolated consumer", () => {
  let compiled: Readonly<Record<string, string>> | undefined
  /** The compiled library, because the consumer uses the real one. */
  const library = () => {
    if (compiled !== undefined) return compiled
    const directory = temporaryDirectory()
    const compiler = join(repositoryRoot, "node_modules/typescript/bin/tsc")
    const { status, stdout } = run(repositoryRoot, process.execPath, [compiler, "-p", "packages/graphql/tsconfig.build.json", "--outDir", directory])
    if (status !== 0) throw new Error(stdout)
    compiled = Object.fromEntries(
      readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .map((file) => [`dist/${relative(directory, file)}`, readFileSync(file, "utf8")])
    )
    return compiled
  }

  it("accepts the library", { timeout: 120_000 }, () => {
    expect(() => checkConsumer(archive(library()), versions)).not.toThrow()
  })

  it.each([
    ["prints something else", readme.replace(`"name":"Ada"`, `"name":"Bob"`), "output of the README program"],
    ["does not compile", readme.replace("Gql.compile(api)", "Gql.compile()"), "readme.ts"],
    ["is missing", "# Library\n", "The README has no program with its output"]
  ])("rejects a README whose program %s", { timeout: 120_000 }, (_name, text, problem) => {
    expect(text).not.toBe(readme)
    expect(() => checkConsumer(archive({ ...library(), "README.md": text }), versions)).toThrow(problem)
  })

  it("rejects an export that the public surface does not list", { timeout: 120_000 }, () => {
    const extended = archive({
      ...library(),
      "dist/index.js": `${library()["dist/index.js"]}\nexport const parse = 1\n`,
      "dist/index.d.ts": `${library()["dist/index.d.ts"]}\nexport declare const parse: number\n`
    })
    expect(() => checkConsumer(extended, versions)).toThrow("not assignable to type 'false'")
  })

  it("rejects a package whose metadata cannot be read", { timeout: 120_000 }, () => {
    const { ["./package.json"]: _, ...exports } = manifest["exports"] as Record<string, unknown>
    expect(() => checkConsumer(archive(library(), { exports }), versions)).toThrow("ERR_PACKAGE_PATH_NOT_EXPORTED")
  })

  it("rejects a package that does not support the running Node version", { timeout: 120_000 }, () => {
    expect(() => checkConsumer(archive({}, { engines: { node: "^18.0.0" } }), versions)).toThrow("EBADENGINE")
  })

  it("rejects an extra runtime dependency", { timeout: 120_000 }, () => {
    expect(() => checkConsumer(archive({}, { dependencies: { graphql: "17.2.0" } }), versions))
      .toThrow("node_modules/graphql")
  })
})

/** Packs a library, changes the archive and hands it to the command. */
const consume = (change: string) => {
  const tarball = archive()
  const directory = join(tarball, "..")
  writeFiles(directory, {
    "pack-record.json": JSON.stringify({ filename: "library.tgz", integrity: integrityOf(tarball), commit: "abc" })
  })
  appendFileSync(tarball, change)
  return run(repositoryRoot, process.execPath, ["scripts/check-package.ts", "consume", "--from", directory])
}

describe("check:package consume", () => {
  it("rejects an archive that changed after it was packed", () => {
    const result = consume("changed")
    expect(result.stderr).toContain("is not the archive that was packed")
    expect(result.status).toBe(1)
  })

  it("uses the lowest Effect version of the peer range", () => {
    const root = copyRepository()
    git(root, "init", "--quiet")
    const bin = join(root, "../bin")
    writeFiles(root, {
      "packages/graphql/package.json": JSON.stringify({ ...manifest, peerDependencies: { effect: "^4.1.3" } }),
      // Reports which version the consumer wants, and installs nothing.
      "../bin/npm": `#!/bin/sh\nnode -p '"wants effect " + require("./package.json").dependencies.effect' >&2\nexit 1\n`
    })
    chmodSync(join(bin, "npm"), 0o755)
    const tarball = archive()
    const directory = join(tarball, "..")
    writeFiles(directory, {
      "pack-record.json": JSON.stringify({
        filename: "library.tgz",
        integrity: integrityOf(tarball),
        commit: commit(root)
      })
    })
    const { status, stderr } = run(root, process.execPath, ["scripts/check-package.ts", "consume", "--from", directory], {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`
    })
    expect(stderr).toContain("wants effect 4.1.3\n")
    expect(status).toBe(1)
  })

  it("rejects an archive of another commit", () => {
    const result = consume("")
    expect(result.stderr).toContain("library.tgz was packed from abc")
    expect(result.status).toBe(1)
  })
})
