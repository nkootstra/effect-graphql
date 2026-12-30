import { describe, expect, it } from "vitest"
import {
  adoptedEditions,
  compareWithBase,
  controls,
  type Coverage,
  capabilityTable,
  groups,
  reconcile,
  type Status,
  missingLimits,
  supportPageMatches,
  type TestResult
} from "../../scripts/conformance/coverage.ts"

const coverage: Coverage = {
  editions: adoptedEditions,
  capabilities: [
    { id: "language", title: "Parsing", milestone: "text queries", status: "partial" },
    { id: "http", title: "HTTP", milestone: "first beta", status: "unimplemented" }
  ],
  rules: [
    { id: "core/Names", section: "2.1.8", capability: "language", applies: true, cases: ["language.names"] },
    { id: "http/POST", section: "4.4", capability: "http", applies: true, cases: ["http.post"] }
  ],
  outside: [],
  outsideExample: [],
  retired: []
}
const known = { corpus: ["language.names"], http: ["http.post"] }
const results: ReadonlyArray<TestResult> = [
  { group: groups.reference, title: "language.names", status: "passed" },
  { group: groups.native, title: "language.names", status: "passed" },
  { group: groups.http, title: "http.post", status: "passed" },
  { group: groups.example, title: "http.post", status: "passed" },
  ...controls.map((control) => ({ ...control, status: "passed" }))
]
const refused = [{ case: "language.names", needs: "names" }]
const withRefusal = results.map((result) => result.group === groups.native ? { ...result, group: groups.outside } : result)
const withStatus = (status: Status): Coverage => ({
  ...coverage,
  capabilities: coverage.capabilities.map((item) => item.id === "language" ? { ...item, status } : item)
})

describe("coverage reconciliation", () => {
  it("accepts a list that matches the cases and the tests", () => {
    expect(reconcile(coverage, known, results)).toEqual([])
  })

  it.each<readonly [string, Parameters<typeof reconcile>, string]>([
    ["a rule listed twice", [{ ...coverage, rules: [...coverage.rules, { id: "core/Names", section: "2.1.8", capability: "language", applies: true, cases: [] }] }, known, results], "rule core/Names is listed twice"],
    ["a case that no rule lists", [coverage, { ...known, corpus: ["language.names", "language.extra"] }, results], "case language.extra belongs to no rule"],
    ["a listed case that does not exist", [coverage, { ...known, http: [] }, results], "case http.post is listed but does not exist"],
    ["a case that did not run", [coverage, known, results.slice(1)], "language.names ran 0 times"],
    ["a case that ran twice", [coverage, known, [...results, ...results]], "language.names ran 2 times"],
    ["a capability without rules", [{ ...coverage, capabilities: [...coverage.capabilities, { id: "federation", title: "Federation", milestone: "none", status: "supported" }] }, known, results], "capability federation has no rules that apply"],
    ["support without a rule that applies", [{ ...withStatus("supported"), rules: coverage.rules.map((rule) => rule.id === "core/Names" ? { ...rule, applies: false, reason: "None.", cases: [] } : rule) }, { ...known, corpus: [] }, results], "capability language has no rules that apply"],
    ["a skipped test", [coverage, known, results.map((result) => ({ ...result, status: "skipped" }))], "is skipped"],
    ["a case without a native run", [coverage, known, results.filter(({ group }) => group !== groups.native)], `language.names ran 0 times in "native engine"`],
    ["support with a case that the library refuses", [{ ...withStatus("supported"), outside: refused }, known, withRefusal], "language is marked as supported, but case language.names did not run with the library"],
    ["a refused case that was not checked", [{ ...withStatus("unimplemented"), outside: refused }, known, results], `language.names ran 0 times in "${groups.outside}"`],
    ["a refused case that does not exist", [{ ...coverage, outside: [{ case: "language.other", needs: "x" }] }, known, results], "case language.other is listed as outside but does not exist"],
    ["a refused case without a reason", [{ ...withStatus("unimplemented"), outside: [{ case: "language.names", needs: " " }] }, known, withRefusal], "case language.names is listed as outside without a reason"],
    ["a case that is refused twice", [{ ...withStatus("unimplemented"), outside: [...refused, ...refused] }, known, withRefusal], "case language.names is listed as outside twice"],
    ["an HTTP case that did not run with the example", [coverage, known, results.filter(({ group }) => group !== groups.example)], `http.post ran 0 times in "${groups.example}"`],
    ["a case outside the example that was not checked", [{ ...coverage, outsideExample: [{ case: "http.post", needs: "x" }] }, known, results], `http.post ran 0 times in "${groups.outsideExample}"`],
    ["a case outside the example that does not exist", [{ ...coverage, outsideExample: [{ case: "http.other", needs: "x" }] }, known, results], "case http.other is listed as outside the example but does not exist"],
    ["a case outside the example without a reason", [{ ...coverage, outsideExample: [{ case: "http.post", needs: " " }] }, known, results], "case http.post is listed as outside the example without a reason"],
    ["a case that is outside the example twice", [{ ...coverage, outsideExample: [{ case: "http.post", needs: "x" }, { case: "http.post", needs: "x" }] }, known, results], "case http.post is listed as outside the example twice"],
    ["partial support for HTTP because the example passes its cases", [{ ...coverage, capabilities: coverage.capabilities.map((item) => ({ ...item, status: "partial" as const })) }, known, results], "capability http is marked as partial, but the library passes none of its cases"],
    ["partial support without a case that passes", [{ ...coverage, outside: refused }, known, withRefusal], "capability language is marked as partial, but the library passes none of its cases"],
    ["a passing case of an unimplemented capability", [withStatus("unimplemented"), known, results], "capability language is marked as unimplemented, but the library passes some of its cases"],
    ["results without one negative control", [coverage, known, results.filter(({ title }) => title !== "rejects a dropped alias")], "rejects a dropped alias ran 0 times"],
    ["a rule without a section", [{ ...coverage, rules: coverage.rules.map((rule) => ({ ...rule, section: "" })) }, known, results], "rule core/Names names no section"],
    ["an HTTP case for a rule of the language", [{ ...coverage, rules: coverage.rules.map((rule) => ({ ...rule, cases: rule.id === "core/Names" ? ["language.names", "http.post"] : [] })) }, known, results], "case http.post does not test the specification of core/Names"],
    ["two rules for one section", [{ ...coverage, rules: [...coverage.rules, { id: "core/Other", section: "2.1.8", capability: "language", applies: true, cases: [] }] }, known, results], "section core 2.1.8 is listed twice"],
    ["a capability without a milestone", [{ ...coverage, capabilities: coverage.capabilities.map((item) => ({ ...item, milestone: "" })) }, known, results], "capability language has no milestone"],
    ["one ID for a core and an HTTP case", [coverage, { ...known, http: ["http.post", "language.names"] }, [...results, { group: groups.http, title: "language.names", status: "passed" }]], "case language.names exists twice"],
    ["a missing edition", [{ ...coverage, editions: {} }, known, results], "editions are {}"],
    ["another edition", [{ ...coverage, editions: { ...adoptedEditions, core: "https://spec.graphql.org/draft/" } }, known, results], "editions are"],
    ["a rule of no edition", [{ ...coverage, rules: [...coverage.rules, { id: "other/Names", section: "1", capability: "http", applies: true, cases: [] }] }, known, results], "rule other/Names belongs to no edition"],
    ["a rule that does not apply for no reason", [{ ...coverage, rules: [...coverage.rules, { id: "core/Notes", section: "1", capability: "http", applies: false, cases: [] }] }, known, results], "rule core/Notes does not apply, so it needs a reason"],
    ["a rule of an unknown capability", [{ ...coverage, capabilities: coverage.capabilities.slice(1) }, known, results], "unknown capability: language"]
  ])("rejects %s", (_name, input, problem) => {
    expect(reconcile(...input).join("\n")).toContain(problem)
  })

  it("accepts support once every case of the capability passed natively", () => {
    expect(reconcile(withStatus("supported"), known, results)).toEqual([])
  })

  it("accepts a case that the library refuses", () => {
    expect(reconcile({ ...withStatus("unimplemented"), outside: refused }, known, withRefusal)).toEqual([])
  })

  it("rejects support for a rule without a case", () => {
    const supported = withStatus("supported")
    const uncovered = { ...supported, rules: [...supported.rules, { id: "core/Comments", section: "2.1.3", capability: "language", applies: true, cases: [] }] }
    expect(reconcile(uncovered, known, results).join("\n")).toContain("rule core/Comments has no case")
  })
})

describe("the support page", () => {
  const table = capabilityTable(coverage)

  it("matches when its first table is the capability table", () => {
    expect(supportPageMatches(`# Support\n\n${table}\n\nMore.\n\n| Node |\n|---|\n`, coverage)).toBe(true)
  })

  it.each([
    ["an extra capability", `${table}\n| Federation | Supported | now |\n`],
    ["an extra capability without a leading bar", `${table}\nFederation | Supported | now\n`],
    ["a missing capability", table.split("\n").slice(0, -1).join("\n")],
    ["another status", table.replace("Partly supported", "Supported")],
    ["no table", "# Support\n"]
  ])("does not match with %s", (_name, page) => {
    expect(supportPageMatches(page, coverage)).toBe(false)
  })
})

const limited = (limit: string): Coverage => ({ ...coverage, rules: coverage.rules.map((rule) => rule.id === "core/Names" ? { ...rule, limit } : rule) })

describe("the limits of rules", () => {
  it("have to be on the support page", () => {
    expect(missingLimits("# Support\n\nNot in arguments.\n", limited("Not in arguments."))).toEqual([])
    expect(missingLimits("# Support\n", limited("Not in arguments."))).toEqual(["core/Names"])
    expect(missingLimits("# Support\n", limited(" "))).toEqual(["core/Names"])
    expect(missingLimits("# Support\n", coverage)).toEqual([])
  })
})

describe("coverage compared with the base", () => {
  it("accepts added coverage", () => {
    expect(compareWithBase({ ...coverage, rules: coverage.rules.slice(1) }, coverage)).toEqual([])
  })

  it("rejects a removed rule and its cases, unless the change says why", () => {
    const current = { ...coverage, rules: coverage.rules.slice(1) }
    expect(compareWithBase(coverage, current)).toEqual([
      "rule core/Names was removed without a reason in `retired`",
      "case of core/Names: language.names was removed without a reason in `retired`"
    ])
    const retired = ["core/Names", "language.names"].map((id) => ({ id, reason: "The section was removed." }))
    expect(compareWithBase(coverage, { ...current, retired })).toEqual([])
  })

  it("does not accept the reason of an earlier change", () => {
    const retired = [{ id: "language.names", reason: "It moved." }]
    const current = { ...coverage, rules: coverage.rules.map((rule) => ({ ...rule, cases: rule.cases.filter((id) => id !== "language.names") })), retired }
    expect(compareWithBase(coverage, current)).toEqual([])
    expect(compareWithBase({ ...coverage, retired }, current)).toEqual([
      "case of core/Names: language.names was removed without a reason in `retired`"
    ])
  })

  it("rejects a case or a rule that moves away from the capability it proved", () => {
    const movedCase = {
      ...coverage,
      rules: [{ id: "core/Names", section: "2.1.8", capability: "language", applies: true, cases: [] }, { id: "http/POST", section: "4.4", capability: "http", applies: true, cases: ["http.post", "language.names"] }]
    }
    expect(compareWithBase(coverage, movedCase)).toEqual([
      "case of core/Names: language.names was removed without a reason in `retired`"
    ])
    const movedRule = { ...coverage, rules: coverage.rules.map((rule) => ({ ...rule, capability: "http" })) }
    expect(compareWithBase(coverage, movedRule)).toEqual([
      "rule core/Names moved from language to http without a reason in `retired`"
    ])
  })

  it("rejects a rule that stops applying, unless the change says why", () => {
    const current = { ...coverage, rules: coverage.rules.map((rule) => ({ ...rule, applies: rule.id !== "core/Names" })) }
    expect(compareWithBase(coverage, current)).toEqual([
      "rule core/Names stopped applying without a reason in `retired`"
    ])
  })

  it.each<readonly [Status, Status]>([["supported", "partial"], ["supported", "unimplemented"], ["partial", "unimplemented"]])(
    "rejects a capability that goes from %s to %s",
    (before, after) => {
      expect(compareWithBase(withStatus(before), withStatus(after))).toEqual([`capability language went from ${before} to ${after}`])
      expect(compareWithBase(withStatus(after), withStatus(before))).toEqual([])
    }
  )

  it("rejects a case that the example no longer passes", () => {
    const current = { ...coverage, outsideExample: [{ case: "http.post", needs: "x" }] }
    expect(compareWithBase(coverage, current)).toEqual([
      "case http.post passed with the example before, and is now listed as outside it"
    ])
    expect(compareWithBase(current, current)).toEqual([])
    // A new case may start outside, and so may every case when the base has no list yet.
    const { outsideExample: _, ...before } = coverage
    expect(compareWithBase(before, current)).toEqual([])
    expect(compareWithBase({ ...coverage, rules: coverage.rules.slice(0, 1) }, current)).toEqual([])
  })

  it("rejects a case that the library no longer passes", () => {
    const base = withStatus("unimplemented")
    expect(compareWithBase(base, { ...base, outside: refused })).toEqual([
      "case language.names passed with the library before, and is now listed as outside"
    ])
    expect(compareWithBase({ ...base, outside: refused }, { ...base, outside: refused })).toEqual([])
    expect(compareWithBase({ ...base, outside: refused }, base)).toEqual([])
  })
})
