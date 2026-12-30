import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { runIn, start } from "./example.ts"

const between = (text: string, from: string, to: string): string => {
  const first = text.indexOf(from)
  const last = text.indexOf(to, first)
  if (first < 0 || last < 0) throw new Error(`The README has no text from ${JSON.stringify(from)} to ${JSON.stringify(to)}`)
  return text.slice(first, last)
}
const block = (text: string, language: string): string => {
  const found = new RegExp(`\`\`\`${language}\\n([^]*?)\`\`\``).exec(text)?.[1]
  if (found === undefined) throw new Error(`The README has no block of ${language} where one belongs`)
  return found
}

/** What the README of the library says about its first server: the commands, the program, a request and its response. */
export const readQuickstart = (readme: string) => {
  const section = between(readme, "## Serve it over HTTP\n", "\n`route` takes the options")
  const first = block(between(readme, "## Run a query\n", "## What a document can use\n"), "ts")
  const install = between(readme, "## Install\n", "## Run a query\n")
  const [platform = "", ...afterInstall] = section.split("```sh\n").slice(1)
  const request = afterInstall.join("```sh\n")
  return {
    install: `${[...install.matchAll(/```sh\n([^]*?)```/g)].map(([, command]) => command).join("")}${platform.split("```")[0]}`,
    tsconfig: block(install, "json"),
    // Without `program`, `result` and the last line, as it says.
    program: first.replace(between(first, "const program =", "const users ="), "").replace(/const result = [^]*$/, "") + block(section, "ts"),
    request: request.split("```")[0] ?? "",
    response: block(request, "json")
  }
}

/** Follows the README of the library in an empty directory, up to a response of the server. */
export const checkQuickstart = async (tarball: string, effect: string): Promise<void> => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "effect-graphql-quickstart-")))
  const clean = () => rmSync(directory, { recursive: true, force: true })
  process.once("exit", clean)
  try {
    const run = runIn(directory)
    const { install, program, request, response, tsconfig } = readQuickstart(run("tar", ["-xzOf", tarball, "package/README.md"]))
    const wantedPort = "port: 4000"
    if (!program.includes(wantedPort)) throw new Error("The server of the README has another port than its request")
    writeFileSync(join(directory, "package.json"), `{ "name": "quickstart", "private": true, "type": "module" }`)
    writeFileSync(join(directory, "server.ts"), program.replace(wantedPort, "port: 0"))
    // The archive takes the place of the release, and a range the place of the newest version, so that both packages of Effect fit together.
    run("sh", ["-ec", install.replace("@nkootstra/effect-graphql@beta", JSON.stringify(tarball)).replaceAll("@^4.2.2", `@${effect}`)])
    writeFileSync(join(directory, "tsconfig.json"), tsconfig)
    run("npx", ["tsc"])
    const server = await start(directory, process.execPath, ["server.ts"])
    try {
      const answer = run("sh", ["-ec", `${request.trim()} -sS --max-time 10`.replace("http://127.0.0.1:4000", server.url)])
      if (`${answer}\n` !== response) throw new Error(`The server of the README answers ${answer}, and not ${response}`)
    } finally {
      await server.stop()
    }
  } finally {
    process.off("exit", clean)
    clean()
  }
}
