import type { EngineInput, Json } from "./outcome.ts"

const schema = `
directive @tag(n: Int, by: Filter, role: Role = GUEST) repeatable on QUERY | MUTATION | FIELD | FRAGMENT_DEFINITION | FRAGMENT_SPREAD | INLINE_FRAGMENT | VARIABLE_DEFINITION
directive @once(id: ID!) on FIELD | INLINE_FRAGMENT
enum Role { ADMIN GUEST @deprecated }
input Filter { role: Role n: Int = 5 @deprecated(reason: "Old") text: String! = "t" id: ID! and: [Filter!] pick: Pick }
input Pick @oneOf { id: ID ns: [Int!] filter: Filter }
scalar Any
interface Node { id: ID! name: String friends(first: Int = 1): [User!] owner: Node }
union Subject = User | Team
type Query { node: Node nodes: [Node!] subject: Subject subjects: [Subject]! user(id: ID, first: Int! = 2): User! users(first: Int, tags: [String!]): [User!] team: [User]! grid: [[Int!]]
  echo(n: Int, x: Float, on: Boolean, text: String = "none", id: ID, ns: [Int], rows: [[Int!]],
  role: Role, roles: [Role!], any: Any, by: Filter = { id: "1", pick: { ns: [1] } }, picks: [Pick!]): String any: Any role: Role count: Int! broken: String @deprecated }
type Mutation { save(id: ID, first: Int! = 2): User! node: Node nodes: [Node!] user(id: ID, first: Int! = 2): User users(first: Int, tags: [String!]): [User!] subject: Subject count: Int! broken: String }
type Team implements Node { id: ID! name: String friends(first: Int = 1): [User!] owner: User tags: [String] score: Int lead: User active: Boolean }
type User implements Node { owner: Node id: ID! name: String score: Float! active: Boolean tags: [String!]! roles: [Role] friends(first: Int = 1): [User!] best: User lead: User! }
`
/** The two directives, as the proposal declares them. */
export const incremental = `
directive @defer(if: Boolean! = true, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
directive @stream(if: Boolean! = true, label: String, initialCount: Int! = 0) on FIELD
`
interface Field {
  readonly name: string
  readonly args?: Readonly<Record<string, string>>
  /** The type of its value, when that has fields. */
  readonly children?: string
}
const echoArgs = { n: "Int", x: "Float", on: "Boolean", text: "String", id: "ID", ns: "[Int]", rows: "[[Int!]]", role: "Role", roles: "[Role!]", any: "Any", by: "Filter", picks: "[Pick!]" }
const query: ReadonlyArray<Field> = [
  { name: "node", children: "Node" },
  { name: "nodes", children: "Node" },
  { name: "subject", children: "Subject" },
  { name: "subjects", children: "Subject" },
  { name: "user", args: { id: "ID", first: "Int!" }, children: "User" },
  { name: "users", args: { first: "Int", tags: "[String!]" }, children: "User" },
  { name: "team", children: "User" },
  { name: "grid" },
  { name: "echo", args: echoArgs },
  { name: "echo", args: echoArgs },
  { name: "any" },
  { name: "role" },
  { name: "count" },
  { name: "broken" }
]
const mutation: ReadonlyArray<Field> = [
  { name: "save", args: { id: "ID", first: "Int!" }, children: "User" },
  ...query.filter(({ name }) => ["node", "nodes", "user", "users", "subject", "count", "broken"].includes(name))
]
const friends: Field = { name: "friends", args: { first: "Int" }, children: "User" }
const node: ReadonlyArray<Field> = [{ name: "id" }, { name: "name" }, { name: "__typename" }, friends, { name: "owner", children: "Node" }]
const user: ReadonlyArray<Field> = [
  { name: "__typename" }, { name: "owner", children: "Node" },
  { name: "id" }, { name: "name" }, { name: "score" }, { name: "active" }, { name: "tags" }, { name: "roles" },
  friends, { name: "best", children: "User" }, { name: "lead", children: "User" }
]
const team: ReadonlyArray<Field> = [
  { name: "__typename" }, { name: "id" }, { name: "name" }, friends, { name: "owner", children: "User" }, { name: "tags" }, { name: "score" }, { name: "active" }, { name: "lead", children: "User" }
]
const fieldsOf: Readonly<Record<string, ReadonlyArray<Field>>> = { Query: query, Mutation: mutation, User: user, Node: node, Team: team, Subject: [{ name: "__typename" }] }
/** The fields of the introspection types, with the type of those that have fields. */
const introspectionFields: Readonly<Record<string, ReadonlyArray<ReadonlyArray<string>>>> = {
  __Type: [["kind"], ["name"], ["specifiedByURL"], ["isOneOf"], ["fields", "__Field"], ["interfaces", "__Type"], ["enumValues", "__EnumValue"], ["inputFields", "__InputValue"], ["ofType", "__Type"]],
  __Field: [["name"], ["isDeprecated"], ["deprecationReason"], ["args", "__InputValue"], ["type", "__Type"]],
  __InputValue: [["name"], ["defaultValue"], ["isDeprecated"], ["deprecationReason"], ["type", "__Type"]],
  __EnumValue: [["name"], ["isDeprecated"], ["deprecationReason"]]
}
const lists = new Set(["nodes", "subjects", "users", "team", "grid", "friends", "tags", "roles"])
const isAbstract = (type: string) => type === "Node" || type === "Subject"

/** Declares a variable for a place of this type, and gives its name. */
type Use = (type: string, isOneOf?: boolean, isInDirective?: boolean, isExact?: boolean) => string | undefined

/** A small generator of numbers from 0 up to 1 (mulberry32). The same seed gives the same cases on every machine. */
export const randomFrom = (seed: number): () => number => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

/**
 * Requests that the seed decides. They have no expected result, so two engines have to agree on them.
 * With `isDivided` the schema also has `@defer` and `@stream`, and the documents use them.
 */
export const generateCases = (seed: number, count: number, { isDivided = false } = {}): ReadonlyArray<EngineInput> => {
  const random = randomFrom(seed)
  const chance = (share: number): boolean => random() < share
  const pick = <A>(items: readonly [A, ...ReadonlyArray<A>]): A => items[Math.floor(random() * items.length)] as A
  const times = <A>(max: number, make: () => A): ReadonlyArray<A> => Array.from({ length: Math.floor(random() * (max + 1)) }, make)

  const failure = { $error: "It failed" }
  /** What a resolver returns. A small part of it is wrong for its type, or an error. */
  const makeUser = (depth: number): Json => {
    if (depth === 0 || chance(0.05)) return null
    const value = (right: Json): Json => chance(0.05) ? pick<Json>([null, failure, { not: "a leaf" }]) : right
    return {
      __typename: "User",
      owner: value(makeNode(depth - 1)),
      id: value(pick(["1", "a b"])),
      name: value(pick(["Ada", "", "\u{1F600}\n"])),
      score: value(pick([0, 1.5, -2e10])),
      active: value(chance(0.5)),
      tags: value(times(3, () => value("tag"))),
      roles: value(times(2, () => value(pick(["ADMIN", "GUEST"])))),
      friends: value(times(2, () => makeUser(depth - 1))),
      best: value(makeUser(depth - 1)),
      lead: value(makeUser(depth - 1))
    }
  }

  /** An object for an interface or a union. A small part has a type that does not fit, or none. */
  const makeNode = (depth: number): Json => {
    if (depth === 0) return null
    const other = chance(0.05) ? { __typename: pick(["Node", "Query", "Missing"]) } : chance(0.02) ? { __typename: null } : {}
    if (chance(0.5)) return Object.assign({}, makeUser(depth), other)
    return { __typename: "Team", id: "t", name: "Team", friends: times(2, () => makeUser(depth - 1)), owner: makeUser(depth - 1), tags: ["a", null], score: chance(0.1) ? 1.5 : 7, lead: makeUser(depth - 1), active: true, ...other }
  }

  /** An input object whose fields have values of these types. */
  const objectOf = (fields: ReadonlyArray<ReadonlyArray<string>>, use: Use = () => undefined, isOneOf = false): readonly [literal: string, value: Json] => {
    const entries = fields.map(([name = "", type = ""]) => {
      const variable = chance(0.15) ? use(type, isOneOf) : undefined
      return [name, variable === undefined ? makeValue(type, use) : [variable, null] as const] as const
    })
    if (chance(0.02)) entries.push(["extra", ["1", 1]])
    return [`{${entries.map(([name, [literal]]) => `${name}: ${literal}`).join(", ")}}`, Object.fromEntries(entries.map(([name, [, value]]) => [name, value]))]
  }
  const literalOf: Readonly<Record<string, (use?: Use) => readonly [literal: string, value: Json]>> = {
    Int: () => pick([["0", 0], ["-7", -7], ["2147483647", 2147483647]]),
    Float: () => pick([["1.5", 1.5], ["2", 2], ["-1.0e2", -100]]),
    Boolean: () => pick([["true", true], ["false", false]]),
    String: () => pick([[`"a"`, "a"], [`"\\u{1F600}\\n"`, "\u{1F600}\n"], [`"""\n  a\n    b\n"""`, "a\n  b"]]),
    ID: () => pick([[`"a"`, "a"], ["12", 12]]),
    // Not deep, because each value has a part that may be another one.
    Filter: (use) => objectOf([["role", "Role"], ["n", "Int"], ["text", "String!"], ["and", "[Filter!]"], ["pick", "Pick"]].filter(() => chance(0.2)).concat(chance(0.95) ? [["id", "ID!"]] : []), use),
    Pick: (use) => chance(0.05) ? objectOf([["id", "ID!"], ["ns", "[Int!]!"]], use, true) : objectOf([pick([["id", "ID!"], ["ns", "[Int!]!"], ["filter", "Filter!"], ["id", "ID"]])], use, true),
    Role: () => chance(0.05) ? pick([["OWNER", "OWNER"], [`"ADMIN"`, 1]]) : pick([["ADMIN", "ADMIN"], ["GUEST", "GUEST"]]),
    Any: () => {
      const [literal, value] = makeValue(pick(["Int", "[String]", "[[Float]]", "Any"]), () => undefined)
      return chance(0.5) ? [literal, value] : [`{a: ${literal}, b: {}}`, { a: value, b: {} }]
    }
  }
  /** A value of the type, sometimes of another one, as a literal and as the JSON of a variable. */
  const makeValue = (type: string, use: Use): readonly [literal: string, value: Json] => {
    if (chance(0.02) && type !== "Any") return pick([["1.5", 1.5], ["1.0", 1], ["1e999", null], [`"x"`, "x"], ["[true]", [true]], ["3000000000", 3000000000], ["null", null]])
    const nullable = type.replace(/!$/, "")
    if (nullable === type && chance(0.1)) return ["null", null]
    if (!nullable.startsWith("[") || chance(0.15)) return literalOf[nullable.replace(/[[\]!]/g, "")]?.(use) ?? ["null", null]
    const items = times(3, () => {
      const variable = chance(0.15) ? use(nullable.slice(1, -1)) : undefined
      return variable === undefined ? makeValue(nullable.slice(1, -1), use) : [variable, null] as const
    })
    return [`[${items.map(([literal]) => literal).join(pick([" ", ", "]))}]`, items.map(([, value]) => value)]
  }

  /** Directives for one place, with a space before them. `use` declares a variable, where one can be. */
  const makeDirectives = (use: Use, canSkip = true): string => {
    if (chance(0.92)) return ""
    const condition = () => (chance(0.4) ? use("Boolean!") : undefined) ?? makeValue("Boolean!", use)[0]
    const useInside: Use = (type, isOneOf) => use(type, isOneOf, true)
    const one = (): string => {
      if (chance(0.02)) return pick(["@missing", "@deprecated", "@skip", `@tag(no: 1)`, "@once(id: 1)", "@once(id: 1) @once(id: 2)"])
      if (canSkip && chance(0.7)) return `@${pick(["skip", "include"])}(if: ${condition()})`
      const args = [["n", "Int"], ["by", "Filter"], ["role", "Role"]].filter(() => chance(0.3)).map(([name = "", type = ""]) => `${name}: ${(chance(0.3) ? use(type) : undefined) ?? makeValue(type, useInside)[0]}`)
      return `@tag${args.length > 0 ? `(${args.join(" ")})` : ""}`
    }
    return ` ${[one(), ...times(1, one)].join(" ")}`
  }

  let labels = 0
  /** One of the directives that divide a response, with a space before it. It takes nothing from `random` in the other cases, so those stay as they are. */
  const divide = (name: "defer" | "stream", use: Use, share: number): string => {
    if (!isDivided || !chance(share)) return ""
    const args = [
      ...chance(0.5) ? [`label: "${name}${chance(0.01) ? "" : labels++}"`] : [],
      // An engine may choose what a null means here, so a variable never is one.
      ...chance(0.25) ? [`if: ${(chance(0.5) ? use("Boolean!", false, false, true) : undefined) ?? pick(["true", "false"])}`] : [],
      ...name === "stream" && chance(0.5) ? [`initialCount: ${(chance(0.1) ? use("Int!", false, false, true) : undefined) ?? pick(["0", "1", "1", "2", "2", "-1"])}`] : []
    ]
    return ` @${name}${args.length > 0 ? `(${args.join(", ")})` : ""}`
  }

  /** The named fragments of one document, with the type that each is on. */
  let fragments: Array<{ readonly name: string; readonly type: string; readonly text: string }> = []
  /** The fields of a mutation run in order, so a part of them is not allowed. */
  const defer = (type: string, use: Use): string => divide("defer", use, type === "Mutation" ? 0.02 : 0.6)
  /** Moves selections to a fragment, which is sometimes on another type or in a cycle. */
  const fragment = (narrowed: string, parts: ReadonlyArray<string>, use: Use): string => {
    const type = chance(0.03) ? pick(["Query", "Mutation", "User", "Role", "Missing"]) : narrowed
    if (chance(0.4)) return `...${chance(0.4) ? "" : ` on ${type}`}${makeDirectives(use)}${defer(narrowed, use)} { ${parts.join(" ")} }`
    const name = `F${fragments.length}`
    const cycle = chance(0.02) ? ` ...${name}` : ""
    fragments.push({ name, type, text: `fragment ${name} on ${type}${makeDirectives(use, false)} { ${parts.join(" ")}${cycle} }` })
    return `...${name}${makeDirectives(use)}${defer(narrowed, use)}`
  }
  const makeOperation = (name: string) => {
    const declared: Array<string> = []
    const variables: Record<string, Json> = {}
    const use = (type: string, isOneOf = false, isInDirective = false, isExact = false): string => {
      const variable = `v${declared.length}`
      const optional = !isExact && chance(0.15) ? type.replace(pick([/!$/, /!/]), "") : type
      const required = !optional.endsWith("!") && chance(0.2) ? `${optional}!` : optional
      // GraphQL.js refuses this default, and the case validation.oneOf.variableWithDefault covers that.
      const defaultValue = chance(0.3) && (!isOneOf || required.endsWith("!")) ? ` = ${chance(0.1) ? "null" : makeValue(required, () => undefined)[0]}` : ""
      declared.push(`$${variable}: ${required}${defaultValue}${makeDirectives(() => undefined, false)}`)
      // Without braces around it, a missing value stays absent and does not become null.
      if (chance(0.85)) {
        const value = makeValue(required, () => undefined)[1]
        // GraphQL.js lets this null pass in an argument of `@tag`. The cases validation.directive.null* cover it, so here the value is left out.
        const isIgnoredByReference = isInDirective && value === null && type.endsWith("!") && !required.endsWith("!")
        if (!isIgnoredByReference) variables[variable] = value
      }
      return `$${variable}`
    }
    /** Selects fields of an introspection type. The order of `possibleTypes` is up to the engine, and the case introspection.type.interface covers it. */
    const introspect = (type: string, depth: number): string => {
      const parts = times(4, () => {
        const [chosen = "", child] = pick(introspectionFields[type] as readonly [ReadonlyArray<string>, ...ReadonlyArray<ReadonlyArray<string>>])
        if (child !== undefined && depth === 0) return "__typename"
        const args = ["fields", "args", "enumValues", "inputFields"].includes(chosen) && chance(0.4) ? `(includeDeprecated: ${chance(0.3) ? use("Boolean!") : chance(0.9) ? "true" : "null"})` : ""
        return `${args === "" ? "" : `${pick(["a", "b", "c", "d"])}: `}${chosen}${args}${makeDirectives(use)}${child === undefined ? "" : ` ${introspect(child, depth - 1)}`}`
      })
      return chance(0.1) ? `{ __typename ... on ${type} { ${["__typename", ...parts].join(" ")} } }` : `{ ${["__typename", ...parts].join(" ")} }`
    }
    const select = (type: string, depth: number): string => {
      const fields = fieldsOf[type] ?? []
      const chosen = times(4, () => pick(fields as readonly [Field, ...ReadonlyArray<Field>])).filter(({ children }) => depth > 0 || children === undefined)
      const parts = chosen.map((field) => {
        const args = Object.entries(field.args ?? {}).filter(() => chance(0.3)).map(([arg, input]) =>
          `${arg}: ${chance(0.35) ? use(input) : makeValue(input, use)[0]}`
        )
        const alias = args.length > 0 ? chance(0.9) : chance(0.2)
        const text = `${alias ? `${pick(["a", "b", "c", "d", "e", "f", "g", "h"])}: ` : ""}${field.name}${args.length > 0 ? `(${args.join(", ")})` : ""}`
        const plain = `${text}${makeDirectives(use)}`
        const annotated = `${plain}${lists.has(field.name) ? divide("stream", use, type === "Mutation" ? 0.02 : 0.4) : ""}`
        if (field.children === undefined) return annotated
        const selected = select(field.children, depth - 1)
        // More of the same object, which comes later.
        if (isDivided && type !== "Mutation" && chance(0.2)) return `${plain} ${selected} ...${divide("defer", use, 1)} { ${plain} ${select(field.children, depth - 1)} }`
        return `${annotated} ${selected}`
      })
      if (chance(type === "Query" ? 0.1 : 0.003)) parts.push(`t: __type(name: ${chance(0.2) ? use("String!") : pick([`"User"`, `"Query"`, `"Filter"`, `"Role"`, `"Node"`, `"Pick"`, `"Any"`, `"__Type"`, `"Missing"`])}) ${introspect("__Type", 4)}`)
      if (chance(type === "Query" ? 0.05 : 0.003)) parts.push(`__schema { queryType ${introspect("__Type", 4)} mutationType { name } }`)
      // A copy would have the same labels.
      if (!isDivided && parts.length > 0 && chance(0.15)) parts.push(change(pick(parts as [string, ...Array<string>])))
      if (chance(isAbstract(type) ? 0.8 : 0.1)) {
        // On an interface, a union or a member, and rarely on a type that cannot be there.
        const narrowed = pick(["User", "Team", "Node", "Subject"])
        if (type !== "Query" && type !== "Mutation") for (const on of chance(0.5) ? [narrowed, narrowed === "User" ? "Team" : "User"] : [narrowed]) parts.push(`... on ${on}${makeDirectives(use)}${defer(type, use)} ${select(on, depth - 1)}`)
      }
      if (parts.length > 0 && chance(isDivided ? 0.5 : 0.2)) parts.push(fragment(type, parts.splice(Math.floor(random() * parts.length)), use))
      const known = fragments.filter((other) => other.type === type)
      if (known.length > 0 && chance(0.3)) parts.push(`...${pick(known as [typeof known[number], ...typeof known]).name}${makeDirectives(use)}${defer(type, use)}`)
      // These only say something when they run, so more of them are valid.
      if (isDivided && parts.length === 0) return "{ __typename }"
      return parts.length === 0 && chance(0.7) ? `{ ${pick(fields as readonly [Field, ...ReadonlyArray<Field>]).name} }` : `{ ${parts.join(pick([" ", "\n", ", ", " # comment\r\n"]))} }`
    }
    const operation = chance(0.3) ? "mutation" : "query"
    const body = select(operation === "query" ? "Query" : "Mutation", 3)
    const annotated = makeDirectives(use, false)
    const head = declared.length > 0 ? `${operation} ${name}(${declared.join(", ")})${annotated} ` : name === "" && annotated === "" && operation === "query" ? "" : `${operation} ${name}${annotated} `
    return { text: `${head}${body}`, variables }
  }

  /** Selects a field again, so that it has to merge, often with an argument that is a little different. */
  const change = (text: string): string =>
    chance(0.4) ? text : text.replace(...pick<readonly [RegExp, string]>([[/\$v0/, "$v1"], [/: (\d+)/, `: "$1"`], [/\[/, "[["], [/,[^,\]]*\]/, "]"], [/ \w+: [^\s,]+\)/, ")"]]))

  /** Removes, doubles or replaces a few characters, so that most of these documents are wrong. */
  const damage = (text: string): string => {
    const start = Math.floor(random() * text.length)
    const end = start + 1 + Math.floor(random() * 3)
    return text.slice(0, start) + pick(["", text.slice(start, end).repeat(2), "}", "{", "\"", "!", "$", "9", "x", ":", "\n", "\u0007"]) + text.slice(end)
  }

  return Array.from({ length: count }, (_, index) => {
    fragments = []
    labels = 0
    const operations = chance(0.1) ? [makeOperation("A"), makeOperation(pick(["B", "B", "A", ""]))] : [makeOperation(pick(["", "A"]))]
    const text = [...operations, ...fragments].map((definition) => definition.text).join("\n")
    const operationName = operations.length > 1 && chance(0.9) || chance(0.1) ? pick(["A", "A", "B", "B", ""]) : undefined
    return {
      id: `generated.${seed}.${index}`,
      schema: isDivided ? schema + incremental : schema,
      root: {
        node: makeNode(3),
        nodes: times(3, () => makeNode(2)),
        subject: makeNode(3),
        subjects: times(3, () => makeNode(2)),
        user: makeUser(3),
        save: makeUser(2),
        users: times(3, () => makeUser(2)),
        team: times(3, () => makeUser(2)),
        grid: times(3, () => pick<Json>([[1, 2], [], [3, null], null, [4, "x"]])),
        echo: { $arguments: true },
        count: chance(0.03) ? null : 3,
        any: pick<Json>([1.5, "a", null, { a: [1, null, { b: false }] }]),
        role: pick(["ADMIN", "GUEST", "OWNER", 1]),
        broken: failure
      },
      document: chance(isDivided ? 0.02 : 0.25) ? damage(text) : text,
      variables: Object.assign({}, ...operations.map((operation) => operation.variables)) as Readonly<Record<string, Json>>,
      ...(operationName === undefined ? {} : { operationName })
    }
  })
}
