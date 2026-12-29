import { spawnSync } from "node:child_process"
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

export interface ConsumerVersions {
  readonly effect: string
  readonly typescript: string
}

/** The public surface a release must have. Change it in the pull request that changes the surface. */
const program = `import * as Library from "@nkootstra/effect-graphql"
import { Effect } from "effect"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const exportsNothing: Equal<keyof typeof Library, never> = true

const refused = (specifier: string) =>
  import(specifier).then(
    () => "loaded",
    (error: { readonly code?: string }) => error.code ?? "unknown"
  )

// A variable, so that the compiler does not need \`resolveJsonModule\`.
const metadata: string = "@nkootstra/effect-graphql/package.json"
const outcome = {
  exportsNothing,
  names: Object.keys(Library),
  effect: Effect.runSync(Effect.succeed("runs")),
  metadata: (await import(metadata, { with: { type: "json" } })).default.name,
  http: await refused("@nkootstra/effect-graphql/http"),
  deep: await refused("@nkootstra/effect-graphql/dist/index.js"),
  graphql: await refused("graphql")
}
console.log(JSON.stringify(outcome))
`

const expected = {
  exportsNothing: true,
  names: [],
  effect: "runs",
  metadata: "@nkootstra/effect-graphql",
  http: "ERR_PACKAGE_PATH_NOT_EXPORTED",
  deep: "ERR_PACKAGE_PATH_NOT_EXPORTED",
  graphql: "ERR_MODULE_NOT_FOUND"
}

/**
 * Installs the archive with Effect as its only peer in a new project outside
 * the workspace, compiles a strict program against it and runs the result.
 */
export const checkConsumer = (tarball: string, versions: ConsumerVersions): void => {
  const directory = mkdtempSync(join(tmpdir(), "effect-graphql-consumer-"))
  const run = (command: string, args: ReadonlyArray<string>): string => {
    const { status, stdout, stderr, error } = spawnSync(command, args, { cwd: directory, encoding: "utf8" })
    if (error !== undefined) throw error
    if (status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${status}\n${stdout}${stderr}`)
    return stdout
  }
  try {
    copyFileSync(tarball, join(directory, basename(tarball)))
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "consumer",
      private: true,
      type: "module",
      dependencies: { "@nkootstra/effect-graphql": `file:./${basename(tarball)}`, effect: versions.effect },
      devDependencies: { typescript: versions.typescript }
    }))
    writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        target: "ES2023",
        lib: ["ES2023", "DOM"],
        types: [],
        strict: true,
        exactOptionalPropertyTypes: true,
        outDir: "out"
      },
      files: ["main.ts"]
    }))
    writeFileSync(join(directory, "main.ts"), program)

    run("npm", ["install", "--engine-strict", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"])
    const lock = JSON.parse(readFileSync(join(directory, "package-lock.json"), "utf8")) as {
      readonly packages: Readonly<Record<string, { readonly dev?: boolean }>>
    }
    const installed = Object.entries(lock.packages)
      .filter(([path, { dev }]) => path !== "" && dev !== true)
      .map(([path]) => path)
      .toSorted()
    assertEqual("installed packages", installed, ["node_modules/@nkootstra/effect-graphql", "node_modules/effect"])
    run(join(directory, "node_modules/.bin/tsc"), ["-p", "."])
    assertEqual("program output", JSON.parse(run(process.execPath, ["out/main.js"])), expected)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const assertEqual = (what: string, actual: unknown, wanted: unknown): void => {
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`Unexpected ${what}\n  actual:   ${JSON.stringify(actual)}\n  expected: ${JSON.stringify(wanted)}`)
  }
}
