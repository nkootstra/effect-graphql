import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import process, { env, execPath, kill } from "node:process"
import { integrityOf } from "./tarball.ts"

interface Exchange {
  readonly command: string
  readonly status: string
  readonly output: string
}

/** What the README of the example promises: how to copy it out of the repository and install it, and what each request returns. */
export const readInstructions = (readme: string): { readonly copy: string; readonly install: string; readonly exchanges: ReadonlyArray<Exchange> } => {
  const copy = /```sh\n(mkdir [^`]*\ncd [^`\n]*\n)```/.exec(readme)?.[1]
  if (copy === undefined) throw new Error("The README does not say how to copy the example")
  const install = /```sh\n(npm pkg [^`]*npm install\n)```/.exec(readme)?.[1]
  if (install === undefined) throw new Error("The README does not say how to install the example")
  if (!readme.includes("```sh\nnpm start\n```")) throw new Error("The README does not say how to start the example")
  const exchanges = [...readme.matchAll(/status (\d{3})[^`]*```sh\n(curl [^`]*?)\n```\n\n```json\n([^`]*)\n```/g)]
    .map(([, status = "", command = "", output = ""]) => ({ command, status, output }))
  if (exchanges.length !== readme.split("```sh\ncurl ").length - 1 || exchanges.length === 0) {
    throw new Error("Each request in the README needs a status and an output")
  }
  return { copy, install, exchanges }
}

export const runIn = (directory: string) => (command: string, args: ReadonlyArray<string>): string => {
  const { status, stdout, stderr, error } = spawnSync(command, args, {
    cwd: directory,
    encoding: "utf8",
    env: { ...env, npm_config_engine_strict: "true", npm_config_ignore_scripts: "true", npm_config_audit: "false", npm_config_fund: "false", npm_config_prefer_offline: "true" }
  })
  if (error !== undefined) throw error
  if (status !== 0) throw new Error(`${command} ${args.at(-1)} exited with ${status}\n${stdout}${stderr}`)
  return stdout
}

/** Runs the `exit` listeners, which a signal does not. The server needs them, because Ctrl-C does not reach its process group. */
const leave = () => process.exit(1)

/** Gives a new directory, and removes it afterwards, also when a signal stops this process. */
export const inTemporaryDirectory = async (name: string, use: (directory: string) => Promise<void>): Promise<void> => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), `effect-graphql-${name}-`)))
  const clean = () => rmSync(directory, { recursive: true, force: true })
  process.once("exit", clean).once("SIGINT", leave).once("SIGTERM", leave)
  try {
    await use(directory)
  } finally {
    process.off("exit", clean).off("SIGINT", leave).off("SIGTERM", leave)
    clean()
  }
}

/**
 * Follows the README of the example from a checkout with only the example and the packed library:
 * copies it to a directory outside, installs the archive there, starts the server and sends each documented request.
 */
export const checkExample = (tarball: string, example: string, repository: string, name = basename(example)): Promise<void> =>
  inTemporaryDirectory("example", async (root) => {
    const { copy, exchanges, install } = readInstructions(readFileSync(join(example, "README.md"), "utf8"))
    const checkout = join(root, "checkout")
    const library = join(root, "library")
    mkdirSync(library)
    for (const file of ["src", "package.json"]) cpSync(join(example, file), join(checkout, "examples", name, file), { recursive: true })
    runIn(root)("tar", ["-xzf", tarball, "--strip-components=1", "-C", library])
    cpSync(library, join(checkout, "packages/graphql"), { recursive: true })

    const directory = runIn(checkout)("sh", ["-ec", `${copy}pwd -P`]).trimEnd().split("\n").at(-1) ?? ""
    const run = runIn(directory)
    // What the README packs has to have the files of the archive under test. Then that archive takes its place.
    const archive = join(directory, "effect-graphql.tgz")
    mkdirSync(join(root, "repacked"))
    runIn(root)("tar", ["-xzf", archive, "--strip-components=1", "-C", "repacked"])
    runIn(root)("diff", ["-r", "library", "repacked"])
    copyFileSync(tarball, archive)
    run("sh", ["-ec", install])
    requireInstalled(directory, integrityOf(tarball))

    // Types from the archive. The compiler and the types of Node come from this repository.
    writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        target: "ES2023",
        lib: ["ES2023", "DOM"],
        types: ["node"],
        typeRoots: [join(repository, "node_modules/@types")],
        strict: true,
        exactOptionalPropertyTypes: true,
        allowImportingTsExtensions: true,
        noEmit: true
      },
      include: ["src"]
    }))
    run(execPath, [join(repository, "node_modules/typescript/bin/tsc"), "-p", "."])

    requirePort(directory)
    const server = await start(directory)
    try {
      for (const { command, output, status } of exchanges) {
        const answer = run("sh", ["-c", `${command.replace("http://127.0.0.1:4000", server.url)} -sS --max-time 10 -w '\\n%{http_code}'`])
        const wanted = `${output}\n${status}`
        if (answer !== wanted) throw new Error(`The example does not answer as its README says\n${command}\n  actual:   ${answer}\n  expected: ${wanted}`)
      }
    } finally {
      await server.stop()
    }
  })

/** The library has to come from the archive, with one copy of Effect and no GraphQL.js. */
export const requireInstalled = (directory: string, integrity: string): void => {
  const { packages } = JSON.parse(readFileSync(join(directory, "package-lock.json"), "utf8")) as {
    readonly packages: Readonly<Record<string, { readonly integrity?: string }>>
  }
  const library = packages["node_modules/@nkootstra/effect-graphql"]
  if (library?.integrity !== integrity) {
    throw new Error(`The project does not use the archive: ${JSON.stringify(library)}`)
  }
  const copies = (name: string) => Object.keys(packages).filter((path) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`))
  if (copies("effect").length !== 1) throw new Error(`The project has ${copies("effect").length} copies of effect`)
  if (copies("graphql").length > 0) throw new Error("The project installs GraphQL.js")
}

/** The README sends its requests to port 4000. This asks the server for its port without using it, because it may be taken. */
const requirePort = (directory: string): void => {
  const report = `import { Server } from "node:net"
Server.prototype.listen = (options) => {
  console.log("Port: " + options.port)
  process.exit()
}`
  for (const [port, wanted] of [[undefined, "4000"], ["8080", "8080"]] as const) {
    const { stdout, stderr } = spawnSync("npm", ["start"], {
      cwd: directory,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...env, PORT: port, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(report)}` }
    })
    if (!stdout.includes(`Port: ${wanted}\n`)) throw new Error(`With PORT=${port ?? ""} the server should use port ${wanted}\n${stdout}${stderr}`)
  }
}

/** Runs a server on a free port, `npm start` unless the command says otherwise, and waits until the server says where it listens. */
export const start = async (directory: string, command: string = "npm", args: ReadonlyArray<string> = ["start"]): Promise<{ readonly url: string; readonly stop: () => Promise<void> }> => {
  // A group of its own, because npm starts the server in a shell.
  const child = spawn(command, args, { cwd: directory, detached: true, env: { ...env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] })
  // The pipes close when both npm and the server have ended.
  let running = true
  const closed = new Promise<void>((resolve) => child.once("close", () => {
    running = false
    resolve()
  }))
  const end = () => {
    if (!running || child.pid === undefined) return
    try {
      kill(-child.pid, "SIGKILL")
    } catch {
      // The server ended by itself a moment ago. Why it did matters more than that it cannot be stopped.
    }
  }
  process.once("exit", end)
  const stop = async () => {
    process.off("exit", end)
    end()
    await closed
  }
  let output = ""
  const timeout = setTimeout(end, 30_000)
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const read = (chunk: string) => {
        output += chunk
        // Output arrives in pieces, so the address is complete only when something follows it.
        const found = /Listening on (http:\/\/127\.0\.0\.1:\d+)\D/.exec(output)?.[1]
        if (found !== undefined) resolve(found)
      }
      child.stdout.setEncoding("utf8").on("data", read)
      child.stderr.setEncoding("utf8").on("data", read)
      child.once("error", reject)
      void closed.then(() => reject(new Error(`${command} ended before the server listened\n${output}`)))
    })
    return { url, stop }
  } finally {
    clearTimeout(timeout)
  }
}
