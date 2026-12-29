/**
 * Runs the conformance corpus with one GraphQL.js build and writes its report.
 *
 * Usage: run-corpus.ts --out <file> --reference <package directory, or "pinned">
 */
import { writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { loadCorpus } from "../../test/conformance/corpus.ts"
import { runReference } from "../../test/conformance/engines.ts"

const { values } = parseArgs({ options: { out: { type: "string" }, reference: { type: "string" } } })
if (values.out === undefined) throw new Error("--out is required")
// Without a default, a lost argument cannot compare the pinned package with itself.
if (values.reference === undefined || values.reference === "") throw new Error("--reference is required: a package directory, or `pinned`")

const report = runReference(loadCorpus(), values.reference === "pinned" ? undefined : values.reference)
writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`)
console.log(`GraphQL.js ${report.version} from ${report.entry} ran ${Object.keys(report.outcomes).length} cases`)
