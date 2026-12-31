import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { readQuickstart } from "../../scripts/package/quickstart.ts"
import { repositoryRoot } from "./support.ts"

const fenced = (language: string, text: string) => `\`\`\`${language}\n${text}\`\`\`\n`
const readme = `## Install

${fenced("sh", "npm install library\n")}
${fenced("sh", "npm install compiler\n")}
${fenced("json", "{ \"strict\": true }\n")}
## Run a query

${fenced("ts", "const api = 1\n\nconst program = 2\n\nconst users = 3\n\nconst result = 4\nconsole.log(result)\n")}
This prints:

${fenced("json", "4\n")}
## What a document can use

## Serve it over HTTP

${fenced("sh", "npm install platform\n")}
Add this:

${fenced("ts", "const server = [api, users]\n")}
Send this:

${fenced("sh", "curl http://127.0.0.1:4000/graphql\n")}
${fenced("json", "{}\n")}
\`route\` takes the options
`

describe("the first program and the first server of the README", () => {
  it("is the first example without its program, and with the server", () => {
    expect(readQuickstart(readme)).toEqual({
      tsconfig: "{ \"strict\": true }\n",
      install: "npm install library\nnpm install compiler\nnpm install platform\n",
      main: "const api = 1\n\nconst program = 2\n\nconst users = 3\n\nconst result = 4\nconsole.log(result)\n",
      output: "4\n",
      program: "const api = 1\n\nconst users = 3\n\nconst server = [api, users]\n",
      request: "curl http://127.0.0.1:4000/graphql\n",
      response: "{}\n"
    })
  })

  it("can be read from the README of the library", () => {
    const { install, main, output, program, request, response } = readQuickstart(readFileSync(join(repositoryRoot, "packages/graphql/README.md"), "utf8"))

    expect(install).toMatch(/^npm install --save-exact @nkootstra\/effect-graphql@beta .*\nnpm install --save-dev typescript @types\/node\nnpm install --save-exact @effect\/platform-node.*\n$/)
    expect(main).toContain("Effect.runPromise")
    expect(output).toBe(response)
    expect(program).toContain("NodeRuntime.runMain")
    expect(program).not.toContain("Effect.runPromise")
    expect(request).toMatch(/^curl http:\/\/127\.0\.0\.1:4000\/graphql /)
    expect(JSON.parse(response)).toEqual({ data: { user: { name: "Ada" } } })
  })

  it.each([
    ["the section about HTTP", "## Serve it over HTTP\n", "The README has no text from"],
    ["a response", "```json\n{}", "The README has no block of json"],
    ["the program of the first example", "const program =", "The README has no text from"]
  ])("cannot be read without %s", (_, text, problem) => {
    expect(() => readQuickstart(readme.replace(text, ""))).toThrow(problem)
  })
})
