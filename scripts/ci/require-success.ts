/**
 * Decides the required `graphql-conformance` check. NEEDS holds GitHub's
 * `toJSON(needs)`; the arguments name the jobs that must be in it. Skipped and
 * cancelled jobs count as failures.
 */
import { env } from "node:process"

const required = process.argv.slice(2)
const needs = JSON.parse(env["NEEDS"] ?? "{}") as Record<string, { readonly result?: string } | undefined>

if (required.length === 0) throw new Error("Name at least one required job")
for (const job of required) {
  const result = needs[job]?.result ?? "missing"
  console.log(`${result === "success" ? "PASS" : "FAIL"} ${job}: ${result}`)
  if (result !== "success") process.exitCode = 1
}
for (const job of Object.keys(needs)) {
  if (!required.includes(job)) {
    console.log(`FAIL ${job}: not listed as required`)
    process.exitCode = 1
  }
}
