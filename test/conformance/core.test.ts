import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import { loadCorpus } from "./corpus.ts"
import { differences, type ExpectedOutcome, type Outcome } from "./outcome.ts"

// There is no engine yet, so these tests only show that the comparison accepts
// a correct outcome and notices each way in which one can be wrong.

const golden = loadCorpus().find(({ id }) => id === "execution.alias.list.nullableItem")
if (golden === undefined) throw new Error("The golden case is missing from the corpus")
const correct: Outcome = {
  phase: "execute",
  data: { health: "ok", team: [{ name: "Ada" }, null] },
  errors: [{ path: ["team", 1, "name"], locations: [{ line: 1, column: 24 }] }],
  calls: ["Query.health", "Query.users", "User.name", "User.name"]
}

describe("harness only: outcome comparison", () => {
  it("accepts a correct outcome", () => {
    expect(differences(golden.expected, correct)).toEqual([])
  })

  it.each<readonly [string, Partial<Outcome>, string]>([
    ["a dropped alias", { data: { health: "ok", users: [{ name: "Ada" }, null] } }, "data"],
    ["reordered response keys", { data: { team: [{ name: "Ada" }, null], health: "ok" } }, "data"],
    ["null instead of a list with a null item", { data: { health: "ok", team: null } }, "data"],
    ["a schema name in the error path", { errors: [{ path: ["users", 1, "name"], locations: [{ line: 1, column: 24 }] }] }, "errors"],
    ["a wrong error location", { errors: [{ path: ["team", 1, "name"], locations: [{ line: 1, column: 3 }] }] }, "errors"],
    ["a repeated error", { errors: [...correct.errors, ...correct.errors] }, "errors"],
    ["a missing error", { errors: [] }, "errors"],
    ["an error without a location", { errors: [{ path: ["team", 1, "name"] }] }, "errors"],
    ["a resolver that ran twice", { calls: [...correct.calls, "User.name"] }, "calls"],
    ["another phase", { phase: "validate" }, "phase"]
  ])("rejects %s", (_name, change, field) => {
    const found = differences(golden.expected, { ...correct, ...change })
    expect(found).toHaveLength(1)
    expect(found[0]).toMatch(new RegExp(`^${field}: `))
  })

  it("tells null data from absent data", () => {
    const failed: Outcome = { phase: "request", errors: [], calls: [] }
    expect(differences(failed, { ...failed, data: null })).toEqual(["data: expected no data key, got null"])
  })

  const first = { path: ["a"], locations: [{ line: 1, column: 3 }] }
  const second = { path: ["b"], locations: [{ line: 1, column: 5 }] }
  const siblings: Outcome = { phase: "execute", data: null, errors: [first, second], calls: ["Query.a", "Query.b"] }

  it("accepts sibling errors and resolvers in any order", () => {
    expect(differences(siblings, { ...siblings, errors: [second, first], calls: ["Query.b", "Query.a"] })).toEqual([])
  })

  it("requires the order of serial resolvers", () => {
    const serial: ExpectedOutcome = { ...siblings, callOrder: "serial" }
    expect(differences(serial, siblings)).toEqual([])
    expect(differences(serial, { ...siblings, calls: ["Query.b", "Query.a"] }).join()).toContain("calls: ")
  })

  it("accepts a cancelled sibling, but not a response without any error", () => {
    const cancellable: ExpectedOutcome = {
      ...siblings,
      errors: [{ ...first, raisedBy: "Query.a" }, { ...second, raisedBy: "Query.b" }],
      optionalCalls: ["Query.a", "Query.b"]
    }
    expect(differences(cancellable, siblings)).toEqual([])
    expect(differences(cancellable, { ...siblings, errors: [second], calls: ["Query.b"] })).toEqual([])
    expect(differences(cancellable, { ...siblings, errors: [], calls: [] }).join()).toContain("at least one of")
    expect(differences(cancellable, { ...siblings, errors: [first, first] }).join()).toContain("unexpected")
  })

  it("rejects a response that loses the error of a sibling that ran", () => {
    const cancellable: ExpectedOutcome = { ...siblings, errors: [first, { ...second, raisedBy: "Query.b" }], optionalCalls: ["Query.b"] }
    expect(differences(cancellable, { ...siblings, errors: [first], calls: ["Query.a"] })).toEqual([])
    expect(differences(cancellable, { ...siblings, errors: [first] }).join()).toContain("errors: missing")
    expect(differences(cancellable, { ...siblings, calls: ["Query.a"] }).join()).toContain("unexpected")
  })

  it("lets an optional call disappear once, not every call of that resolver", () => {
    const list: ExpectedOutcome = { ...siblings, calls: ["Query.a", "Query.b", "Query.b"], optionalCalls: ["Query.b"] }
    expect(differences(list, siblings)).toEqual([])
    expect(differences(list, { ...siblings, calls: ["Query.a"] }).join()).toContain("calls: ")
  })

  it("checks the serial order of optional resolvers too", () => {
    const serial: ExpectedOutcome = { ...siblings, callOrder: "serial", optionalCalls: ["Query.b"] }
    expect(differences(serial, { ...siblings, calls: ["Query.a"] })).toEqual([])
    expect(differences(serial, { ...siblings, calls: ["Query.b", "Query.a"] }).join()).toContain("calls: ")
  })

  it("leaves only the marked location open", () => {
    const open: ExpectedOutcome = { ...siblings, errors: [{ path: ["a"], locations: "unspecified" }, second] }
    const moved = [{ line: 9, column: 9 }]
    expect(differences(open, { ...siblings, errors: [{ ...first, locations: moved }, second] })).toEqual([])
    expect(differences(open, { ...siblings, errors: [first, { ...second, locations: moved }] }).join()).toContain("errors: ")
  })

  it("ignores the order of a marked list only", () => {
    const listed: ExpectedOutcome = { ...siblings, data: { any: [1, 2], fixed: [1, 2] }, unorderedLists: ["any"] }
    expect(differences(listed, { ...siblings, data: { any: [2, 1], fixed: [1, 2] } })).toEqual([])
    expect(differences(listed, { ...siblings, data: { any: [1, 2], fixed: [2, 1] } }).join()).toContain("data: ")
    expect(differences(listed, { ...siblings, data: { any: [1], fixed: [1, 2] } }).join()).toContain("data: ")
  })
})

describe("harness only: corpus", () => {
  it.each<readonly [string, Partial<ExpectedOutcome>, string]>([
    ["an optional call that is not expected", { optionalCalls: ["Query.c"] }, "optional: Query.c"],
    ["an error of a call that is not optional", { errors: [{ raisedBy: "Query.a" }] }, "optional: Query.a"]
  ])("rejects %s", (_name, change, problem) => {
    const directory = mkdtempSync(join(tmpdir(), "corpus-"))
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
    const input = { id: "one", schema: "", expected: { ...correct, calls: ["Query.a"], errors: [], ...change } }
    writeFileSync(join(directory, "one.json"), JSON.stringify([input]))
    expect(() => loadCorpus(directory)).toThrow(problem)
  })
})
