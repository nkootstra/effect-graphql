import { expect, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { Shared, Steps } from "../fixtures/steps.ts"

const stepsOf = (cases: ReadonlyArray<Shared>): ReadonlyArray<Steps> => {
  // V8 does not count a call that its optimizer has put in place of the function.
  const exact = ["--no-opt", "--no-maglev"]
  const { error, status, stderr, stdout } = spawnSync(process.execPath, [...exact, fileURLToPath(new URL("../fixtures/steps.ts", import.meta.url))], {
    input: JSON.stringify(cases),
    encoding: "utf8",
    // A test cannot stop a process that it waits for.
    timeout: 25_000,
    killSignal: "SIGKILL"
  })
  if (error !== undefined) throw error
  if (status !== 0) throw new Error(stderr)
  return JSON.parse(stdout) as ReadonlyArray<Steps>
}

const directives = (size: number) => `... ${"@mark ".repeat(size)} { n }`
const unknown = (size: number) => `... on Missing { ${"... { n } ".repeat(size)} }`

// The limit of `selections` does not count these. So when each operation goes through them again, a small document takes very long.
it.each<readonly [type: Shared["type"], what: string, selectionOf: (size: number) => string, messages: ReadonlyArray<string>]>([
  ["query", "directives", directives, []],
  ["mutation", "directives", directives, []],
  ["subscription", "directives", directives, []],
  ["query", "selections on an unknown type", unknown, [`The schema has no type "Missing"`]],
  ["mutation", "selections on an unknown type", unknown, [`The schema has no type "Missing"`]],
  ["subscription", "selections on an unknown type", unknown, ["A subscription has to select a field", `The schema has no type "Missing"`]]
])("each further %s takes the same work to check, however many %s a fragment has that they share", (type, _what, selectionOf, messages) => {
  const [few, many] = stepsOf([10, 1_000].map((size) => ({ type, selection: selectionOf(size) })))
  expect([few?.messages, many?.messages]).toEqual([messages, messages])
  expect(few?.perOperation).toBeGreaterThan(0)
  expect(many?.perOperation).toBe(few?.perOperation)
})
