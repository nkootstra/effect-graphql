/** The editions this project follows. Adopting another one is a reviewed change of its rules and cases. */
export const adoptedEditions = {
  core: "https://spec.graphql.org/September2026/",
  http: "https://http-spec.graphql.org/September2026/"
} as const

/** The list of rules in test/conformance/coverage.json. */
export interface Coverage {
  readonly editions: Readonly<Record<string, string>>
  readonly capabilities: ReadonlyArray<Capability>
  readonly rules: ReadonlyArray<Rule>
  /**
   * The cases that need a feature that the library does not have. `needs` is what the
   * library says when it refuses the document, or, for a feature of the schema that its
   * API cannot express, what the test adapter says. Every other case has to pass.
   */
  readonly outside: ReadonlyArray<{ readonly case: string; readonly needs: string }>
  /**
   * The HTTP cases that the route in examples/http does not cover, because it or the library lacks a feature. `needs`
   * is the error in the response, or `Accept` when the case is about that header, which the route ignores. Some of these
   * get the expected answer for another reason. The route passes every other HTTP case. That says nothing about the
   * library, which has no HTTP support.
   */
  readonly outsideExample: ReadonlyArray<{ readonly case: string; readonly needs: string }>
  /** Rules and cases that a reviewed change removed, so that the removal is not silent. */
  readonly retired: ReadonlyArray<{ readonly id: string; readonly reason: string }>
}

/** In rising order. */
const statuses = ["unimplemented", "partial", "supported"] as const
export type Status = typeof statuses[number]

export interface Capability {
  readonly id: string
  readonly title: string
  readonly milestone: string
  /** `partial` when some cases pass with the library, and `supported` when every rule has a case and all of them pass. */
  readonly status: Status
}

export interface Rule {
  /** The edition and the anchor of the section, such as `core/Field-Collection`. */
  readonly id: string
  readonly section: string
  readonly capability: string
  /** `false` for a section without requirements for this library. It then needs a reason. */
  readonly applies: boolean
  readonly reason?: string
  /** What the library leaves out of this section, although the cases pass. SUPPORT.md says the same. */
  readonly limit?: string
  readonly cases: ReadonlyArray<string>
}

export interface TestResult {
  readonly group: string
  readonly title: string
  readonly status: string
}

/** The test groups that have to run each kind of case. */
export const groups = {
  reference: "reference only: GraphQL.js agrees with the specification, or differs as recorded",
  http: "harness only: a correct fixture server",
  example: "example only: the route in examples/http",
  outsideExample: "example only: cases that need a feature it does not have",
  native: "native engine",
  outside: "native engine: cases that need a feature it does not have"
} as const

/** Tests that show that a comparison rejects wrong results. Each has to run, so that removing one is not silent. */
export const controls: ReadonlyArray<{ readonly group: string; readonly title: string }> = [
  { group: "harness only: outcome comparison", title: "rejects a dropped alias" },
  { group: "harness only: outcome comparison", title: "tells null data from absent data" },
  { group: "harness only: a wrong fixture server is rejected", title: "mutates-on-get fails http.get.mutation" },
  { group: "harness only: agreement of two engines", title: "rejects a null without an error, also when both engines do it" },
  { group: "generated cases", title: "give the same result with the library and GraphQL.js" },
  { group: "native engine: rejected cases", title: "are not accepted for another reason" },
  { group: "harness only: engine selection", title: "does not fall back to the pinned package" },
  { group: "rejected cases", title: "are not accepted for another reason" },
  { group: "reference exceptions", title: "are rejected when expired" },
  { group: "reference exceptions", title: "are rejected when the case changed after the review" }
]

export interface KnownCases {
  readonly corpus: ReadonlyArray<string>
  readonly http: ReadonlyArray<string>
}

const duplicates = (values: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...new Set(values.filter((value, index) => values.indexOf(value) !== index))]

/** Compares the listed rules with the cases that exist and the tests that ran. */
export const reconcile = (
  coverage: Coverage,
  known: KnownCases,
  results: ReadonlyArray<TestResult>
): ReadonlyArray<string> => {
  const problems: Array<string> = []
  const capabilities = new Map(coverage.capabilities.map((capability) => [capability.id, capability]))
  const listed = coverage.rules.flatMap(({ cases }) => cases)
  const existing = [...known.corpus, ...known.http]
  const outside = coverage.outside.map((item) => item.case)
  const outsideExample = coverage.outsideExample.map((item) => item.case)
  const nativeCases = known.corpus.filter((id) => !outside.includes(id))

  if (JSON.stringify(coverage.editions) !== JSON.stringify(adoptedEditions)) {
    problems.push(`editions are ${JSON.stringify(coverage.editions)}, expected ${JSON.stringify(adoptedEditions)}`)
  }
  for (const { id, section, applies, reason = "", cases } of coverage.rules) {
    if (!/^\d+(\.\d+)*$/.test(section)) problems.push(`rule ${id} names no section`)
    if (!Object.hasOwn(adoptedEditions, id.split("/")[0] ?? "")) problems.push(`rule ${id} belongs to no edition`)
    if (typeof applies !== "boolean") problems.push(`rule ${id} does not say whether it applies`)
    if (applies === false && (reason.trim() === "" || cases.length > 0)) {
      problems.push(`rule ${id} does not apply, so it needs a reason and has no cases`)
    }
  }
  for (const { id: rule, cases } of coverage.rules) {
    const ofEdition = rule.startsWith("http/") ? known.http : known.corpus
    for (const id of cases) {
      if (existing.includes(id) && !ofEdition.includes(id)) problems.push(`case ${id} does not test the specification of ${rule}`)
    }
  }
  for (const id of duplicates(coverage.rules.map((rule) => rule.id))) problems.push(`rule ${id} is listed twice`)
  for (const section of duplicates(coverage.rules.map((rule) => `${rule.id.split("/")[0]} ${rule.section}`))) {
    problems.push(`section ${section} is listed twice`)
  }
  for (const id of duplicates(coverage.capabilities.map((item) => item.id))) problems.push(`capability ${id} is listed twice`)
  for (const id of duplicates(listed)) problems.push(`case ${id} belongs to more than one rule`)
  for (const id of duplicates(existing)) problems.push(`case ${id} exists twice`)
  for (const { case: id, needs } of coverage.outside) if (needs.trim() === "") problems.push(`case ${id} is listed as outside without a reason`)
  for (const id of duplicates(outside)) problems.push(`case ${id} is listed as outside twice`)
  for (const id of outside) if (!known.corpus.includes(id)) problems.push(`case ${id} is listed as outside but does not exist`)
  for (const { case: id, needs } of coverage.outsideExample) if (needs.trim() === "") problems.push(`case ${id} is listed as outside the example without a reason`)
  for (const id of duplicates(outsideExample)) problems.push(`case ${id} is listed as outside the example twice`)
  for (const id of outsideExample) if (!known.http.includes(id)) problems.push(`case ${id} is listed as outside the example but does not exist`)
  for (const id of listed) if (!existing.includes(id)) problems.push(`case ${id} is listed but does not exist`)
  for (const id of existing) if (!listed.includes(id)) problems.push(`case ${id} belongs to no rule`)
  for (const { id, milestone, status } of coverage.capabilities) {
    if (milestone.trim() === "") problems.push(`capability ${id} has no milestone`)
    if (!coverage.rules.some((rule) => rule.capability === id && rule.applies)) problems.push(`capability ${id} has no rules that apply`)
    if (!statuses.includes(status)) problems.push(`capability ${id} has status ${String(status)}`)
  }

  const requirePass = (group: string, title: string) => {
    const runs = results.filter((result) => result.group === group && result.title === title)
    if (runs.length !== 1) problems.push(`${title} ran ${runs.length} times in "${group}", expected once`)
  }
  for (const id of known.corpus) {
    requirePass(groups.reference, id)
    requirePass(outside.includes(id) ? groups.outside : groups.native, id)
  }
  for (const id of known.http) {
    requirePass(groups.http, id)
    requirePass(outsideExample.includes(id) ? groups.outsideExample : groups.example, id)
  }
  for (const { group, title } of controls) requirePass(group, title)
  for (const rule of coverage.rules) {
    const capability = capabilities.get(rule.capability)
    if (capability === undefined) problems.push(`rule ${rule.id} names an unknown capability: ${rule.capability}`)
    if (capability?.status !== "supported") continue
    if (rule.applies && rule.cases.length === 0) problems.push(`${capability.id} is marked as supported, but rule ${rule.id} has no case`)
    for (const id of rule.cases) {
      if (!nativeCases.includes(id)) problems.push(`${capability.id} is marked as supported, but case ${id} did not run with the library`)
    }
  }
  for (const { id, status } of coverage.capabilities) {
    const passes = coverage.rules.some((rule) => rule.capability === id && rule.cases.some((name) => nativeCases.includes(name)))
    if (passes && status === "unimplemented") problems.push(`capability ${id} is marked as unimplemented, but the library passes some of its cases`)
    if (!passes && status === "partial") problems.push(`capability ${id} is marked as partial, but the library passes none of its cases`)
  }
  for (const { group, title, status } of results) {
    if (status !== "passed") problems.push(`"${group} > ${title}" is ${status}; every conformance test has to pass`)
  }
  return problems
}

/** Finds coverage that a branch lost compared with its base. */
export const compareWithBase = (base: Omit<Coverage, "outsideExample"> & Partial<Pick<Coverage, "outsideExample">>, current: Coverage): ReadonlyArray<string> => {
  const problems: Array<string> = []
  // A reason explains one change. An earlier one does not cover what this branch removes.
  const earlier = new Set(base.retired.map(({ id, reason }) => `${id}: ${reason}`))
  const retired = new Set(
    current.retired.filter(({ id, reason }) => reason.trim() !== "" && !earlier.has(`${id}: ${reason}`)).map(({ id }) => id)
  )
  const lost = (what: string, before: ReadonlyArray<string>, after: ReadonlyArray<string>) => {
    for (const id of before) {
      if (!after.includes(id) && !retired.has(id)) problems.push(`${what} ${id} was removed without a reason in \`retired\``)
    }
  }
  lost("rule", base.rules.map(({ id }) => id), current.rules.map(({ id }) => id))
  for (const { id, cases } of base.rules) {
    // A case that moves to another rule no longer supports this one.
    lost(`case of ${id}:`, cases, current.rules.find((rule) => rule.id === id)?.cases ?? [])
  }
  lost("capability", base.capabilities.map(({ id }) => id), current.capabilities.map(({ id }) => id))
  for (const { id, capability } of base.rules) {
    const now = current.rules.find((rule) => rule.id === id)?.capability
    if (now !== undefined && now !== capability && !retired.has(id)) {
      problems.push(`rule ${id} moved from ${capability} to ${now} without a reason in \`retired\``)
    }
  }
  for (const { id, applies } of base.rules) {
    if (applies && current.rules.find((rule) => rule.id === id)?.applies === false && !retired.has(id)) {
      problems.push(`rule ${id} stopped applying without a reason in \`retired\``)
    }
  }
  for (const { id, status } of base.capabilities) {
    const now = current.capabilities.find((item) => item.id === id)?.status
    if (now !== undefined && statuses.indexOf(now) < statuses.indexOf(status)) problems.push(`capability ${id} went from ${status} to ${now}`)
  }
  const refused = base.outside.map((item) => item.case)
  const passed = base.rules.flatMap(({ cases }) => cases).filter((id) => !refused.includes(id))
  for (const { case: id } of current.outside) {
    if (passed.includes(id)) problems.push(`case ${id} passed with the library before, and is now listed as outside`)
  }
  // The base has no such list before the first run with the example.
  const missed = base.outsideExample?.map((item) => item.case)
  for (const { case: id } of current.outsideExample) {
    if (missed !== undefined && !missed.includes(id) && base.rules.some(({ cases }) => cases.includes(id))) {
      problems.push(`case ${id} passed with the example before, and is now listed as outside it`)
    }
  }
  return problems
}

const labels: Readonly<Record<Status, string>> = { unimplemented: "Not implemented", partial: "Partly supported", supported: "Supported" }

/** The capability table in SUPPORT.md. */
export const capabilityTable = (coverage: Coverage): string =>
  [
    "| Capability | Status | Planned for |",
    "|---|---|---|",
    ...coverage.capabilities.map(({ title, status, milestone }) =>
      `| ${title} | ${labels[status]} | ${milestone} |`
    )
  ].join("\n")

/** The limits of rules that the page does not mention. An empty one says nothing, so it is never mentioned. */
export const missingLimits = (page: string, coverage: Coverage): ReadonlyArray<string> =>
  coverage.rules.flatMap(({ id, limit }) => limit === undefined || (limit.trim() !== "" && page.includes(limit)) ? [] : [id])

/** Whether the first table of the page is the capability table, without rows of its own. */
export const supportPageMatches = (page: string, coverage: Coverage): boolean =>
  /^\|(?:.|\n(?!\n))*/m.exec(page)?.[0].trimEnd() === capabilityTable(coverage)
