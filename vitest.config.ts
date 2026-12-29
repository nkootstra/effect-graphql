import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    projects: [
      { test: { name: "contracts", include: ["packages/graphql/test/**/*.{test,spec}.ts"] } },
      { test: { name: "tooling", include: ["test/**/*.{test,spec}.ts"], testTimeout: 180_000 } }
    ]
  }
})
