/**
 * Warns when the last successful upstream comparison is more than 48 hours old.
 * Only scheduled runs count: a manual run can replay an old commit.
 * It never fails: an unrelated change must not wait for upstream.
 */
import { spawnSync } from "node:child_process"
import { env } from "node:process"

const limitInHours = 48

const { status, stdout, stderr, error } = spawnSync("gh", [
  "run", "list", "--repo", env["GITHUB_REPOSITORY"] ?? "", "--workflow", "upstream-nightly.yml",
  "--branch", "main", "--event", "schedule", "--status", "success", "--limit", "1", "--json", "updatedAt", "--jq", ".[0].updatedAt // empty"
], { encoding: "utf8", timeout: 60_000 })

const warn = (text: string) => console.log(`::warning title=Upstream comparison::${text}`)
const finished = Date.parse(stdout?.trim() ?? "")
if (error !== undefined || status !== 0) {
  warn(`Cannot read the nightly runs: ${(error?.message ?? stderr).replace(/\s+/g, " ").trim()}`)
} else if (Number.isNaN(finished)) warn("No comparison has succeeded yet")
else {
  const hours = Math.floor((Date.now() - finished) / 3_600_000)
  if (hours >= limitInHours) warn(`The last successful comparison is ${hours} hours old`)
  else console.log(`The last successful comparison is ${hours} hours old`)
}
