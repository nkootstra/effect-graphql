import type { Json } from "./outcome.ts"

const isObject = (value: unknown): value is { readonly [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export type Recorder = ReturnType<typeof makeRecorder>

/** Records the resolvers that ran, and which call returned the object that each of them got. See `Outcome.origins`. */
export const makeRecorder = () => {
  const calls: Array<string> = []
  const origins: Array<ReadonlyArray<number>> = []
  const waiting = new Map<string, Array<() => void>>()
  const origin = new WeakMap<object, ReadonlyArray<number>>()
  // Copies each object, because two calls can return the same one of the case.
  const trace = (value: Json, place: ReadonlyArray<number>): unknown => {
    if (Array.isArray(value)) return value.map((item: Json, index) => trace(item, [...place, index]))
    if (!isObject(value)) return value
    const copy = { ...value }
    origin.set(copy, place)
    return copy
  }
  return {
    /** Records a call. The resolver has to return what the result makes of its value. */
    onCall: (call: string, parent: unknown) => {
      const index = calls.push(call) - 1
      origins.push(isObject(parent) ? origin.get(parent) ?? [] : [])
      for (const resume of waiting.get(call)?.splice(0) ?? []) setImmediate(resume)
      return (value: Json) => trace(value, [index])
    },
    /**
     * Continues a resolver after the first call with this name, also when that was
     * earlier. It does so in a later turn, and an engine that does not wait for the
     * resolver has then started what comes next.
     */
    whenCalled: (call: string, resume: () => void) => {
      if (calls.includes(call)) setImmediate(resume)
      else waiting.set(call, [...waiting.get(call) ?? [], resume])
    },
    /** What was recorded since the last time. */
    take: () => ({ calls: calls.splice(0), origins: origins.splice(0) })
  }
}
