import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

const setupFiles = ["test/setup/expected-failures.ts"]

/** The example imports the library by its name. Here that is the source, so no build has to come first. */
const resolve = { alias: { "@nkootstra/effect-graphql": fileURLToPath(new URL("packages/graphql/src/index.ts", import.meta.url)) } }

const conformance = (name: string, file: string) => ({
  resolve,
  // These tests start processes, so the default of 5 seconds is too short for a busy machine.
  test: { name, setupFiles, include: [`test/conformance/${file}.test.ts`], testTimeout: 60_000, hookTimeout: 60_000 }
})

export default defineConfig({
  test: {
    projects: [
      { test: { name: "contracts", setupFiles, include: ["packages/graphql/test/**/*.{test,spec}.ts"] } },
      {
        resolve,
        test: { name: "example", setupFiles, include: ["examples/*/test/**/*.{test,spec}.ts"] }
      },
      conformance("core-conformance", "core"),
      conformance("reference-parity", "reference"),
      conformance("http-conformance", "http"),
      {
        test: {
          name: "tooling",
          setupFiles,
          include: ["test/**/*.{test,spec}.ts"],
          exclude: ["test/conformance/{core,reference,http}.test.ts"],
          testTimeout: 180_000
        }
      }
    ]
  }
})
