import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import type { Coverage } from "../../scripts/conformance/coverage.ts"
import { disagreements, outcomeProblems } from "./agreement.ts"
import { loadCorpus } from "./corpus.ts"
import { runNative } from "./engines.ts"
import { hasExpectedReason, isRefusedAs, loadReasons } from "./exceptions.ts"
import { differences, type ExpectedOutcome, type Outcome, readResponse } from "./outcome.ts"
import { makeRecorder } from "./recorder.ts"

const cases = loadCorpus()
const golden = cases.find(({ id }) => id === "execution.alias.list.nullableItem")
if (golden === undefined) throw new Error("The golden case is missing from the corpus")
const correct: Outcome = {
  phase: "execute",
  data: { health: "ok", team: [{ name: "Ada" }, null] },
  errors: [{ path: ["team", 1, "name"], locations: [{ line: 1, column: 24 }] }],
  calls: ["Query.health", "Query.users", "User.name", "User.name"]
}

const { outside, rules } = JSON.parse(readFileSync(join(import.meta.dirname, "coverage.json"), "utf8")) as Coverage
const isOutside = new Set(outside.map((item) => item.case))
const inside = cases.filter(({ id }) => !isOutside.has(id))
const native = runNative(cases)
const nativeOutcome = (id: string): Outcome => {
  const outcome = native.outcomes[id]
  if (outcome === undefined) throw new Error(`The library refused ${id}: ${native.refused?.[id] ?? "it did not run"}`)
  return outcome
}

describe("native engine", () => {
  it.each(inside.map((input) => [input.id, input] as const))("%s", (id, { expected }) => {
    expect(differences(expected, nativeOutcome(id))).toEqual([])
  })
})

describe("native engine: rejected cases", () => {
  const reasons = loadReasons("native")

  it("are rejected for the reason that the case is about", () => {
    const rejected = Object.entries(native.outcomes).filter(([, { phase }]) => phase !== "execute")
    expect(rejected.map(([id]) => id).toSorted()).toEqual(Object.keys(reasons).toSorted())
    for (const [id, outcome] of rejected) expect(hasExpectedReason(id, outcome, reasons), `${id}: ${outcome.reason}`).toBe(true)
  })

  it("are not accepted for another reason", () => {
    const outcome = { ...nativeOutcome("validation.leaf.selection"), reason: `The type "Query" has no field "aa"` }
    expect(hasExpectedReason("validation.leaf.selection", outcome, reasons)).toBe(false)
  })
})

// The engine stops when a resolver of a refused document ran.
describe("native engine: cases that need a feature it does not have", () => {
  it("are the only ones that it refuses", () => {
    expect(Object.keys(native.refused ?? {}).toSorted()).toEqual([...isOutside].toSorted())
  })

  it.each(outside.map((item) => [item.case, item.needs] as const))("%s", (id, needs) => {
    expect(native.outcomes[id]).toBeUndefined()
    expect(isRefusedAs(needs, native.refused?.[id]), native.refused?.[id] ?? "it was not refused").toBe(true)
  })
})

describe("harness only: schemas that the library cannot declare", () => {
  it.each([
    ["a type that nothing refers to", "type Query { a: Int } union U = Query", "the type U, which nothing refers to"],
    ["interfaces on Query", "interface N { a: Int } type Query implements N { a: Int }", "a description, directives or interfaces on Query"],
    ["a description of Mutation", "type Query { a: Int } \"Writes\" type Mutation { a: Int }", "a description, directives or interfaces on Mutation"],
    ["another name for the type of a mutation", "schema { query: Query mutation: Write } type Query { a: Int } type Write { a: Int }", "the type Write for the operation mutation"]
  ])("are refused, and not run as another schema: %s", (id, schema, needs) => {
    const report = runNative([{ id, schema, document: "{ a }" }])
    expect(report.outcomes[id]).toBeUndefined()
    expect(report.refused?.[id]).toContain(needs)
  })
})

// These tests show that the comparison accepts a correct outcome and notices
// each way in which one can be wrong.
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

describe("the cases of the validation rules", () => {
  const phases = new Map(cases.map(({ expected: { phase }, id }) => [id, phase]))
  const applicable = rules.filter(({ applies, capability }) => applies && capability === "validation")

  it.each(applicable.map(({ cases: ids, id, section }) => [section, id, ids] as const))("have a document that breaks %s, %s, and one that does not", (_section, _id, ids) => {
    const found = new Set(ids.map((id) => phases.get(id)))
    expect([found.has("validate"), found.has("execute")]).toEqual([true, true])
  })
})

describe("harness only: refusals", () => {
  it("have to be the whole message of one error", () => {
    const refusal = "1:3 Fragments are not supported yet\n2:1 Directives are not supported yet"
    expect(isRefusedAs("Directives are not supported yet", refusal)).toBe(true)
    expect(isRefusedAs("The schema needs enums", "The schema needs enums")).toBe(true)
    expect(isRefusedAs("Fragments are not supported", refusal)).toBe(false)
    expect(isRefusedAs("Fragments are not supported yet")).toBe(false)
  })
})

describe("harness only: responses", () => {
  it("reads what the comparison needs", () => {
    const error = { message: "no", path: ["a"], locations: [{ line: 1, column: 3 }], extensions: {} }
    expect(readResponse("one", { errors: [error, { message: "no" }], data: null, extensions: {} })).toEqual({
      data: null,
      errors: [{ path: ["a"], locations: [{ line: 1, column: 3 }] }, {}]
    })
    expect(readResponse("one", { data: {} })).toEqual({ data: {}, errors: [] })
  })

  it.each<readonly [string, object]>([
    ["an empty list of errors", { data: {}, errors: [] }],
    ["neither data nor errors", {}],
    ["an unknown entry", { data: {}, extra: true }],
    ["an error without a message", { data: null, errors: [{ path: ["a"] }] }],
    ["an unknown entry in an error", { data: null, errors: [{ message: "no", code: 1 }] }],
    ["errors that are not a list", { data: null, errors: {} }],
    ["locations that are not a list", { data: null, errors: [{ message: "no", locations: "oops" }] }],
    ["an empty list of locations", { data: null, errors: [{ message: "no", locations: [] }] }],
    ["a location without a column", { data: null, errors: [{ message: "no", locations: [{ line: 1 }] }] }],
    ["a location before the first line", { data: null, errors: [{ message: "no", locations: [{ line: 0, column: 1 }] }] }],
    ["a location that is null", { data: null, errors: [{ message: "no", locations: [null] }] }],
    ["a path that is not a list", { data: null, errors: [{ message: "no", path: "a" }] }],
    ["a path with a negative index", { data: null, errors: [{ message: "no", path: ["a", -1] }] }],
    ["extensions that are a number", { data: {}, extensions: 1 }],
    ["extensions that are null", { data: {}, extensions: null }],
    ["extensions that are a list", { data: {}, extensions: [] }],
    ["extensions of an error that are null", { data: null, errors: [{ message: "no", extensions: null }] }]
  ])("rejects a response with %s", (_name, response) => {
    expect(() => readResponse("one", response)).toThrow("one returned a malformed response")
  })
})

const at = (column: number, ...path: ReadonlyArray<string | number>) => ({ path, locations: [{ line: 1, column }] })

const problems = (left: Outcome, right: Outcome) =>
  [...disagreements(left, right), ...outcomeProblems(left, left.complete), ...outcomeProblems(right, left.complete)]
/** The calls of an outcome, each with the call that returned its object, and the position in its list. */
const ran = (...calls: ReadonlyArray<readonly [call: string, ...origin: ReadonlyArray<number>]>) => ({
  calls: calls.map(([call]) => call),
  origins: calls.map(([, ...origin]) => origin)
})

describe("harness only: agreement of two engines", () => {
  // { a b }, where Query.a fails.
  const direct: Outcome = {
    phase: "execute",
    data: { a: null, b: 1 },
    errors: [at(3, "a")],
    ...ran(["Query.a"], ["Query.b"]),
    complete: {
      data: { a: null, b: 1 },
      needsError: [["a"]],
      calls: [{ call: "Query.a", path: ["a"] }, { call: "Query.b", path: ["b"] }],
      errors: [{ ...at(3, "a"), nulls: ["a"] }]
    }
  }
  // { b user { a b c { d } } }, where User.a and User.b fail and cannot be null. User.c can, and Item.d fails in it.
  const around: Outcome = {
    phase: "execute",
    data: { b: 1, user: null },
    errors: [at(10, "user", "a")],
    ...ran(["Query.b"], ["Query.user"], ["User.a", 1]),
    complete: {
      data: { b: 1, user: { a: null, b: null, c: [{ d: null }, { d: 2 }] } },
      needsError: [["user", "a"], ["user", "b"], ["user", "c", 0, "d"]],
      calls: [
        { call: "Query.b", path: ["b"] },
        { call: "Query.user", path: ["user"] },
        { call: "User.a", path: ["user", "a"] },
        { call: "User.b", path: ["user", "b"] },
        { call: "User.c", path: ["user", "c"] },
        { call: "Item.d", path: ["user", "c", 0, "d"] },
        { call: "Item.d", path: ["user", "c", 1, "d"] }
      ],
      errors: [
        { ...at(10, "user", "a"), nulls: ["user"] },
        { ...at(12, "user", "b"), nulls: ["user"] },
        { ...at(18, "user", "c", 0, "d"), nulls: ["user", "c"] }
      ]
    }
  }
  // { fail user { a: lead { id } b: lead { name } } }, where Query.fail cannot be null.
  const aliases: Outcome = {
    phase: "execute",
    data: null,
    errors: [at(3, "fail")],
    ...ran(["Query.fail"]),
    complete: {
      data: { fail: null, user: { a: { id: "1" }, b: { name: "Ada" } } },
      needsError: [["fail"]],
      calls: [
        { call: "Query.fail", path: ["fail"] },
        { call: "Query.user", path: ["user"] },
        { call: "User.lead", path: ["user", "a"] },
        { call: "User.id", path: ["user", "a", "id"] },
        { call: "User.lead", path: ["user", "b"] },
        { call: "User.name", path: ["user", "b", "name"] }
      ],
      errors: [{ ...at(3, "fail"), nulls: [] }]
    }
  }
  const invalid: Outcome = { phase: "validate", errors: [{ locations: [{ line: 1, column: 3 }] }], calls: [] }
  const wrong: Outcome = { ...invalid, phase: "request" }

  it.each<readonly [string, Outcome, Outcome]>([
    ["the same outcome", direct, direct],
    ["resolvers in another order", direct, { ...direct, ...ran(["Query.b"], ["Query.a"]) }],
    ["another failed field below the same null", around, { ...around, errors: [at(12, "user", "b")], ...ran(["Query.b"], ["Query.user"], ["User.b", 1]) }],
    ["more errors below the same null", around, {
      ...around,
      errors: [at(10, "user", "a"), at(12, "user", "b")],
      ...ran(["Query.b"], ["Query.user"], ["User.b", 1], ["User.a", 1])
    }],
    ["resolvers inside the null that ran before the error", around, {
      ...around,
      ...ran(["Query.b"], ["Query.user"], ["User.c", 1], ["Item.d", 2, 1], ["User.a", 1])
    }],
    ["an error that makes a field inside the null null", around, {
      ...around,
      errors: [...around.errors, at(18, "user", "c", 0, "d")],
      ...ran(["Query.b"], ["Query.user"], ["User.c", 1], ["Item.d", 2, 0], ["User.a", 1])
    }],
    ["calls of one field with other children, in another order", aliases, {
      ...aliases,
      ...ran(["Query.user"], ["User.lead", 0], ["User.lead", 0], ["User.name", 1], ["User.id", 2], ["Query.fail"])
    }],
    ["the second of two calls of one field", aliases, { ...aliases, ...ran(["Query.user"], ["User.lead", 0], ["User.name", 1], ["Query.fail"]) }],
    ["more violations of one document", invalid, { ...invalid, errors: [...invalid.errors, { locations: [{ line: 1, column: 5 }] }] }],
    ["a wrong variable that is reported twice", wrong, { ...wrong, errors: [...wrong.errors, ...wrong.errors] }]
  ])("accepts %s", (_name, left, right) => {
    expect(problems(left, right)).toEqual([])
    expect(problems(right, left)).toEqual([])
  })

  it.each<readonly [string, Outcome, Outcome, string]>([
    ["another phase", invalid, wrong, "phase"],
    ["reordered response keys", direct, { ...direct, data: { b: 1, a: null } }, "data"],
    ["a null in another place", direct, { ...direct, data: { a: null, b: null }, errors: [at(3, "a"), at(5, "b")] }, "data"],
    ["another location of a wrong variable", wrong, { ...wrong, errors: [{ locations: [{ line: 1, column: 4 }] }] }, "locations"]
  ])("rejects %s", (_name, left, right, what) => {
    expect(problems(left, right).join("\n")).toMatch(new RegExp(`^${what}: `, "m"))
    expect(problems(right, left)).not.toEqual([])
  })

  // mutation { a { x } b c }, where Mutation.c fails and cannot be null.
  const serial: Outcome = {
    phase: "execute",
    data: null,
    errors: [at(21, "c")],
    ...ran(["Mutation.a"], ["A.x", 0], ["Mutation.b"], ["Mutation.c"]),
    complete: {
      data: { a: { x: 1 }, b: 2, c: null, d: 4 },
      needsError: [["c"]],
      calls: [
        { call: "Mutation.a", path: ["a"] },
        { call: "A.x", path: ["a", "x"] },
        { call: "Mutation.b", path: ["b"] },
        { call: "Mutation.c", path: ["c"] },
        { call: "Mutation.d", path: ["d"] }
      ],
      errors: [{ ...at(21, "c"), nulls: [] }]
    }
  }

  it("compares requests in which a condition of a root field is null", () => {
    // query ($on: Boolean = true) { a @include(if: $on) }, with null for the variable
    const refused: Outcome = {
      phase: "execute",
      data: null,
      errors: [{ locations: [{ line: 1, column: 46 }] }],
      ...ran(),
      complete: { data: null, needsError: [], calls: [], errors: [{ locations: [{ line: 1, column: 46 }], nulls: [] }] }
    }
    expect(problems(refused, refused)).toEqual([])
    expect(problems(refused, { ...refused, errors: [{ locations: [{ line: 1, column: 45 }] }] })).not.toEqual([])
    expect(problems(refused, { ...refused, errors: [] })).not.toEqual([])
    expect(problems(refused, { ...refused, data: {} })).not.toEqual([])
    expect(problems(refused, { ...refused, ...ran(["Query.a"]) })).not.toEqual([])
  })

  it("accepts a mutation that stops after an error, or goes on in order", () => {
    expect(problems(serial, serial)).toEqual([])
    expect(problems(serial, { ...serial, ...ran(["Mutation.a"], ["A.x", 0], ["Mutation.b"], ["Mutation.c"], ["Mutation.d"]) })).toEqual([])
  })

  it.each<readonly [string, Partial<Outcome>, string]>([
    ["starts a root field before one below the root field before it", ran(["Mutation.a"], ["Mutation.b"], ["A.x", 0], ["Mutation.c"]), "starts before the one before it has ended"],
    ["runs its root fields in another order", ran(["Mutation.b"], ["Mutation.a"], ["A.x", 1], ["Mutation.c"]), "do not start in the order"],
    ["leaves out a root field before the last one", ran(["Mutation.a"], ["A.x", 0], ["Mutation.c"]), "do not start in the order"]
  ])("rejects a mutation that %s", (_name, change, problem) => {
    expect(problems(serial, { ...serial, ...change }).join("\n")).toContain(problem)
  })

  // Each outcome is compared with itself as well, because two engines can make the same mistake.
  it.each<readonly [string, Outcome, string]>([
    ["a rejection with null data", { ...wrong, data: null }, "data: a rejected request"],
    ["a rejection without an error", { ...invalid, errors: [] }, "errors: a rejected request has none"],
    ["a rejection with a path", { ...invalid, errors: [...invalid.errors, { path: ["ghost"] }] }, "errors: a rejected request has one with a path"],
    ["a resolver that ran for a rejected document", { ...invalid, calls: ["Query.a"] }, `calls: ["Query.a"] ran for a rejected request`],
    ["a null that needs an error without a possible one", {
      phase: "execute",
      data: { count: null },
      errors: [],
      ...ran(["Query.count"]),
      complete: { data: { count: null }, needsError: [["count"]], calls: [{ call: "Query.count", path: ["count"] }], errors: [] }
    }, `complete: its errors are at [], but the nulls that need one at ["[\\"count\\"]"]`],
    ["an error where null is allowed", {
      phase: "execute",
      data: { grid: [null] },
      errors: [at(3, "grid", 0)],
      ...ran(["Query.grid"]),
      complete: { data: { grid: [null] }, needsError: [], calls: [{ call: "Query.grid", path: ["grid"] }], errors: [{ ...at(3, "grid", 0), nulls: ["grid", 0] }] }
    }, `complete: its errors are at ["[\\"grid\\",0]"], but the nulls that need one at []`],
    ["null data that nothing explains", {
      phase: "execute",
      data: null,
      errors: [],
      ...ran(["Query.count"]),
      complete: { data: null, needsError: [], calls: [{ call: "Query.count", path: ["count"] }], errors: [] }
    }, "complete: nothing explains that all of the data is null"],
    ["a null without an error", { ...around, errors: [] }, `errors: none of them makes ["user"] null`],
    ["an error that is missing", { ...direct, errors: [] }, `errors: none of them makes ["a"] null`],
    ["an error that is missing next to another one", {
      ...direct,
      complete: { data: { a: [1] }, needsError: [["a"], ["a", 0]], calls: direct.complete?.calls ?? [], errors: [{ ...at(3, "a"), nulls: ["a"] }, { ...at(3, "a", 0), nulls: ["a"] }] },
      errors: [at(3, "a", 0)]
    }, `errors: ["a"] is missing`],
    ["an error where the data has a value", { ...direct, errors: [at(3, "a"), at(5, "b")] }, "is not possible"],
    ["an error for a key that the data does not have", { ...direct, errors: [at(3, "a"), at(5, "c")] }, "is not possible"],
    ["another location of an error", { ...direct, errors: [at(4, "a")] }, "is not possible"],
    ["an error that is reported twice", { ...direct, errors: [at(3, "a"), at(3, "a")] }, "errors: one place has two"],
    ["two errors for one place with other locations", { ...direct, errors: [at(3, "a"), at(5, "a")] }, "errors: one place has two"],
    ["an error without a path", { ...direct, errors: [{ locations: [{ line: 1, column: 3 }] }] }, "errors: one has no path"],
    ["a propagated error that is reported twice", { ...around, errors: [...around.errors, ...around.errors] }, "errors: one place has two"],
    ["a propagated error at a place that does not exist", { ...around, errors: [...around.errors, at(10, "user", "a", 99)] }, "is not possible"],
    ["another location of a propagated error", { ...around, errors: [at(11, "user", "a")] }, "is not possible"],
    ["a null that its only error cannot make", {
      ...around,
      errors: [at(18, "user", "c", 0, "d")],
      ...ran(["Query.b"], ["Query.user"], ["User.c", 1], ["Item.d", 2, 0])
    }, `errors: none of them makes ["user"] null`],
    ["a value around a null that has to be null", { ...around, data: { b: 1, user: { a: null } } }, `data: {"b":1,"user":{"a":null}} has to be {"b":1,"user":null}`],
    ["a null for a field that did not fail", { ...direct, data: { a: null, b: null } }, `data: {"a":null,"b":null} has to be {"a":null,"b":1}`],
    ["a missing key", { ...direct, data: { a: null } }, "data: "],
    ["null data without an error that makes it", { ...direct, data: null }, "data: "],
    ["a resolver that did not run", { ...direct, ...ran(["Query.a"]) }, "calls: "],
    ["a resolver outside the null that did not run", { ...around, ...ran(["Query.user"], ["User.a", 0]) }, "calls: "],
    ["the resolver of a reported error that did not run", { ...around, ...ran(["Query.b"], ["Query.user"]) }, "calls: "],
    ["a resolver that failed without a report of its error", { ...around, ...ran(["Query.b"], ["Query.user"], ["User.b", 1], ["User.a", 1]) }, "calls: "],
    ["a resolver inside the null that ran twice", { ...around, ...ran(["Query.b"], ["Query.user"], ["User.a", 1], ["User.c", 1], ["User.c", 1]) }, "calls: "],
    ["a resolver for the same item twice", {
      ...around,
      errors: [...around.errors, at(18, "user", "c", 0, "d")],
      ...ran(["Query.b"], ["Query.user"], ["User.a", 1], ["User.c", 1], ["Item.d", 3, 0], ["Item.d", 3, 0])
    }, "calls: "],
    ["a resolver that no field selects", { ...around, ...ran(["Query.b"], ["Query.user"], ["User.a", 1], ["User.d", 1]) }, "calls: "],
    ["a resolver that got the object of another field", { ...around, ...ran(["Query.b"], ["Query.user"], ["User.a", 1], ["Item.d", 1, 1]) }, "calls: "],
    ["children of two calls of a field that ran once", {
      ...aliases,
      ...ran(["Query.user"], ["User.lead", 0], ["User.id", 1], ["User.name", 1], ["Query.fail"])
    }, "calls: "],
    ["a resolver that ran before the one that returned its object", { ...around, ...ran(["Query.b"], ["User.a", 2], ["Query.user"]) }, "calls: one ran before"],
    ["calls without their origins", { ...direct, origins: [] }, "calls: one ran before"]
  ])("rejects %s, also when both engines do it", (_name, wrongOne, problem) => {
    expect(problems(wrongOne, wrongOne).join("\n")).toContain(problem)
  })

  it("ignores the order of the locations of an error", () => {
    const [one, other] = [{ line: 1, column: 3 }, { line: 2, column: 1 }]
    const withLocations = (...locations: ReadonlyArray<typeof one>): Outcome => ({ ...direct, errors: [{ path: ["a"], locations }] })
    const complete = { data: { a: null, b: 1 }, needsError: [["a"]], calls: direct.complete?.calls ?? [], errors: [{ path: ["a"], locations: [one, other], nulls: ["a"] }] }
    expect(outcomeProblems(withLocations(other, one), complete)).toEqual([])
    expect(outcomeProblems(withLocations(one), complete)).not.toEqual([])
  })

  it("does not trust an execution when nothing says what is possible", () => {
    expect(outcomeProblems(around, undefined)).toEqual(["complete: nothing says which errors and resolvers are possible"])
  })
})

describe("harness only: recorder", () => {
  it("knows which call returned an object, also when two calls return the same one", () => {
    const { onCall, take } = makeRecorder()
    const user = { name: "Ada" }
    const one = onCall("Query.a", {})(user)
    const [, two] = onCall("Query.b", {})([user, user]) as ReadonlyArray<unknown>
    onCall("User.name", two)
    onCall("User.name", one)
    onCall("User.name", one)
    expect(take()).toEqual({ calls: ["Query.a", "Query.b", "User.name", "User.name", "User.name"], origins: [[], [], [1, 1], [0], [0]] })
    expect(take()).toEqual({ calls: [], origins: [] })
  })

  it("continues what waits for a call in a later turn, before or after that call, once", async () => {
    const { onCall, whenCalled } = makeRecorder()
    const resumed: Array<string> = []
    whenCalled("Query.a", () => resumed.push("waited"))
    whenCalled("Query.b", () => resumed.push("never"))
    expect(resumed).toEqual([])
    onCall("Query.a", {})
    onCall("Query.a", {})
    whenCalled("Query.a", () => resumed.push("called before"))
    expect(resumed).toEqual([])
    await new Promise((done) => {
      setImmediate(done)
    })
    expect(resumed).toEqual(["waited", "called before"])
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
