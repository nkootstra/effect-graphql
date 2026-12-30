import type { Effect } from "effect"
import type { InputProblem } from "./coercion.ts"

/** Where a selection starts in the document, counted from 1. */
export interface Location {
  readonly line: number
  readonly column: number
}

/** Why an argument does not fit its type, with the place of the value that is wrong. */
export interface ArgumentProblem extends InputProblem {
  readonly location?: Location
}

/**
 * A selected field, after validation and with fragments, directives and
 * variables already applied.
 */
export interface Selection {
  /** The alias, or the name of the field without one. */
  readonly responseKey: string
  readonly field: string
  /** The decoded values of given arguments only. An argument that the client leaves out has no entry. */
  readonly args?: ReadonlyMap<string, Effect.Effect<unknown, ArgumentProblem>>
  /** Absent for a leaf. */
  readonly selections?: ReadonlyArray<Selection>
  readonly locations?: ReadonlyArray<Location>
}

/** A query with its response keys merged, in the order in which they appear in the response. */
export interface Operation {
  readonly selections: ReadonlyArray<Selection>
}
