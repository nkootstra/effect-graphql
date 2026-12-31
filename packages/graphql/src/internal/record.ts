import { definition } from "./definition.ts"
import type { ArgumentPlan } from "./registry.ts"

/**
 * An object without a prototype, so a key such as `__proto__` is a normal key,
 * and `constructor` is absent until something adds it.
 */
export const emptyRecord = <A>(): Record<string, A> => Object.create(null) as unknown as Record<string, A>

/** An object with exactly these keys, in this order, and no prototype. */
export const recordOf = <A>(entries: Iterable<readonly [string, A]>): Readonly<Record<string, A>> => {
  const record = emptyRecord<A>()
  for (const [key, value] of entries) record[key] = value
  return record
}

type DefaultedPlan = ArgumentPlan & Required<Pick<ArgumentPlan, "defaultInput">>

/** What is needed of the fields that a value leaves out. */
interface Absent {
  /** The arguments or fields that have no default and cannot be null. */
  readonly required: ReadonlyArray<readonly [name: string, plan: ArgumentPlan]>
  readonly defaulted: ReadonlyArray<readonly [name: string, plan: DefaultedPlan]>
  /** The names that every object has a member with, such as `constructor`. */
  readonly inherited: ReadonlyArray<string>
}

/** Kept for each declaration, because a request can have many small values of a type with many fields. */
const known = new WeakMap<ReadonlyMap<string, ArgumentPlan>, Absent>()

/** Expects a declaration that is complete, apart from the values of its defaults. */
export const absentIn = (declared: ReadonlyMap<string, ArgumentPlan>): Absent => {
  const found = known.get(declared)
  if (found !== undefined) return found
  const absent = {
    required: [...declared].filter(([, { defaultInput, type }]) => defaultInput === undefined && type.kind === "NonNull"),
    defaulted: [...declared].filter((entry): entry is [string, DefaultedPlan] => entry[1].defaultInput !== undefined),
    inherited: [...declared.keys()].filter((name) => name in Object.prototype)
  }
  known.set(declared, absent)
  return absent
}

/**
 * The arguments, or an input object, that a resolver receives. TypeScript gives
 * every object the members of `Object.prototype`, such as `hasOwnProperty`, so
 * they have to exist here too. The exception is a declared name that is one of
 * these: when the client leaves it out, it is `undefined` and not the inherited
 * member.
 */
export const argumentsOf = (
  declared: ReadonlyMap<string, ArgumentPlan>,
  given: ReadonlyArray<readonly [string, unknown]>
): Readonly<Record<string, unknown>> => {
  const args = Object.fromEntries(given)
  const hidden = absentIn(declared).inherited.filter((name) => !Object.hasOwn(args, name))
  if (hidden.length === 0) return args
  const prototype = Object.create(Object.prototype, Object.fromEntries(hidden.map((name) => [name, { value: undefined }]))) as unknown as object
  return Object.create(prototype, Object.getOwnPropertyDescriptors(args)) as unknown as Record<string, unknown>
}

/**
 * What a record of the application declares, by name. In `{ __proto__: Int }`
 * JavaScript makes the type the prototype of the record, and TypeScript counts
 * it as an entry. It is one here too, so that its name is refused.
 */
export const declaredIn = <A>(record: Readonly<Record<string, { readonly [definition]: A }>>): ReadonlyArray<readonly [name: string, declared: A]> => {
  const entries = Object.entries(record).map(([name, value]) => [name, value?.[definition]] as const)
  const inherited = (record as { readonly [definition]?: A })[definition]
  return inherited === undefined ? entries : [["__proto__", inherited], ...entries]
}
