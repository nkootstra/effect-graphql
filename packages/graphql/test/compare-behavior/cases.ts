/**
 * The cases with which two builds are compared. They have no expected result. Each says what
 * its schema is, what a client asks for, and what the application gives at each place of the data.
 */

/** What the application gives at a place. */
export type Given =
  | { readonly value: unknown }
  | { readonly throws: string }
  /** An object of this type. */
  | { readonly object: string }
  | { readonly length: number }

export interface FieldSpec {
  /** As the language writes it, such as `[Row!]`. */
  readonly type: string
  /** Without it, the field reads a property of its object. */
  readonly resolver?: {
    readonly args?: Readonly<Record<string, string>>
    /** How often others go first before it answers. */
    readonly turns?: number
    /** Starts something that goes on until its fiber ends. */
    readonly leaves?: boolean
    readonly blocks?: boolean
    /** Changes the list that the field `rows` returned, as an application should not do. */
    readonly changes?: "null" | "replace" | "empty" | "add"
    /** Changes what others returned just before it answers: the parts of these places are something else from then on. */
    readonly changesParts?: Readonly<Record<string, unknown>>
    /** Ends when the list has changed. */
    readonly waitsForChange?: boolean
  }
}
export type Fields = Readonly<Record<string, FieldSpec>>

export interface Case {
  readonly id: string
  readonly types: Readonly<Record<string, Fields>>
  /** The unions, with their members. */
  readonly unions?: Readonly<Record<string, ReadonlyArray<string>>>
  /** The fields of the root, for each type of operation that can be asked for. */
  readonly root: Fields
  readonly document: string
  readonly variables?: Readonly<Record<string, unknown>>
  /** The variables of a second request, which runs the same prepared operation at the same time. */
  readonly together?: Readonly<Record<string, unknown>>
  /** Calls `execute` in the fiber of the caller, which still runs when it returns. Otherwise it has a fiber of its own, whose end also ends what a resolver left. */
  readonly isDirect?: boolean
  readonly concurrency: number
  /** `place` is such as `rows[3].id`, `type` is the type there without `!`, and `reads` counts what was read before. */
  readonly give: (place: string, type: string, reads: number) => Given
  /** Interrupts the request inside this read, counted from 1. */
  readonly interruptAt?: number
  /** Interrupts the request when this many resolvers are blocked. */
  readonly interruptBlocked?: number
  /** Looks for the lowest limits with which the operation is not stopped, and what it gives just below them. */
  readonly findsLimits?: boolean
}

const texts = ["", "a", "Ada", "b".repeat(101), "\u{1F600}"]
const rightLeaf = (type: string, index: number): unknown =>
  type === "Int" ? index % 3 === 0 ? -0 : index : type === "Float" ? index / 2 : type === "Boolean" ? index % 2 === 0 : type === "Role" ? "admin" : texts[index % texts.length]

const isLeaf = (type: string) => ["Int", "Float", "Boolean", "String", "ID", "Loud", "Role"].includes(type)
const isList = (type: string) => type.startsWith("[")

/** The index of the last list item in a place. */
const indexOf = (place: string): number => Number(/\[(\d+)\][^[]*$/.exec(place)?.[1] ?? 0)

/** Gives something right everywhere, apart from the places that `wrong` says something about. */
const giving = (lengths: number | ((place: string) => number), wrong: (place: string, type: string, reads: number) => Given | undefined = () => undefined, unions: Readonly<Record<string, ReadonlyArray<string>>> = {}): Case["give"] =>
  (place, type, reads) => {
    const found = wrong(place, type, reads)
    if (found !== undefined) return found
    if (isList(type)) return { length: typeof lengths === "number" ? lengths : lengths(place) }
    if (isLeaf(type)) return { value: rightLeaf(type, indexOf(place)) }
    const members = unions[type]
    return { object: members?.[indexOf(place) % members.length] ?? type }
  }

const badValues: Readonly<Record<string, ReadonlyArray<unknown>>> = {
  Int: [2_147_483_647, -2_147_483_648, 2_147_483_648, -2_147_483_649, 1.5, "2", Number.NaN, true, -0],
  Float: [1.5, -0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "2", 1e308],
  Boolean: [false, 0, 1, "true"],
  String: ["", 7, "\uD800", "x".repeat(100), true, {}],
  ID: ["", 7, 1.5, "\uDE00x", "x".repeat(200), false],
  Loud: ["", 7, "ok", "\uD800"],
  Role: ["admin", "ADMIN", "constructor"]
}
const failures = (type: string): ReadonlyArray<readonly [string, Given]> => [
  ["null", { value: null }],
  ["undefined", { value: undefined }],
  ["throws", { throws: "password=hunter2" }],
  ...(badValues[type] ?? []).map((value, index): readonly [string, Given] => [`value${index}`, { value }])
]

const row: Fields = {
  id: { type: "ID!" }, title: { type: "String" }, count: { type: "Int" }, size: { type: "Float!" }, on: { type: "Boolean" },
  loud: { type: "Loud" }, role: { type: "Role" }, best: { type: "Row" }, tags: { type: "[String]" }, rows: { type: "[Row]" },
  label: { type: "String", resolver: { args: { of: "String" } } },
  many: { type: "String", resolver: { args: { ns: "[Int]" } } },
  slow: { type: "Int!", resolver: { turns: 2 } },
  leaves: { type: "Int", resolver: { leaves: true } }
}
const other: Fields = { id: { type: "ID!" }, count: { type: "Int" } }
const unions = { Any: ["Row", "Other"] }
const base = { types: { Row: row, Other: other }, unions }
const sizes = [0, 1, 2, 3, 49, 50, 51, 99, 100, 101, 1_050]

/** The selections of a row. They are on both sides of what a faster way through a list could depend on. */
const selections: ReadonlyArray<string> = [
  "id", "title", "__typename", "id title", "a: id b: id", "id t: __typename title count", "id title count size on", "id id id id id id", "__proto__: id constructor: title toString: count",
  "...F ...F", "loud id", "role id", "id slow", "slow", "label(of: \"!\") id", "best { id }", "id tags", "title rows { id }", "leaves", "id leaves"
]
const withFragment = (text: string) => text.includes("...F") ? `${text} fragment F on Row { id title ... on Row { count } }` : text

const listCases = (): ReadonlyArray<Case> => {
  const cases: Array<Case> = []
  const modes: ReadonlyArray<readonly [string, (place: string, type: string, reads: number) => Given | undefined]> = [
    ["good", () => undefined],
    ["depends on the order", (_, type, reads) => type === "ID" || type === "String" ? { value: `${reads}` } : undefined],
    ["every 50th null", (place, type) => isLeaf(type) && indexOf(place) % 50 === 0 ? { value: null } : undefined],
    ["every 50th throws", (place, type) => isLeaf(type) && indexOf(place) % 50 === 0 ? { throws: "password=hunter2" } : undefined],
    ["every 7th wrong", (place, type) => isLeaf(type) && indexOf(place) % 7 === 3 ? { value: { wrong: true } } : undefined],
    ["all null", (place) => /^rows\[\d+\]$/.test(place) ? { value: null } : undefined],
    ["first missing", (place) => place === "rows[0]" ? { value: null } : undefined],
    ["last item throws", (place) => /^rows\[(1|50|100)\]$/.test(place) ? { throws: "password=hunter2" } : undefined],
    ["not an object", (place) => /^rows\[(0|50)\]$/.test(place) ? { value: "text" } : undefined]
  ]
  for (const concurrency of [1, 16]) for (const item of ["Row", "Row!"]) for (const selection of selections) for (const length of sizes) {
    if (length > 200 && !["id", "id title", "slow", "id slow"].includes(selection)) continue
    for (const [mode, wrong] of modes) {
      if (length === 0 && mode !== "good") continue
      cases.push({
        ...base, id: `rows ${concurrency} [${item}] {${selection}} ${length} ${mode}`, concurrency, root: { rows: { type: `[${item}]` } },
        document: withFragment(`{ rows { ${selection} } }`), give: giving((place) => place === "rows" ? length : 2, wrong)
      })
    }
  }
  return cases
}

const leafCases = (): ReadonlyArray<Case> => {
  const cases: Array<Case> = []
  for (const concurrency of [1, 16]) for (const type of Object.keys(badValues)) for (const required of ["", "!"]) for (const [name, given] of failures(type)) {
    for (const length of [1, 2, 51]) for (const at of [0, length - 1]) {
      const id = `${concurrency} ${type}${required} ${name} at ${at} of ${length}`
      cases.push({ ...base, id: `items ${id}`, concurrency, root: { items: { type: `[${type}${required}]` } }, document: "{ items }", give: giving(length, (place) => place === `items[${at}]` ? given : undefined) })
      cases.push({
        id: `property ${id}`, types: { Row: { value: { type: `${type}${required}` }, title: { type: "String" } } }, concurrency, root: { rows: { type: "[Row]" } },
        document: "{ rows { x: value t: __typename title y: value } }", give: giving(length, (place) => place === `rows[${at}].value` ? given : undefined)
      })
    }
  }
  return cases
}

/** What cannot be null, and every 50th value of a list. */
const failing = (place: string, type: string): Given | undefined => place.startsWith("bad") || isLeaf(type) && indexOf(place) % 50 === 0 ? { value: null } : undefined

const siblingCases = (): ReadonlyArray<Case> => {
  const cases: Array<Case> = []
  const root: Fields = {
    rows: { type: "[Row]" }, strict: { type: "[Row!]" }, ids: { type: "[ID]" }, bad: { type: "String!" }, badLater: { type: "String!", resolver: { turns: 1 } }, badLate: { type: "String!", resolver: { turns: 4 } },
    grid: { type: "[[Row]]" }, any: { type: "[Any]" }, one: { type: "Row" }, slow: { type: "Int", resolver: { turns: 3 } }
  }
  const lists = ["rows { id title second: id }", "strict { id title }", "ids", "grid { id title }", "any { __typename ... on Row { id title } ... on Other { count } }", "one { rows { id title } }", "rows { id slow }"]
  for (const concurrency of [1, 16]) for (const operation of ["query", "mutation"]) for (const list of lists) for (const length of [1, 3, 49, 50, 51, 99, 100, 101, 501]) {
    for (const [name, text] of [["alone", list], ["bad after", `${list} bad`], ["bad before", `bad ${list}`], ["bad later", `badLater ${list}`], ["bad late", `${list} badLate`], ["slow", `slow ${list}`], ["twice", `x: ${list} y: ${list}`]] as const) {
      if (length > 200 && list.startsWith("grid")) continue
      for (const [mode, gives] of [["good", (place: string) => place.startsWith("bad") ? { value: null } : undefined], ["nulls", failing]] as const) {
        cases.push({ ...base, id: `siblings ${concurrency} ${operation} ${length} ${name} ${mode} {${list}}`, concurrency, root, document: `${operation} { ${text} }`, give: giving((place) => place === "grid" ? 3 : length, gives, unions) })
      }
    }
  }
  for (const list of lists) for (const length of [1, 50, 101]) {
    cases.push({ ...base, id: `event ${length} {${list}}`, concurrency: 16, root, document: `subscription { ${list} }`, give: giving((place) => place === "grid" ? 3 : length, failing, unions) })
  }
  // What a resolver starts in its own fiber ends with that fiber.
  const leaves: Fields = { one: { type: "Row", resolver: { leaves: true } }, rows: { type: "[Row]", resolver: { leaves: true } }, count: { type: "Int", resolver: { leaves: true } } }
  for (const concurrency of [1, 16]) for (const operation of ["query", "mutation"]) for (const text of ["count", "one { id }", "one { leaves }", "one { leaves slow }", "rows { leaves }", "one { best { leaves } }", "count one { leaves }"]) for (const length of [1, 2, 51]) {
    cases.push({ ...base, id: `leaves ${concurrency} ${operation} ${length} {${text}}`, concurrency, root: leaves, document: `${operation} { ${text} }`, give: giving(length) })
  }
  return cases
}

/** One field changes a list that another returned. It shows when the items are read, which can otherwise only be seen in the order. */
const changeCases = (): ReadonlyArray<Case> => {
  const cases: Array<Case> = []
  for (const concurrency of [1, 2, 16]) for (const changes of ["null", "replace", "empty", "add"] as const) for (const turns of [0, 1, 5]) {
    const root: Fields = { rows: { type: "[Row]", resolver: { turns: 1 } }, change: { type: "Int", resolver: { changes, turns } }, holds: { type: "Int", resolver: { waitsForChange: true } } }
    // The change needs the permit of the list when the others have the rest, and can also come at any time.
    const held = Array.from({ length: concurrency - 1 }, (_, index) => `h${index}: holds`).join(" ")
    for (const [name, others] of [["held", held], ["free", ""]] as const) for (const selection of ["id", "__typename", "id title", "id slow"]) for (const length of [1, 2, 50, 51, 101, 1_050]) {
      if (name === "free" && concurrency === 1) continue
      cases.push({ ...base, id: `changes ${concurrency} ${changes} ${turns} ${name} ${length} {${selection}}`, concurrency, root, document: `{ rows { ${selection} } ${others} change }`, give: giving(length) })
    }
  }
  return cases
}

/** Two requests at the same time, which share the compiled schema and the prepared operation and nothing else. */
const togetherCases = (): ReadonlyArray<Case> => {
  const cases: Array<Case> = []
  const documents = [
    "query ($on: Boolean!) { rows { id @include(if: $on) title @skip(if: $on) } }",
    "query ($on: Boolean!) { rows { id ...F @include(if: $on) } } fragment F on Row { title slow }",
    "query ($of: String) { rows { id label(of: $of) } }",
    "query ($on: Boolean!, $of: String) { rows { label(of: $of) @include(if: $on) title } }",
    "{ rows { id id id id id id } }", "{ rows { id title } }"
  ]
  for (const concurrency of [1, 16]) for (const document of documents) for (const length of [1, 2, 51, 120]) for (const mode of ["good", "wrong"]) {
    const variables = (on: boolean, of: string) => ({ ...(document.includes("$on") ? { on } : {}), ...(document.includes("$of") ? { of } : {}) })
    cases.push({
      ...base, id: `together ${concurrency} ${length} ${mode} ${document}`, concurrency, root: { rows: { type: "[Row]" } }, document, variables: variables(true, "a"), together: variables(false, "b"), findsLimits: true,
      give: giving(length, (place, type) => mode === "wrong" && isLeaf(type) && indexOf(place) % 20 === 1 ? { value: null } : undefined)
    })
  }
  return cases
}

/** An application should not change what it returned, but when it does, a client can see when the parts of it are read. */
const changingCases = (): ReadonlyArray<Case> => {
  const cases: Array<Case> = []
  for (const concurrency of [1, 2, 16]) for (const operation of ["query", "mutation"]) for (const item of ["Row", "Row!"]) for (const selection of ["__typename", "id", "id title", "title slow"]) {
    for (const length of [1, 2, 51, 101]) for (const [listTurns, turns] of [[0, 0], [0, 1], [1, 1], [2, 1], [1, 3]] as const) for (const [place, value] of [["rows[0]", null], [`rows[${length - 1}]`, null], ["rows[0].id", "changed"], [`rows[${length - 1}].title`, 7]] as const) {
      const root: Fields = {
        rows: { type: `[${item}]`, resolver: { turns: listTurns } }, ids: { type: "[ID]", resolver: { turns: listTurns } },
        changes: { type: "Int", resolver: { turns, changesParts: { [place]: value, [place.replace(/^rows/, "ids").replace(/\..*/, "")]: "changed" } } }, slow: { type: "Int", resolver: { turns: 3 } }
      }
      for (const document of [`{ rows { ${selection} } changes }`, `{ changes rows { ${selection} } slow }`, ...(selection === "id" && item === "Row" ? ["{ ids changes slow }"] : [])]) {
        cases.push({ ...base, id: `changing ${concurrency} [${item}] ${length} ${listTurns} ${turns} ${place} ${operation} ${document}`, concurrency, root, document: `${operation} ${document}`, give: giving(length) })
      }
    }
  }
  return cases
}

/** What cannot be null, and every value in the second item of a list. */
const secondMissing = (place: string, type: string): Given | undefined => place === "bad" || isLeaf(type) && indexOf(place) === 1 ? { value: null } : undefined

/** Values start in a later turn at every 32nd level, and objects with 50 selections or more wait for turns of their own. */
const edgeCases = (): ReadonlyArray<Case> => {
  const cases: Array<Case> = []
  const root: Fields = { one: { type: "Row" }, rows: { type: "[Row!]" }, slow: { type: "Int", resolver: { turns: 1 } }, bad: { type: "String!", resolver: { turns: 1 } } }
  for (const concurrency of [1, 16]) for (const [mode, wrong] of [["good", () => undefined], ["nulls", secondMissing]] as const) for (const length of [1, 3, 51]) {
    const add = (id: string, document: string) => cases.push({ ...base, id: `edge ${concurrency} ${length} ${mode} ${id}`, concurrency, root, document, give: giving(length, wrong) })
    for (const levels of [28, 29, 30, 31, 32]) for (const list of ["rows { id title }", "tags", "rows { slow }"]) {
      const below = `one { ${"best { ".repeat(levels - 1)}${list}${" }".repeat(levels - 1)} }`
      for (const [name, text] of [["alone", below], ["slow", `slow ${below}`], ["bad", `${below} bad`]] as const) add(`${levels} levels, ${name} {${list}}`, `{ ${text} }`)
    }
    // Groups after the first turn come when the resolvers beside them have all permits, and none waits for one.
    for (const item of ["id", "id title"]) for (const beside of ["slow", "bad", "slow other: slow"]) {
      if (length === 51) cases.push({ ...base, id: `edge ${concurrency} 1201 ${mode} {${item}} beside ${beside}`, concurrency, root: { ...root, slow: { type: "Int", resolver: { turns: 9 } } }, document: `{ rows { ${item} } ${beside} }`, give: giving(1_201, wrong) })
    }
    // One of the texts is long enough to count.
    for (const levels of [29, 30, 31]) if (length === 3) {
      cases.push({ ...base, id: `edge limits ${concurrency} ${mode} ${levels}`, concurrency, root, document: `{ one { ${"best { ".repeat(levels - 1)}rows { id title }${" }".repeat(levels - 1)} } two: one { rows { slow } } }`, findsLimits: true, give: giving(5, wrong) })
    }
    for (const count of [48, 49, 50, 51]) for (const text of ["", " slow", " bad"]) {
      add(`${count} selections${text}`, `{ rows { ${Array.from({ length: count }, (_, index) => `k${index}: ${index % 2 === 0 ? "id" : "title"}`).join(" ")} }${text} }`)
    }
  }
  return cases
}

const limitCases = (): ReadonlyArray<Case> => {
  const cases: Array<Case> = []
  const root: Fields = { rows: { type: "[Row]" }, ids: { type: "[ID]" }, after: { type: "String", resolver: { args: { ns: "[Int]" }, turns: 3 } } }
  const long = `[${Array.from({ length: 30 }, (_, index) => index).join(", ")}]`
  const documents = [
    "{ rows { id } }", "{ rows { id title count } }", "{ rows { id id id id id } }", `{ rows { ${"k".repeat(101)}: id t: __typename } }`, "{ rows { id slow } }", "{ rows { slow } }", "{ ids }", "{ rows { rows { id } } }",
    `{ rows { many(ns: ${long}) } }`, `{ rows { many(ns: ${long}) } after(ns: ${long}) }`, `{ rows { id many(ns: ${long}) } after(ns: ${long}) }`
  ]
  for (const concurrency of [1, 16]) for (const document of documents) for (const length of [0, 1, 2, 3, 50, 51, 120]) for (const missing of [0, 1, length]) for (const mode of ["good", "wrong"]) {
    if (missing > length) continue
    cases.push({
      ...base, id: `limits ${concurrency} ${length} ${missing} ${mode} ${document.slice(0, 40)}${document.includes("after") ? " after" : ""}`, concurrency, root, document, findsLimits: true,
      give: giving((place) => place.includes(".") ? 2 : length, (place, type) =>
        /^rows\[\d+\]$/.test(place) && indexOf(place) < missing ? { value: null } : mode === "wrong" && isLeaf(type) && indexOf(place) % 20 === 1 ? { value: null } : undefined)
    })
  }
  return cases
}

const interruptionCases = (): ReadonlyArray<Case> => {
  const cases: Array<Case> = []
  for (const concurrency of [1, 16]) for (const selection of ["id", "id title", "id slow", "slow id"]) for (const length of [49, 50, 51, 99, 100, 101, 1_000, 3_000]) {
    for (const interruptAt of [1, 25, 50, 51, 99, 620, 1_501]) {
      if (interruptAt > length) continue
      cases.push({ ...base, id: `interrupted ${concurrency} {${selection}} ${length} at ${interruptAt}`, concurrency, root: { rows: { type: "[Row]" } }, document: `{ rows { ${selection} } }`, give: giving(length), interruptAt })
    }
  }
  const types = { Row: { id: { type: "ID" }, waits: { type: "Int", resolver: { blocks: true } } } }
  for (const concurrency of [1, 16]) for (const selection of ["id waits", "waits"]) for (const length of [1, 2, 101]) {
    cases.push({ types, id: `blocked ${concurrency} {${selection}} ${length}`, concurrency, root: { rows: { type: "[Row]" } }, document: `{ rows { ${selection} } }`, give: giving(length), interruptBlocked: Math.min(concurrency, length) })
  }
  return cases
}

/** A small generator of numbers from 0 up to 1 (mulberry32). The same seed gives the same cases on every machine. */
const randomFrom = (seed: number): () => number => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}
const hash = (text: string): number => [...text].reduce((sum, character) => Math.imul(sum ^ (character.codePointAt(0) ?? 0), 16_777_619) >>> 0, 2_166_136_261)

/** The type inside lists and `!`. */
const nameIn = (type: string) => type.replace(/[[\]!]/g, "")

const randomCase = (seed: number): Case => {
  const random = randomFrom(seed)
  const chance = (share: number) => random() < share
  const pick = <A>(items: ReadonlyArray<A>): A => items[Math.floor(random() * items.length)] as A
  const leaves = Object.keys(badValues)
  const names = ["A", "B"]
  const wrap = (type: string): string => {
    const inner = chance(0.3) ? `${type}!` : type
    const list = chance(0.3) ? `[${inner}]` : inner
    return list !== inner && chance(0.3) ? `${list}!` : list
  }
  const makeFields = (): Fields => Object.fromEntries(Array.from({ length: 6 }, (_, index): readonly [string, FieldSpec] => {
    const type = wrap(index < 4 ? pick(leaves) : pick([...names, "Both"]))
    return [`f${index}`, chance(0.7) ? { type } : { type, resolver: { args: { n: "Int", ns: "[Int]" }, turns: Math.floor(random() * 3) } }]
  }))
  const types = Object.fromEntries(names.map((name) => [name, makeFields()]))
  const root: Fields = Object.fromEntries(Array.from({ length: 4 }, (_, index) => {
    const type = `[${pick([...names, ...names, "Both", ...leaves])}${chance(0.25) ? "!" : ""}]${chance(0.1) ? "!" : ""}`
    return [`r${index}`, chance(0.6) ? { type } : { type, resolver: { turns: Math.floor(random() * 3) } }]
  }))
  let keys = 0
  const select = (fields: Fields, type: string | undefined, depth: number): string => {
    const written: Array<string> = []
    const count = 1 + Math.floor(random() * 5)
    for (let index = 0; index < count; index++) {
      if (type !== undefined && chance(0.15)) {
        written.push("__typename")
        continue
      }
      const usable = Object.entries(fields).filter(([, spec]) => depth > 0 || leaves.includes(nameIn(spec.type)))
      const [name, spec] = pick(usable) ?? []
      if (name === undefined || spec === undefined) continue
      const inner = nameIn(spec.type)
      const args = spec.resolver?.args !== undefined && chance(0.5) ? pick([`(n: ${index})`, "(n: $n)", "(ns: [1, $n, 3])"]) : ""
      const condition = chance(0.15) ? pick([" @skip(if: $on)", " @include(if: $on)", " @include(if: false)"]) : ""
      const field = `${chance(0.05) ? `__proto__` : chance(0.1) ? "constructor" : `k${keys++}`}: ${name}${args}${condition}${leaves.includes(inner) ? "" : ` { ${selectOn(inner, depth - 1)} }`}`
      // Two fields with one key have to be the same.
      if (/^(__proto__|constructor)/.test(field) && written.some((text) => text.includes(field.split(":")[0] ?? ""))) continue
      written.push(field, ...(chance(0.15) ? [field] : []))
    }
    if (written.length === 0) written.push("__typename")
    return chance(0.2) && type !== undefined ? `... on ${type} { ${written.join(" ")} }` : written.join(" ")
  }
  const selectOn = (type: string, depth: number): string =>
    type === "Both" ? `__typename ${names.filter(() => chance(0.8)).map((name) => `... on ${name} { ${select(types[name] ?? {}, name, depth)} }`).join(" ")}` : select(types[type] ?? {}, type, depth)
  const operation = pick(["query", "query", "query", "mutation"])
  const body = select(root, undefined, 2)
  // A document may not declare a variable that it does not use.
  const declared = [["$on", "$on: Boolean = true"], ["$n", "$n: Int"]].flatMap(([name = "", text = ""]) => body.includes(name) ? [text] : [])
  const document = `${operation} ${declared.length === 0 ? "" : `(${declared.join(", ")}) `}{ ${body} }`
  const rate = pick([0, 0.01, 0.1, 0.4])
  const dependent = chance(0.2)
  const outer = pick([1, 2, 3, 49, 50, 51, 99, 100, 101])
  return {
    id: `random ${seed}`, types, unions: { Both: names }, root, document, variables: { ...(chance(0.7) ? { n: 4 } : {}), ...(chance(0.5) ? { on: chance(0.5) } : {}) },
    concurrency: pick([1, 2, 16, 100]), findsLimits: seed % 10 === 0,
    give: (place, type, reads) => {
      const luck = randomFrom(hash(`${seed} ${place} ${type}`))
      if (luck() < rate) {
        const bad = badValues[type] ?? [7]
        return ([{ value: null }, { value: undefined }, { throws: "password=hunter2" }, { value: bad[Math.floor(luck() * bad.length)] }] as const)[Math.floor(luck() * 4)] ?? { value: null }
      }
      if (dependent && (type === "String" || type === "ID")) return { value: `${reads}` }
      return giving((at) => at.includes(".") || at.includes("[") ? Math.floor(luck() * 4) : outer, undefined, { Both: names })(place, type, reads)
    }
  }
}

const allCases = (seed: number, count: number): ReadonlyArray<Case> => [
  ...listCases(), ...leafCases(), ...siblingCases(), ...changeCases(), ...changingCases(), ...edgeCases(), ...togetherCases(), ...limitCases(), ...interruptionCases(), ...Array.from({ length: count }, (_, index) => randomCase(seed + index))
]

/** Two requests at the same time need a fiber each, and the caller already subscribes in its own. */
const inBothWays = (input: Case): ReadonlyArray<Case> =>
  input.together !== undefined || input.document.startsWith("subscription") ? [input] : [input, { ...input, id: `${input.id} (direct)`, isDirect: true }]

/** All cases, or only those whose name starts with a text. */
export const makeCases = (seed: number, count: number, only = ""): ReadonlyArray<Case> => allCases(seed, count).flatMap(inBothWays).filter(({ id }) => id.startsWith(only))
