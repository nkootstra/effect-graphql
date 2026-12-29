import { globSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { ConformanceCase } from "./outcome.ts"

/** Every case, with expectations written from the specification and not from an engine's output. */
export const loadCorpus = (directory = join(import.meta.dirname, "corpus")): ReadonlyArray<ConformanceCase> => {
  const cases = globSync("*.json", { cwd: directory }).toSorted().flatMap((file) =>
    JSON.parse(readFileSync(join(directory, file), "utf8")) as ReadonlyArray<ConformanceCase>
  )
  if (cases.length === 0) throw new Error(`No conformance cases in ${directory}`)
  const ids = new Set<string>()
  for (const { id, expected } of cases) {
    if (ids.has(id)) throw new Error(`Two conformance cases are called ${id}`)
    ids.add(id)
    // A misspelled resolver would make its error optional without anyone noticing.
    const { calls, errors, optionalCalls = [] } = expected
    const unknown = [
      ...optionalCalls.filter((call) => !calls.includes(call)),
      ...errors.flatMap(({ raisedBy }) => raisedBy === undefined || optionalCalls.includes(raisedBy) ? [] : [raisedBy])
    ]
    if (unknown.length > 0) throw new Error(`${id} marks an unknown call as optional: ${unknown.join()}`)
  }
  return cases
}
