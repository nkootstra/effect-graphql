import { Cache, Context, Effect, Fiber, type Request, RequestResolver } from "effect"

export interface LoaderOptions {
  /** How many results it keeps. It drops the oldest first. Without it, it keeps all of them until the operation ends. */
  readonly capacity?: number | undefined
}

/** A lookup that waits for a batch. */
interface Waiter {
  /** Tells the batch that nothing needs the result of this lookup any more. Does nothing before the batch runs. */
  leave: Effect.Effect<void>
}

/** The context of a request is all that reaches its batch, so the lookup is in there. */
const Waiter = Context.Reference<Waiter | undefined>("@nkootstra/effect-graphql/Waiter", { defaultValue: () => undefined })

/**
 * Makes a cache for one operation in front of a `RequestResolver`. Fields that
 * need the same request get one result, and requests that wait at the same time
 * go to the resolver together.
 *
 * Make it for each operation and never for the whole application, because it
 * answers from memory without asking who wants to know:
 *
 * ```ts
 * Gql.execute(compiled, request).pipe(Effect.provideServiceEffect(UserLoader, Gql.loader(findUsers)))
 * ```
 *
 * The result is a `Cache` of Effect, so `Cache.get`, `Cache.invalidate` and
 * `Cache.refresh` work with it. `RequestResolver.asCache` makes one too, but a
 * batch of that goes on after the operation is interrupted. This one interrupts
 * a batch as soon as nothing waits for it.
 */
export const loader = <A extends Request.Any>(
  resolver: RequestResolver.RequestResolver<A>,
  options: LoaderOptions = {}
): Effect.Effect<Cache.Cache<A, Request.Success<A>, Request.Error<A>, Request.Services<A>>> => {
  // Requests wait together when they have the same resolver, so each loader needs one of its own.
  const own = RequestResolver.makeWith<A>({
    ...resolver,
    runAll: (entries, key) => Effect.withFiber((batch) => {
      const waiting = new Set(entries)
      let hasLeft = false
      for (const entry of entries) {
        const complete = entry.completeUnsafe
        entry.completeUnsafe = (exit) => {
          complete(exit)
          waiting.delete(entry)
          if (hasLeft && waiting.size === 0) batch.interruptUnsafe()
        }
        const waiter = Context.get(entry.context, Waiter)
        if (waiter === undefined) continue
        waiter.leave = Effect.suspend(() => {
          hasLeft = true
          return waiting.delete(entry) && waiting.size === 0 ? Fiber.interrupt(batch) : Effect.void
        })
      }
      return resolver.runAll(entries, key)
    })
  })
  return Cache.make({
    capacity: options.capacity ?? Number.POSITIVE_INFINITY,
    lookup: (request: A) =>
      Effect.suspend(() => {
        const waiter: Waiter = { leave: Effect.void }
        return Effect.request(request, own).pipe(
          Effect.provideService(Waiter, waiter),
          Effect.onInterrupt(() => Effect.suspend(() => waiter.leave))
        )
      })
  })
}
