import type { Effect } from "effect"
import type { InputProblem } from "./coercion.ts"
import type { OperationType } from "./language/ast.ts"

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
  /**
   * What is selected below it when its value has the object type with this name. Absent for a leaf.
   * It gives `count` how many selections of the document it read for that, if this request had not read them before.
   */
  readonly selections?: (type: string, count?: (read: number) => void) => ReadonlyArray<Selection>
  /** At most how many selections one object can have here. */
  readonly most?: () => number
  /** At most how many selections of the document `selections` still has to read for a type, or 0 when it has read them. Known before it reads them. */
  readonly unread?: (type: string) => number
  /** Runs the work for an object of a type. It waits when the unfinished objects at its depth use too many selections. */
  readonly using?: <A, E, R>(type: string, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly locations?: ReadonlyArray<Location>
  /** Why the object that this is selected from has no value: a condition of its selections is null. It is then its only selection. */
  readonly refused?: { readonly message: string; readonly location: Location }
}

/** An operation with its response keys merged, in the order in which they appear in the response. */
export interface Operation {
  readonly type: OperationType
  /** The event that a subscription runs for, which its root field resolves from. Other operations start without a value. */
  readonly event?: unknown
  readonly selections: ReadonlyArray<Selection>
}
