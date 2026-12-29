export type CheckName = "import-graph" | "runtime-ownership" | "public-types" | "manifest"

export interface Violation {
  readonly check: CheckName
  readonly location: string
  readonly message: string
}

export const formatViolation = (violation: Violation): string =>
  `[${violation.check}] ${violation.location}: ${violation.message}`
