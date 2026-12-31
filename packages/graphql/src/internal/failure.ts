import { Cause, Effect } from "effect"
import type { PublicError, Report } from "./definition.ts"

/** Turns a declared error into what a client may see, or into nothing that a client may see. */
export type Expose<E> = ((error: E) => PublicError) | undefined

const internalError: PublicError = { message: "Internal error" }

/** What a response has of the code of an error. */
export const extensionsOf = ({ code }: PublicError): { readonly extensions?: { readonly code: string } } => code === undefined ? {} : { extensions: { code } }

export const logField = (field: string, message: string, detail: unknown): Effect.Effect<void> =>
  Effect.annotateLogs(Effect.logError(message, detail), "graphql.field", field)

/** The application sees the cause in its log, and the client does not see it at all. */
const mask = (cause: Cause.Cause<unknown>, report: Report): Effect.Effect<never, PublicError> => {
  report.add(internalError)
  return Effect.andThen(logField(report.field(), "A GraphQL field failed", cause), Effect.fail(internalError))
}

/**
 * Judges the cause of a failed resolver. A policy only knows declared errors,
 * so a cause with anything else in it is masked as a whole.
 *
 * Interrupting the request does not get here, because Effect does not run
 * handlers of an interrupted fiber while it is interruptible. An interruption
 * in the cause therefore starts in the resolver: from itself, or from a fiber
 * that it waited for.
 */
export const toPublicError = <E>(expose: Expose<E>, report: Report) => (cause: Cause.Cause<E>): Effect.Effect<never, PublicError> => {
  const failure = cause.reasons.find(Cause.isFailReason)
  if (expose === undefined || failure === undefined || !cause.reasons.every(Cause.isFailReason)) return mask(cause, report)
  try {
    // Only these two, because a policy may return an object that has more, such as the error itself.
    const { code, message } = expose(failure.error)
    // A cast or `any` can hide that this is not a string, and the response may only have a string.
    if (typeof message !== "string") throw new TypeError("The errors policy of the field returned a message that is not a string")
    // The code of an error that a library made can be a number. It is left out, as everything else of that error is.
    const error: PublicError = typeof code === "string" ? { message, code } : { message }
    report.add(error)
    return Effect.fail(error)
  } catch (defect) {
    return mask(Cause.combine(cause, Cause.die(defect)), report)
  }
}
