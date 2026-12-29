/**
 * Records which editions the specifications have published and where their
 * drafts are. A new edition is a warning: adopting it is a reviewed change.
 *
 * Usage: standards.ts --out <file>
 */
import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { adoptedEdition, newestEdition, type Standard, standards as sources } from "./editions.ts"

const { values } = parseArgs({ options: { out: { type: "string" } } })
if (values.out === undefined) throw new Error("--out is required")

const standards: Array<Standard> = []
for (const { name, index, repository } of sources) {
  const response = await fetch(index, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`${index} answered ${response.status}`)
  const head = spawnSync("git", ["ls-remote", "--exit-code", repository, "HEAD"], { encoding: "utf8" })
  const draft = head.stdout.split("\t")[0] ?? ""
  if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(draft)) throw new Error(`Cannot read HEAD of ${repository}\n${head.stderr}`)
  const newest = newestEdition(await response.text(), index)
  standards.push({ name, adopted: adoptedEdition, newest, draft })
  console.log(`${name}: newest edition ${newest}, draft ${draft}`)
  if (newest !== adoptedEdition) console.log(`::warning::${name} published ${newest}; this project follows ${adoptedEdition}`)
}
writeFileSync(values.out, `${JSON.stringify(standards, null, 2)}\n`)
