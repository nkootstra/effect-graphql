import { defineConfig } from "vitest/config"

const conformance = (name: string, file: string) => ({
  // These tests start processes, so the default of 5 seconds is too short for a busy machine.
  test: { name, include: [`test/conformance/${file}.test.ts`], testTimeout: 60_000, hookTimeout: 60_000 }
})

export default defineConfig({
  test: {
    projects: [
      { test: { name: "contracts", include: ["packages/graphql/test/**/*.{test,spec}.ts"] } },
      conformance("core-conformance", "core"),
      conformance("reference-parity", "reference"),
      conformance("http-conformance", "http"),
      {
        test: {
          name: "tooling",
          include: ["test/**/*.{test,spec}.ts"],
          exclude: ["test/conformance/{core,reference,http}.test.ts"],
          testTimeout: 180_000
        }
      }
    ]
  }
})
