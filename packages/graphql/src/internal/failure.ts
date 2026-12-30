import { Cause, Effect } from "effect"
import type { PublicError } from "./definition.ts"

/** Turns a declared error into what a client may see, or into nothing that a client may see. */
export type Expose<E> = ((error: E) => PublicError) | undefined

const internalError: PublicError = { message: "Internal error" }

/** Takes the error into the response. It runs in one step with the policy, so no interruption can come between them. */
export type Report = (error: PublicError) => void

/** The application sees the cause in its log, and the client does not see it at all. */
const mask = (cause: Cause.Cause<unknown>, report: Report): Effect.Effect<never, PublicError> => {
  report(internalError)
  return Effect.andThen(Effect.logError("A GraphQL field failed", cause), Effect.fail(internalError))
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
    // Only the message, because a policy may return an object that has more, such as the error itself.
    const { message } = expose(failure.error)
    report({ message })
    return Effect.fail({ message })
  } catch (defect) {
    return mask(Cause.combine(cause, Cause.die(defect)), report)
  }
}
