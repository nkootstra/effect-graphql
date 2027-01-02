import { spawn } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { execPath, kill } from "node:process"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { checkExample, readInstructions } from "../../scripts/package/example.ts"
import { repositoryRoot, run, temporaryDirectory, writeFiles } from "./support.ts"

const readme = `# An example with status 200

\`\`\`sh
npm start
\`\`\`

It has status 200:

\`\`\`sh
curl http://127.0.0.1:4000/ \\
  -H 'X-Name: Ada'
\`\`\`

\`\`\`json
{"hello":"Ada"}
\`\`\`

This one has status 404:

\`\`\`sh
curl http://127.0.0.1:4000/missing
\`\`\`

\`\`\`json
{"hello":"nobody"}
\`\`\`

Copy it to another place:

\`\`\`sh
mkdir ../my-api
cp -R examples/http/src examples/http/package.json ../my-api
pnpm --dir packages/graphql pack --out "$(cd ../my-api && pwd)/effect-graphql.tgz"
cd ../my-api
\`\`\`

Install it there:

\`\`\`sh
npm pkg set 'dependencies.@nkootstra/effect-graphql=file:effect-graphql.tgz'
npm install
\`\`\`
`

const server = `import { hello } from "@nkootstra/effect-graphql"
import { writeFileSync } from "node:fs"
import { createServer } from "node:http"

const server = createServer((request, response) => {
  const name = request.headers["x-name"]
  response.statusCode = request.url === "/" ? 200 : 404
  response.end(JSON.stringify({ hello: hello(typeof name === "string" ? name : "nobody") }))
})
server.listen({ port: Number(process.env["PORT"] ?? 4000), host: "127.0.0.1" }, () => {
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("no port")
  writeFileSync(PID_FILE, String(process.pid))
  console.log(\`Listening on http://127.0.0.1:\${address.port}\`)
})
`

/** A small library and an example that uses it. The real ones run in `check:package`. */
const fixture = (files: Readonly<Record<string, string>> = {}) => {
  const root = temporaryDirectory()
  const pid = join(root, "pid")
  const contents: Record<string, string> = {
    "package/package.json": library({ peerDependencies: { effect: "4.2.2" } }),
    "package/index.js": "export const hello = (name) => name\n",
    "package/index.d.ts": "export declare const hello: (name: string) => string\n",
    "example/package.json": JSON.stringify({
      name: "example", private: true, type: "module", scripts: { start: "node src/main.ts" },
      dependencies: { "@nkootstra/effect-graphql": "workspace:*", effect: "4.2.2" }
    }),
    "example/README.md": readme,
    "example/src/main.ts": server,
    ...files
  }
  contents["example/src/main.ts"] = contents["example/src/main.ts"]?.replace("PID_FILE", JSON.stringify(pid)) ?? ""
  writeFiles(root, contents)
  const { status, stderr } = run(root, "tar", ["-czf", "library.tgz", "package"])
  if (status !== 0) throw new Error(stderr)
  // The check makes its project here, so a test can see what is left of it.
  const projects = temporaryDirectory()
  vi.stubEnv("TMPDIR", projects)
  onTestFinished(() => void vi.unstubAllEnvs())
  const input = [join(root, "library.tgz"), join(root, "example"), repositoryRoot, "http"] as const
  return { input, pid, projects, check: () => checkExample(...input) }
}

const isRunning = (pid: number): boolean => {
  try {
    return kill(pid, 0)
  } catch {
    return false
  }
}

/** Without the compile cache that npm keeps there for itself. */
const leftIn = (directory: string) => readdirSync(directory).filter((name) => name !== "node-compile-cache")

const manifest = (fields: Readonly<Record<string, unknown>>) => JSON.stringify({
  name: "example", private: true, type: "module", scripts: { start: "node src/main.ts" }, ...fields
})
/** In the format that pnpm writes, because packing it again has to give the same files. The archive itself then still differs. */
const library = (fields: Readonly<Record<string, unknown>>) => JSON.stringify({
  name: "@nkootstra/effect-graphql", version: "0.0.0", type: "module",
  exports: { ".": { types: "./index.d.ts", default: "./index.js" } }, ...fields
}, null, 2)

describe("the instructions of an example", () => {
  it("has a request with its status and output for each curl command", () => {
    expect(readInstructions(readme)).toEqual({
      copy: `mkdir ../my-api
cp -R examples/http/src examples/http/package.json ../my-api
pnpm --dir packages/graphql pack --out "$(cd ../my-api && pwd)/effect-graphql.tgz"
cd ../my-api
`,
      install: "npm pkg set 'dependencies.@nkootstra/effect-graphql=file:effect-graphql.tgz'\nnpm install\n",
      exchanges: [
        { command: "curl http://127.0.0.1:4000/ \\\n  -H 'X-Name: Ada'", status: "200", output: `{"hello":"Ada"}` },
        { command: "curl http://127.0.0.1:4000/missing", status: "404", output: `{"hello":"nobody"}` }
      ]
    })
  })

  it("covers every request in the README of examples/http", () => {
    const { exchanges } = readInstructions(readFileSync(join(repositoryRoot, "examples/http/README.md"), "utf8"))
    expect(exchanges.map(({ status }) => status)).toEqual(["200", "294", "200", "200", "422"])
    // The HTTP specification requires this of a client. The route ignores it, so no response shows that it is missing.
    for (const { command } of exchanges) expect(command).toContain("-H 'Accept: application/graphql-response+json'")
  })

  it.each([
    ["database", ["200", "200", "294", "200"]],
    ["authentication", ["401", "294", "294", "200"]],
    ["subscriptions", ["200", "200"]]
  ])("covers every request in the README of examples/%s", (name, statuses) => {
    const { copy, exchanges } = readInstructions(readFileSync(join(repositoryRoot, "examples", name, "README.md"), "utf8"))
    expect(copy).toContain(`cp -R examples/${name}/src `)
    expect(exchanges.map(({ status }) => status)).toEqual(statuses)
  })

  it.each([
    ["how to copy it", readme.replace("cd ../my-api\n", ""), "does not say how to copy"],
    ["how to install it", readme.replace("npm install\n", ""), "does not say how to install"],
    ["how to start it", readme.replace("npm start", "node server.js"), "does not say how to start"],
    ["the status of a request", readme.replace("This one has status 404", "This one fails"), "needs a status and an output"],
    ["the output of a request", readme.replace("```json\n{\"hello\":\"Ada\"}\n```\n", ""), "needs a status and an output"],
    ["any request", readme.replaceAll("curl", "wget"), "needs a status and an output"]
  ])("must have %s", (_name, text, problem) => {
    expect(text).not.toBe(readme)
    expect(() => readInstructions(text)).toThrow(problem)
  })
})

describe("check:package example", () => {
  it("accepts an example that answers as its README says, and leaves nothing behind", async () => {
    const { check, pid, projects } = fixture()
    await check()
    expect(isRunning(Number(readFileSync(pid, "utf8")))).toBe(false)
    expect(leftIn(projects)).toEqual([])
  })

  it.each([
    ["another output", { "example/README.md": readme.replace(`{"hello":"Ada"}`, `{"hello":"Bob"}`) }],
    ["another status", { "example/README.md": readme.replace("status 404", "status 200") }]
  ])("rejects a README that promises %s, and leaves nothing behind", async (_name, files) => {
    const { check, pid, projects } = fixture(files)
    await expect(check()).rejects.toThrow("does not answer as its README says")
    expect(isRunning(Number(readFileSync(pid, "utf8")))).toBe(false)
    expect(leftIn(projects)).toEqual([])
  })

  it.each([
    ["copies a directory that does not exist", readme.replace("examples/http/src", "examples/http/source"), "examples/http/source"],
    ["packs another directory", readme.replace("packages/graphql", "packages/library"), "packages/library"],
    ["packs under another name than it installs", readme.replace("/effect-graphql.tgz", "/graphql.tgz"), "effect-graphql.tgz"],
    ["does not pack", readme.replace(/pnpm .*\n/, ""), "effect-graphql.tgz"],
    ["packs other files", readme.replace("pnpm --dir", "echo 'export {}' > packages/graphql/extra.js\npnpm --dir"), "Only in repacked: extra.js"]
  ])("rejects a README that %s", async (_name, text, problem) => {
    expect(text).not.toBe(readme)
    const { check, projects } = fixture({ "example/README.md": text })
    await expect(check()).rejects.toThrow(problem)
    expect(leftIn(projects)).toEqual([])
  })

  it.each([
    ["has another default port", server.replace("4000", "4001"), "With PORT= the server should use port 4000"],
    ["ignores PORT", server.replace(`process.env["PORT"] ?? 4000`, "4000"), "With PORT=8080 the server should use port 8080"]
  ])("rejects a server that %s", async (_name, main, problem) => {
    expect(main).not.toBe(server)
    const { check, pid } = fixture({ "example/src/main.ts": main })
    await expect(check()).rejects.toThrow(problem)
    expect(existsSync(pid)).toBe(false)
  })

  it("rejects a server that does not answer, and leaves nothing behind", async () => {
    const { check, pid, projects } = fixture({ "example/src/main.ts": server.replace("response.end(", "void (") })
    await expect(check()).rejects.toThrow("timed out")
    expect(isRunning(Number(readFileSync(pid, "utf8")))).toBe(false)
    expect(leftIn(projects)).toEqual([])
  })

  it("leaves nothing behind when Ctrl-C ends it", async () => {
    // The check waits for this server, which runs but never says where it listens.
    const { input, pid, projects } = fixture({ "example/src/main.ts": server.replace("Listening on", "Somewhere on") })
    const script = `const { checkExample } = await import(${JSON.stringify(join(repositoryRoot, "scripts/package/example.ts"))})
await checkExample(...${JSON.stringify(input)})`
    // A group of its own, because a terminal sends the signal to a whole group.
    const child = spawn(execPath, ["--input-type=module", "--eval", script], { detached: true, stdio: "ignore" })
    const closed = new Promise((resolve) => child.once("close", resolve))
    await vi.waitFor(() => expect(readFileSync(pid, "utf8")).not.toBe(""), 60_000)
    if (child.pid === undefined) throw new Error("The check did not start")
    kill(-child.pid, "SIGINT")

    expect(await closed).toBe(1)
    await vi.waitFor(() => expect(isRunning(Number(readFileSync(pid, "utf8")))).toBe(false))
    expect(leftIn(projects)).toEqual([])
  })

  it("waits for the whole address when it arrives in pieces", async () => {
    const line = "console.log(`Listening on http://127.0.0.1:${address.port}`)"
    const inPieces = server.replace(line, `const port = String(address.port)
  process.stdout.write("Listening on http://127.0.0.1:" + port.slice(0, 2))
  setTimeout(() => console.log(port.slice(2)), 200)`)
    expect(inPieces).not.toBe(server)
    await expect(fixture({ "example/src/main.ts": inPieces }).check()).resolves.toBeUndefined()
  })

  it("rejects a server that does not start", async () => {
    const { check } = fixture({ "example/src/main.ts": server.replace(/console\.log\(.*\)/, `throw new Error("no database")`) })
    await expect(check()).rejects.toThrow(/ended before the server listened[^]*no database/)
  })

  it("rejects a server that ends after it said where it listens", async () => {
    const { check } = fixture({ "example/src/main.ts": server.replace(/console\.log\(.*\)/, (log) => `${log}\n  process.exit()`) })
    await expect(check()).rejects.toThrow(/curl: \(\d+\)/)
  })

  it.each<[string, Record<string, string>, string]>([
    ["does not fit the types of the archive", { "package/index.d.ts": "export declare const hello: (name: number) => string\n" }, "src/main.ts"],
    ["does not support this version of Node", { "example/package.json": manifest({ engines: { node: "^18.0.0" }, dependencies: { effect: "4.2.2" } }) }, "EBADENGINE"],
    ["installs GraphQL.js", { "package/package.json": library({ dependencies: { graphql: "17.2.0" }, peerDependencies: { effect: "4.2.2" } }) }, "installs GraphQL.js"],
    ["installs a second Effect", { "package/package.json": library({ dependencies: { effect: "4.2.1" } }) }, "has 2 copies of effect"],
    ["does not use the archive", {
      "example/README.md": readme.replace("=file:effect-graphql.tgz", "=file:src/library"),
      "example/src/library/package.json": library({ peerDependencies: { effect: "4.2.2" } })
    }, "does not use the archive"]
  ])("rejects an example that %s", async (_name, files, problem) => {
    const { check, pid } = fixture(files)
    await expect(check()).rejects.toThrow(problem)
    expect(existsSync(pid)).toBe(false)
  })
})
