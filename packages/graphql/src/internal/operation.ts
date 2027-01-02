import type { Effect } from "effect"
import type { InputProblem } from "./coercion.ts"
import type { DirectiveNode, OperationType } from "./language/ast.ts"
import type { LeafPlace } from "./scalars.ts"

/** Where a selection starts in the document, counted from 1. */
export interface Location {
  readonly line: number
  readonly column: number
}

/** Why an argument does not fit its type, with the place of the value that is wrong. */
export interface ArgumentProblem extends InputProblem {
  readonly location?: Location
}

/** Finds out whether the arguments of directives fit their types, with the values that variables have in this request. */
export type Check = Effect.Effect<void, { readonly message: string; readonly location: Location }>

/** A selected property with a built-in scalar, or the name of the type, which has no key because it comes from no property. */
export type SelectedProperty = { readonly responseKey: string } & (LeafPlace & { readonly key: string } | { readonly key?: undefined })

/** What an object has whose selections only read its properties. */
export interface SelectedProperties {
  readonly fields: ReadonlyArray<SelectedProperty>
  /** The work of the fields of one object, without that of their values. */
  readonly work: number
}

export interface PropertyPlan extends SelectedProperties {
  /** How many selections of the document count as read for the next object, as `selections` counts them. */
  readonly unread: () => number
  /** Says that an object used them, so that they do not count again. */
  readonly use: () => void
}

/** One use of `@defer` in the plan of a request. */
export interface DeferUse {
  /** Another one for each use in a request. */
  readonly number: number
  readonly directive: DirectiveNode
  readonly label?: string
  /** How many fields are around the object that it is for. */
  readonly depth: number
  /** The use that has to arrive before this one is announced. */
  readonly around?: DeferUse
}

/** Fields of an object that come after the rest of it, and that the same uses of `@defer` select. */
export interface Part {
  readonly uses: ReadonlyArray<DeferUse>
}

/** An active `@stream` of a list field. */
export interface StreamUse {
  /** How many items come with the field. */
  readonly initialCount: number
  readonly label?: string
  /** Why its arguments cannot be used. That is the error of the field, when it has a list. Without a location it is at the field. */
  readonly problem?: { readonly message: string; readonly location?: Location }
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
  /**
   * What objects of a type have when reading their properties is all that they need, and nothing otherwise.
   * Absent when the plan is shared with values below other types, or may have to wait in `using`.
   */
  readonly properties?: (type: string) => PropertyPlan | undefined
  /** At most how many selections one object can have here. */
  readonly most?: () => number
  /** At most how many selections of the document `selections` still has to read for a type, or 0 when it has read them. Known before it reads them. */
  readonly unread?: (type: string) => number
  /** Runs the work for an object of a type. It waits when the unfinished objects at its depth use too many selections. */
  readonly using?: <A, E, R>(type: string, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly locations?: ReadonlyArray<Location>
  /** For the directives of this field. When it fails, that is the error of this field, and its resolver does not run. */
  readonly check?: Check
  /**
   * For the directives of the fragments and the operation around the fields of an object. When it fails, that is the
   * error of the object. Only the first selection of an object can have it, and it then selects nothing itself.
   */
  readonly guard?: Check
  /** The part that this field belongs to, when it comes later. Only a plan with parts has any. */
  readonly later?: Part
  /** Says that more items of the list come later. Only a plan with parts has any. */
  readonly stream?: StreamUse
}

/** An operation with its response keys merged, in the order in which they appear in the response. */
export interface Operation {
  readonly type: OperationType
  /** The event that a subscription runs for, which its root field resolves from. Other operations start without a value. */
  readonly event?: unknown
  readonly selections: ReadonlyArray<Selection>
}
