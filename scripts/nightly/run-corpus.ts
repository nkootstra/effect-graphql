/**
 * Runs the conformance corpus and the generated cases of a seed with one
 * engine, and writes its report. Every engine has to get the same seed. The
 * report of the library also says how it divides responses into parts, in
 * comparison with the pinned GraphQL.js.
 *
 * Usage: SEED=<number> run-corpus.ts --out <file> --engine <"native", "pinned", or the directory of a GraphQL.js package>
 */
import { writeFileSync } from "node:fs"
import { env } from "node:process"
import { parseArgs } from "node:util"
import { runNative, runReference } from "../../test/conformance/engines.ts"
import { compareParts } from "../../test/conformance/parts.ts"
import { nightlyCases, parseSeed, partsCases } from "./cases.ts"

const { values: { engine = "", out } } = parseArgs({ options: { out: { type: "string" }, engine: { type: "string" } } })
if (out === undefined) throw new Error("--out is required")
// Without a default, a lost argument cannot compare the pinned package with itself.
if (engine === "") throw new Error("--engine is required: `native`, `pinned` or a package directory")

const seed = parseSeed(env["SEED"])
const { corpus, generated } = nightlyCases(seed)
const cases = [...corpus, ...generated]
const report = engine === "native" ? runNative(cases) : runReference(cases, engine === "pinned" ? undefined : engine)
const compareInParts = () => {
  const inParts = partsCases(seed)
  return { parts: compareParts(inParts, runNative(inParts)) }
}
writeFileSync(out, `${JSON.stringify({ ...report, ...engine === "native" ? compareInParts() : {} }, null, 2)}\n`)
console.log(`${report.engine} ${report.version} from ${report.entry} ran ${Object.keys(report.outcomes).length} of ${cases.length} cases`)
