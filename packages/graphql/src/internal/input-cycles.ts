import { Array as Arr, Predicate } from "effect"
import type { InputDefinition } from "./definition.ts"
import { absentIn } from "./record.ts"
import { type InputObjectPlan, namedType } from "./registry.ts"

/** The input object that a value of this type has to contain. A list can be empty, so it needs nothing. */
const needs = (type: InputDefinition): string | undefined => {
  const nullable = type.kind === "NonNull" ? type.inner : type
  return nullable.kind === "InputObject" ? nullable.name : undefined
}

/**
 * The names of the types that no finite value fits. A value can be built from
 * the inside out, so this first finds the types that need no other type, then
 * those that only need these, and so on. What is left needs itself, or a type
 * that does.
 */
export const findUnbuildable = (types: ReadonlyArray<InputObjectPlan>): ReadonlyArray<string> => {
  const names = new Set(types.map(({ name }) => name))
  /** How many fields still wait for a type, and which types wait for a name, once for each field. */
  const waiting = new Map<string, number>()
  const dependents = new Map<string, Array<string>>()
  for (const { fields, isOneOf, name } of types) {
    const required = [...fields.values()].filter(({ type }) => isOneOf || type.kind === "NonNull").map(({ type }) => needs(type))
    const needed = required.filter((need): need is string => need !== undefined && names.has(need))
    // A OneOf input object needs a value for one field, whichever that is.
    waiting.set(name, !isOneOf ? needed.length : needed.length < required.length || required.length === 0 ? 0 : 1)
    for (const need of needed) {
      const others = dependents.get(need) ?? []
      others.push(name)
      dependents.set(need, others)
    }
  }
  const built = new Set([...names].filter((name) => waiting.get(name) === 0))
  // A Set also visits the entries that are added during the loop.
  for (const name of built) {
    for (const dependent of dependents.get(name) ?? []) {
      const left = (waiting.get(dependent) ?? 0) - 1
      waiting.set(dependent, left)
      if (left === 0) built.add(dependent)
    }
  }
  return [...names].filter((name) => !built.has(name))
}

/** A value inside a default. It has a `place` when it is the default of a field itself. */
interface Visit {
  readonly place?: string
  readonly type: InputDefinition
  readonly input: unknown
}

/**
 * The fields, such as `Filter.nested`, whose default needs itself. Each default
 * is read once. It does not call itself, because a chain of defaults can be
 * longer than calls can be.
 */
export const findDefaultCycles = (types: ReadonlyArray<InputObjectPlan>): ReadonlyArray<string> => {
  const byName = new Map(types.map((type) => [type.name, type]))
  /** Kept for each type, because every item of a list asks for the same one. */
  const plans = new Map<InputDefinition, InputObjectPlan | undefined>()
  const planOf = (type: InputDefinition): InputObjectPlan | undefined => {
    if (!plans.has(type)) plans.set(type, byName.get(namedType(type)?.name ?? ""))
    return plans.get(type)
  }
  const cycles: Array<string> = []
  const states = new Map<string, "open" | "done">()

  const defaultsOf = ({ fields, name }: InputObjectPlan, given?: ReadonlyMap<string, unknown>): ReadonlyArray<Visit> =>
    [
      ...[...given ?? []].flatMap(([field, input]): ReadonlyArray<Visit> => {
        const type = fields.get(field)?.type
        return type === undefined ? [] : [{ type, input }]
      }),
      ...absentIn(fields).defaulted.flatMap(([field, { defaultInput, type }]): ReadonlyArray<Visit> =>
        given?.has(field) || defaultInput === undefined ? [] : [{ place: `${name}.${field}`, type, input: defaultInput.value }])
    ]
  const partsOf = ({ input, type }: Visit): ReadonlyArray<Visit> => {
    const plan = planOf(type)
    if (plan === undefined) return []
    // Every list has its brackets here, because the type encoded the value.
    if (Arr.isArray(input)) return input.map((item: unknown) => ({ type, input: item }))
    return Predicate.isObject(input) ? defaultsOf(plan, new Map(Object.entries(input))) : []
  }

  /** What is left to visit, the last one first. A text is a place whose parts are all visited. */
  const left: Array<Visit | string> = types.flatMap((type) => defaultsOf(type)).toReversed()
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    if (typeof next === "string") {
      states.set(next, "done")
      continue
    }
    const { place } = next
    if (place !== undefined) {
      if (states.get(place) === "open") cycles.push(place)
      if (states.has(place)) continue
      states.set(place, "open")
      left.push(place)
    }
    for (const part of partsOf(next).toReversed()) left.push(part)
  }
  return cycles
}
