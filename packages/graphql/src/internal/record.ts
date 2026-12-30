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
