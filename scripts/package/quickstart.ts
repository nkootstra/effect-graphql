import { writeFileSync } from "node:fs"
import { join } from "node:path"
import process from "node:process"
import { readBlocks } from "../docs/blocks.ts"
import { inTemporaryDirectory, requireInstalled, runIn, start } from "./example.ts"
import { integrityOf } from "./tarball.ts"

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

/** What the README of the library says about its first program and its first server: the commands, the code, and what each answers. */
export const readQuickstart = (readme: string) => {
  const section = between(readme, "## Serve it over HTTP\n", "\n`route` takes the options")
  const query = between(readme, "## Run a query\n", "## What a document can use\n")
  const install = between(readme, "## Install\n", "## Run a query\n")
  const [platform = "", ...afterInstall] = section.split("```sh\n").slice(1)
  const request = afterInstall.join("```sh\n")
  const response = block(request, "json")
  const blocks = [...readBlocks(query), ...readBlocks(section)]
  const file = (name: string): string => {
    const found = blocks.find((candidate) => candidate.file === name)
    if (found === undefined) throw new Error(`The README has no ${name} where one belongs`)
    return found.text
  }
  return {
    install: `${[...install.matchAll(/```sh\n([^]*?)```/g)].map(([, command]) => command).join("")}${platform.split("```")[0]}`,
    tsconfig: block(install, "json"),
    schema: file("schema.ts"),
    main: file("main.ts"),
    output: block(query, "json"),
    server: file("server.ts"),
    request: request.split("```")[0] ?? "",
    response
  }
}

/** Follows the README of the library in an empty directory, up to a response of the server. */
export const checkQuickstart = (tarball: string, effect: string): Promise<void> =>
  inTemporaryDirectory("quickstart", async (directory) => {
    const run = runIn(directory)
    const { install, main, output, request, response, schema, server: serverFile, tsconfig } = readQuickstart(run("tar", ["-xzOf", tarball, "package/README.md"]))
    const wantedPort = "port: 4000"
    if (!serverFile.includes(wantedPort)) throw new Error("The server of the README has another port than its request")
    writeFileSync(join(directory, "package.json"), `{ "name": "quickstart", "private": true, "type": "module" }`)
    writeFileSync(join(directory, "schema.ts"), schema)
    writeFileSync(join(directory, "main.ts"), main)
    writeFileSync(join(directory, "server.ts"), serverFile.replace(wantedPort, "port: 0"))
    // The archive takes the place of the release, and a range the place of the newest version, so that both packages of Effect fit together.
    run("sh", ["-ec", install.replace("@nkootstra/effect-graphql@beta", JSON.stringify(tarball)).replaceAll("@^4.2.2", `@${effect}`)])
    requireInstalled(directory, integrityOf(tarball))
    writeFileSync(join(directory, "tsconfig.json"), tsconfig)
    run("npx", ["tsc"])
    const printed = run(process.execPath, ["main.ts"])
    if (printed !== output) throw new Error(`The first program of the README prints ${printed}, and not ${output}`)
    const server = await start(directory, process.execPath, ["server.ts"])
    try {
      const answer = run("sh", ["-ec", `${request.trim()} -sS --max-time 10`.replace("http://127.0.0.1:4000", server.url)])
      if (`${answer}\n` !== response) throw new Error(`The server of the README answers ${answer}, and not ${response}`)
    } finally {
      await server.stop()
    }
  })
