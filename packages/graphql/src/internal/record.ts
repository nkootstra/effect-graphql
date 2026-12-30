/**
 * An object with exactly these keys, in this order. It has no prototype, so a
 * key such as `__proto__` is a normal key, and `constructor` is absent unless
 * it is one of the entries.
 */
export const recordOf = <A>(entries: Iterable<readonly [string, A]>): Readonly<Record<string, A>> => {
  const record = Object.create(null) as unknown as Record<string, A>
  for (const [key, value] of entries) record[key] = value
  return record
}

/**
 * The arguments that a resolver receives. TypeScript gives every object the
 * members of `Object.prototype`, such as `hasOwnProperty`, so they have to exist
 * here too. The exception is a declared argument with such a name: when the
 * client leaves it out, it is `undefined` and not the inherited member.
 */
export const argumentsOf = (
  declared: Iterable<string>,
  given: ReadonlyArray<readonly [string, unknown]>
): Readonly<Record<string, unknown>> => {
  const args = Object.fromEntries(given)
  const hidden = [...declared].filter((name) => name in Object.prototype && !Object.hasOwn(args, name))
  if (hidden.length === 0) return args
  const prototype = Object.create(Object.prototype, Object.fromEntries(hidden.map((name) => [name, { value: undefined }]))) as unknown as object
  return Object.create(prototype, Object.getOwnPropertyDescriptors(args)) as unknown as Record<string, unknown>
}
