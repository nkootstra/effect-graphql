import { afterAll, type RunnerTask, type RunnerTestSuite } from "vitest"

const markedToFail = (task: RunnerTask): ReadonlyArray<string> =>
  task.type === "test" ? task.fails === true ? [task.fullTestName] : [] : task.tasks.flatMap(markedToFail)

/**
 * Vitest reports a test marked with `it.fails` as passed when its assertion
 * fails, and the JSON report does not mention the mark. Such a test says that
 * something is broken, so no suite may count it as evidence. Every project in
 * vitest.config.ts loads this file.
 */
afterAll(({}, file: Readonly<RunnerTestSuite>) => {
  const names = markedToFail(file)
  if (names.length > 0) throw new Error(`A test may not be marked to fail: ${names.join(", ")}`)
})
