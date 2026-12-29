import { expect, it } from "vitest"

it("fails on purpose, to show that main refuses a failing pull request", () => {
  expect("merged").toBe("refused")
})
