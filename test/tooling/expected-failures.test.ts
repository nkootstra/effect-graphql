import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { copyRepository, run, writeFiles } from "./support.ts"

/** Runs one project of vitest.config.ts with these contents as its only test file. */
const runProject = (project: string, file: string, contents: string) => {
  const root = copyRepository()
  writeFiles(root, { [file]: `import { describe, expect, it } from "vitest"\n${contents}\n` })
  const { status, stdout, stderr } = run(root, join(root, "node_modules/.bin/vitest"), ["run", "--project", project, file], { CI: "1", NO_COLOR: "1" })
  return { status, output: `${stdout}${stderr}` }
}

describe("a test that is marked to fail", () => {
  it.each([
    ["contracts", "packages/graphql/test/contracts/marked.test.ts"],
    ["http", "packages/graphql/test/http/marked.test.ts"],
    ["core-conformance", "test/conformance/core.test.ts"],
    ["reference-parity", "test/conformance/reference.test.ts"],
    ["http-conformance", "test/conformance/http.test.ts"],
    ["tooling", "test/tooling/marked.test.ts"]
  ])("stops the %s project", (project, file) => {
    const { status, output } = runProject(project, file, `it.fails("is broken", () => expect(1).toBe(2))`)
    expect(output).toContain("A test may not be marked to fail: is broken")
    expect(status).toBe(1)
  })

  it("is found inside a group and among passing tests", () => {
    const { status, output } = runProject("contracts", "packages/graphql/test/contracts/marked.test.ts", `
describe("group", () => {
  it("works", () => expect(1).toBe(1))
  it("is broken", { fails: true }, () => expect(1).toBe(2))
})`)
    expect(output).toContain("A test may not be marked to fail: group > is broken")
    expect(status).toBe(1)
  })

  it("is the only reason: the same file passes without the mark", () => {
    const { status, output } = runProject("contracts", "packages/graphql/test/contracts/marked.test.ts", `it("works", () => expect(1).toBe(1))`)
    expect(output).toContain("1 passed")
    expect(status).toBe(0)
  })
})
