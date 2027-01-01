import type { Complete, ErrorPosition, Json, Outcome } from "./outcome.ts"

type Path = NonNullable<ErrorPosition["path"]>

const text = (value: unknown): string => JSON.stringify(value)
const isWithin = (path: Path, place: Path): boolean => path.length > place.length && place.every((step, index) => step === path[index])

/** The locations of an error, whose order has no meaning. That they are all the same is stricter than the specification. */
export const locationsOf = ({ locations = [] }: ErrorPosition) => locations.map(({ column, line }) => text([line, column])).toSorted()

/** The data with a null at this place, unless there is one around it. */
const withNull = (data: Json, [step, ...rest]: Path): Json => {
  if (data === null || step === undefined) return null
  if (Array.isArray(data)) return data.map((item: Json, index) => index === step ? withNull(item, rest) : item)
  if (typeof data !== "object") return data
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, key === step ? withNull(value, rest) : value]))
}

/** The place of the field whose value holds this one, or `[]` for the root. */
const parentOf = (path: Path): Path => {
  let end = path.length - 1
  while (typeof path[end - 1] === "number") end--
  return path.slice(0, end)
}

/** A resolver that ran or can run, below the one that returned its object. */
interface Call {
  readonly name: string
  /** The position of the object, when it was in a list. */
  readonly item: string
  readonly required: boolean
  /** Whether its field fails, and that error was not reported. */
  readonly unreported: boolean
  readonly children: Array<Call>
}

/** The calls of an outcome, or nothing when one of them started before the call that returned its object. */
const treeOf = ({ calls, origins = [] }: Outcome): ReadonlyArray<Call> | undefined => {
  if (origins.length !== calls.length) return undefined
  const nodes: Array<Call> = []
  const roots: Array<Call> = []
  for (const [index, name] of calls.entries()) {
    const [parent, ...item] = origins[index] ?? []
    const siblings = parent === undefined ? roots : nodes[parent]?.children
    if (siblings === undefined) return undefined
    const node: Call = { name, item: text(item), required: false, unreported: false, children: [] }
    nodes.push(node)
    siblings.push(node)
  }
  return roots
}

/**
 * What is wrong with the order of the root fields of a mutation. Each starts
 * after everything below the one before, in the order of the document. An engine
 * may only leave out the last ones, when an error makes all of the data null.
 * `isDivided` says for a response key that a part below it can come later, so
 * that what is below it is not compared with the next one.
 */
export const serialProblems = ({ calls, origins = [] }: Outcome, complete: Complete, isDivided: (key: Path[number] | undefined) => boolean = () => false): ReadonlyArray<string> => {
  const roots: Array<number> = []
  for (const [index] of calls.entries()) {
    const parent = origins[index]?.[0]
    roots.push(parent === undefined ? index : roots[parent] ?? index)
  }
  if (!calls[0]?.startsWith("Mutation.")) return []
  const started = [...new Set(roots)]
  const expected = complete.calls.filter(({ path }) => path.length === 1)
  const names = started.map((index) => calls[index])
  if (text(names) !== text(expected.slice(0, started.length).map(({ call }) => call))) return [`calls: ${text(names)} do not start in the order ${text(expected.map(({ call }) => call))}`]
  const isLate = roots.some((root, index) => {
    const position = started.indexOf(root)
    const next = started[position + 1]
    return next !== undefined && next < index && !isDivided(expected[position]?.path[0])
  })
  return isLate ? [`calls: ${text(calls)} from ${text(origins)} has a root field that starts before the one before it has ended`] : []
}

/** Every call that is possible, of which some are required. */
const possibleTree = (calls: Complete["calls"], isRequired: (path: Path) => boolean, isUnreported: (path: Path) => boolean, parent: Path = []): Array<Call> =>
  calls.filter(({ path }) => text(parentOf(path)) === text(parent)).map(({ call, path }) => ({
    name: call,
    item: text(path.slice(parent.length, -1)),
    required: isRequired(path),
    unreported: isUnreported(path),
    children: possibleTree(calls, isRequired, isUnreported, path)
  }))

/**
 * Whether the calls that ran are possible ones, with all that are required. The
 * library does not know response keys, so fields with the same name are tried
 * for each other.
 */
const fits = (ran: ReadonlyArray<Call>, [first, ...others]: ReadonlyArray<Call>): boolean => {
  if (first === undefined) return ran.length === 0
  const found = ran.some((call, index) =>
    call.name === first.name && call.item === first.item && !first.unreported && fits(call.children, first.children) && fits(ran.toSpliced(index, 1), others)
  )
  return found || !first.required && fits(ran, others)
}

/** What is wrong with the calls that ran. `isRequired` says it for the place of a field, and `isUnreported` whether it fails without an error for it. */
export const callProblems = (outcome: Outcome, { calls }: Complete, isRequired: (path: Path) => boolean, isUnreported: (path: Path) => boolean): ReadonlyArray<string> => {
  const ran = treeOf(outcome)
  if (ran === undefined) return ["calls: one ran before the resolver that returned its object"]
  return fits(ran, possibleTree(calls, isRequired, isUnreported)) ? [] : [`calls: ${text(outcome.calls)} from ${text(outcome.origins)} is not possible`]
}

/**
 * What is wrong with the list of what is possible itself. It cannot be used then,
 * and says nothing about any engine but the one that made it.
 */
export const completeProblems = (complete: Complete | undefined): ReadonlyArray<string> => {
  if (complete === undefined) return ["complete: nothing says which errors and resolvers are possible"]
  // Without propagation only an error in the conditions of the root fields does this. It has no path, and no resolver runs.
  if (complete.data === null) {
    const [error, ...others] = complete.errors
    const isExplained = error !== undefined && error.path === undefined && others.length + complete.calls.length === 0
    return isExplained ? [] : ["complete: nothing explains that all of the data is null"]
  }
  const [errors, nulls] = [complete.errors.map(({ path }) => text(path)), complete.needsError.map(text)].map((paths) => text(paths.toSorted()))
  return errors === nulls ? [] : [`complete: its errors are at ${errors}, but the nulls that need one at ${nulls}`]
}

/**
 * What is wrong with an outcome by itself. A rejected request has errors without
 * a path, no data, and ran no resolver.
 *
 * An execution has to follow from `complete`. An engine may cancel the siblings
 * of a failed field when a field around them becomes null.
 * - The data has each null that the possible errors make, and no other change.
 *   At least one reported error makes exactly that null.
 * - Each error is a possible one with a path, and no place has two. A possible
 *   error is only missing when it is inside the null of another one.
 * - The root fields of a mutation run in order. See `serialProblems`.
 * - Only resolvers inside such a null may be left out, except those that lead to
 *   a reported error. Each runs after the one that returned its object. When
 *   one ran and its field fails, that error is reported, because the resolvers of
 *   a case never wait and an engine can only cancel what did not happen yet.
 */
export const outcomeProblems = (outcome: Outcome, complete: Complete | undefined): ReadonlyArray<string> => {
  if (outcome.phase !== "execute") {
    return [
      ...outcome.errors.length === 0 ? ["errors: a rejected request has none"] : [],
      ...outcome.errors.some(({ path }) => path !== undefined) ? [`errors: a rejected request has one with a path in ${text(outcome.errors)}`] : [],
      ..."data" in outcome ? ["data: a rejected request has data"] : [],
      ...outcome.calls.length > 0 ? [`calls: ${text(outcome.calls)} ran for a rejected request`] : []
    ]
  }
  const incomplete = completeProblems(complete)
  if (complete === undefined || incomplete.length > 0) return incomplete
  const found: Array<string> = []
  const { errors } = outcome
  const data = complete.errors.reduce((before, { nulls }) => withNull(before, nulls), complete.data)
  if (text(outcome.data) !== text(data)) found.push(`data: ${text(outcome.data)} has to be ${text(data)}`)

  const same = (error: ErrorPosition) => text([error.path, locationsOf(error)])
  const reported = new Set(errors.map(same))
  if (complete.data !== null && errors.some(({ path = [] }) => path.length === 0)) found.push(`errors: one has no path in ${text(errors)}`)
  if (new Set(errors.map(({ path }) => text(path))).size < errors.length) found.push(`errors: one place has two in ${text(errors)}`)
  const possible = new Set(complete.errors.map(same))
  for (const error of errors) if (!possible.has(same(error))) found.push(`errors: ${text(error)} is not possible`)

  // The nulls that no other one is around.
  const places = complete.errors.map(({ nulls }) => nulls).filter((place, _, all) => !all.some((other) => isWithin(place, other)))
  const made = new Set(complete.errors.filter((error) => reported.has(same(error))).map(({ nulls }) => text(nulls)))
  for (const place of new Set(places.map(text))) if (!made.has(place)) found.push(`errors: none of them makes ${place} null`)
  const isInside = (path: Path): boolean => places.some((place) => isWithin(path, place))
  for (const error of complete.errors) {
    if (!isInside(error.path ?? []) && !reported.has(same(error))) found.push(`errors: ${text(error.path)} is missing`)
  }

  const isRequired = (path: Path): boolean => !isInside(path) || errors.some((error) => isWithin([...error.path ?? [], ""], path))
  const isUnreported = (path: Path): boolean => complete.errors.some((error) => text(error.path) === text(path) && !reported.has(same(error)))
  return [...found, ...callProblems(outcome, complete, isRequired, isUnreported), ...serialProblems(outcome, complete)]
}

/**
 * Describes how two engines disagree about a request without an expected
 * result. They have to stop in the same phase, and `outcomeProblems` checks the
 * rest of each: an execution has only one correct result. An engine may report
 * more or fewer violations of a document, but the place of a syntax error and
 * the variables that are wrong have to be the same.
 */
export const disagreements = (left: Outcome, right: Outcome): ReadonlyArray<string> => {
  const compare = (what: string, view: (outcome: Outcome) => string): ReadonlyArray<string> =>
    view(left) === view(right) ? [] : [`${what}: ${view(left)} and ${view(right)}`]
  if (left.phase !== right.phase) return compare("phase", ({ phase }) => phase)
  if (left.phase === "execute" || left.phase === "validate") return []
  return compare("locations", ({ errors }) => text([...new Set(errors.map((error) => text(locationsOf(error))))].toSorted()))
}
