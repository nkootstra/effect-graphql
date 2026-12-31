/**
 * Compares what two builds of the library do, before a change of the engine is merged:
 *
 *     node packages/graphql/test/compare-behavior/run.ts <old dist> <new dist> [seed] [number of random cases] [start of the names]
 *
 * It fails when they differ in the data, the errors, the order in which values are read,
 * the resolvers that run, the logs, the spans or the work that they count. Some of that,
 * such as which siblings of a failure still report theirs, is no promise of the library.
 * So a difference is a reason to look, and the contracts say what is right.
 */
import { spawn } from "node:child_process"
import { join, relative } from "node:path"
import { createInterface } from "node:readline"
import { makeCases } from "./cases.ts"

const [, , before, after, seed = "1", count = "1500", only = ""] = process.argv
if (before === undefined || after === undefined) throw new Error("Give the directories of two builds, each with an index.js")

type Traced = readonly [id: string, parts: Readonly<Record<string, string>>]

/** Each build has a process of its own, and the pipe between them keeps one from running far ahead. */
const start = (directory: string) => {
  const child = spawn(process.execPath, [join(import.meta.dirname, "trace.ts"), directory, seed, count, only], { stdio: ["ignore", "pipe", "inherit"] })
  const ended = new Promise<number | null>((resolve) => {
    child.once("close", resolve)
  })
  return { ended, lines: createInterface({ input: child.stdout })[Symbol.asyncIterator]() }
}

/** The first line in which two texts differ, cut off around the place. */
const firstDifference = (one: string, other: string) => {
  const [left, right] = [one.split("\n"), other.split("\n")]
  const found = left.findIndex((text, index) => text !== right[index])
  const line = found === -1 ? left.length : found
  const [a, b] = [left[line] ?? "(nothing more)", right[line] ?? "(nothing more)"]
  let at = 0
  while (at < a.length && a[at] === b[at]) at++
  const cut = (text: string) => `${at > 60 ? "…" : ""}${text.slice(Math.max(0, at - 60), at + 160)}`
  return { line: line + 1, before: cut(a), after: cut(b) }
}

const cases = makeCases(Number(seed), Number(count), only)
if (cases.length === 0) throw new Error(`No case has a name that starts with ${only}`)
const [old, next] = [start(before), start(after)]
const differences = new Map<string, Array<{ readonly id: string; readonly before: string; readonly after: string }>>()
let refused = 0
let compared = 0
const mostReads = { before: 0, after: 0, more: 0, fewer: 0 }
for (const { id } of cases) {
  const [left, right] = [await old.lines.next(), await next.lines.next()]
  if (left.done === true || right.done === true) throw new Error(`The ${left.done === true ? "old" : "new"} build stopped at ${id}. What it printed is above`)
  const [[leftId, one], [rightId, other]] = [JSON.parse(left.value) as Traced, JSON.parse(right.value) as Traced]
  if (leftId !== id || rightId !== id) throw new Error(`The builds ran other cases than ${id}`)
  compared++
  if ("refused" in one) refused++
  for (const part of new Set([...Object.keys(one), ...Object.keys(other)])) {
    const [a = "(missing)", b = "(missing)"] = [one[part], other[part]]
    if (part === "readsAfterInterruption") {
      mostReads.before = Math.max(mostReads.before, Number(a))
      mostReads.after = Math.max(mostReads.after, Number(b))
      if (Number(b) < Number(a)) mostReads.fewer++
      if (Number(b) <= Number(a)) continue
      mostReads.more++
    }
    if (a !== b) differences.set(part, [...differences.get(part) ?? [], { id, before: a, after: b }])
  }
}
const codes = await Promise.all([old.ended, next.ended])
if (codes.some((code) => code !== 0)) throw new Error(`A build ended with ${codes.join(" and ")}`)
// Two builds that refuse the same document agree about nothing else.
if (refused > cases.length / 50) throw new Error(`${refused} of ${cases.length} cases are refused before they run`)

for (const [part, found] of differences) {
  console.log(`${part}: ${found.length} cases differ`)
  for (const { after: right, before: left, id } of found.slice(0, 3)) {
    const place = firstDifference(left, right)
    console.log(`  ${id}\n    line ${place.line}\n    before: ${place.before}\n    after:  ${place.after}`)
  }
}
console.log(JSON.stringify({
  before: relative(process.cwd(), before), after: relative(process.cwd(), after), seed: Number(seed), compared, refused,
  readsAfterInterruption: mostReads, differences: Object.fromEntries([...differences].map(([part, found]) => [part, found.length]))
}))
process.exitCode = differences.size === 0 ? 0 : 1
