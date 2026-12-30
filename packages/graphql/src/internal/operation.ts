/** Where a selection starts in the document, counted from 1. */
export interface Location {
  readonly line: number
  readonly column: number
}

/**
 * A selected field, after validation and with fragments, directives and
 * variables already applied.
 */
export interface Selection {
  /** The alias, or the name of the field without one. */
  readonly responseKey: string
  readonly field: string
  /** Given arguments only. An argument that the client leaves out has no entry. */
  readonly args?: ReadonlyMap<string, unknown>
  /** Absent for a leaf. */
  readonly selections?: ReadonlyArray<Selection>
  readonly locations?: ReadonlyArray<Location>
}

/** A query with its response keys merged, in the order in which they appear in the response. */
export interface Operation {
  readonly selections: ReadonlyArray<Selection>
}
