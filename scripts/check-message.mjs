import { readFileSync } from "node:fs"

const raw = readFileSync(process.argv[2] ?? 0, "utf8")
const [subject = "", blank, comment] = raw.replace(/\r\n?/g, "\n").split("\n")
const header = /^(feat|fix|docs|test|refactor|perf|build|ci|chore|style|revert)(\([a-z0-9._/-]+\))?!?: \S.*$/
const label = /^(praise|nitpick|suggestion|issue|question|thought|chore|note|typo|polish|todo)( \([^()\r\n]+\))?: \S.*$/
if (!header.test(subject) || blank !== "" || !label.test(comment ?? "")) {
  console.error("Expected a conventional subject, blank line and labeled Conventional Comment.")
  process.exitCode = 1
}
