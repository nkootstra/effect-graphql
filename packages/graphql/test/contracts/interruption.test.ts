import { expect, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Ref } from "effect"

// Harness only: the library has no operation to interrupt yet. This pins the
// interruption semantics of the installed Effect version that the executor will
// rely on, and gives the preflight a real behavior test that can fail.
it.effect("harness only: interrupting blocked work releases its resource exactly once", () =>
  Effect.gen(function*() {
    const blocked = yield* Deferred.make<void>()
    const releases = yield* Ref.make(0)
    const operation = Effect.acquireRelease(
      Effect.void,
      () => Ref.update(releases, (count) => count + 1)
    ).pipe(
      Effect.andThen(Deferred.succeed(blocked, undefined)),
      Effect.andThen(Effect.never),
      Effect.scoped
    )

    const fiber = yield* Effect.forkChild(operation)
    yield* Deferred.await(blocked)
    expect(yield* Ref.get(releases)).toBe(0)

    yield* Fiber.interrupt(fiber)
    const exit = yield* Fiber.await(fiber)

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    expect(yield* Ref.get(releases)).toBe(1)
  }))
