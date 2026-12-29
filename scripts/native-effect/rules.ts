/**
 * What library code may not do with Effect or with host globals. Each Effect
 * rule names a module and a pattern over its exports. Functions that accept or
 * return a Promise need no rule, because the check finds them by their type.
 * The tooling tests assert that every rule still matches an export of the
 * installed version.
 */
export interface EffectRule {
  readonly module: string
  readonly exportName: RegExp
  readonly reason: string
}

const startsRuntime = "starts a runtime; only a host entry point may do that"
const ranApart = "runs an Effect apart from its caller; use the variant that returns an Effect"

export const effectRules: ReadonlyArray<EffectRule> = [
  { module: "Effect", exportName: /^run[A-Z]/, reason: startsRuntime },
  { module: "Runtime", exportName: /^makeRunMain$/, reason: startsRuntime },
  { module: "ManagedRuntime", exportName: /^/, reason: startsRuntime },
  { module: "reactivity/AtomRegistry", exportName: /^/, reason: startsRuntime },
  { module: "FiberHandle", exportName: /^(makeRuntime|runtime)/, reason: startsRuntime },
  { module: "FiberMap", exportName: /^(makeRuntime|runtime)/, reason: startsRuntime },
  { module: "FiberSet", exportName: /^(makeRuntime|runtime)/, reason: startsRuntime },
  { module: "Effect", exportName: /^forkDetach$/, reason: "detaches a fiber from the request that owns it" },
  { module: "Fiber", exportName: /^getCurrent$/, reason: "reads the running fiber from a global" },
  { module: "Scope", exportName: /^make(Unsafe)?$/, reason: "creates a scope that nothing has to close; use Effect.scoped" },
  { module: "Context", exportName: /Unsafe$/, reason: "hides a missing service from the type" },
  { module: "Context", exportName: /^empty$/, reason: "drops the services of the application, so defaults replace them" },
  { module: "Schema", exportName: /^(de|en)code\w*(Sync|Exit|Option|Result)$/, reason: ranApart },
  { module: "SchemaParser", exportName: /^(de|en)code\w*(Sync|Exit|Option|Result)$/, reason: ranApart },
  { module: "ConfigProvider", exportName: /^fromEnv$/, reason: "reads the host environment instead of the provided configuration" },
  { module: "DateTime", exportName: /^(now|isPast|isFuture)Unsafe$/, reason: "bypasses the Clock service" },
  { module: "Scheduler", exportName: /^/, reason: "replaces the scheduler of the calling fiber" }
]

export const findEffectRule = (module: string, exportName: string): EffectRule | undefined =>
  effectRules.find((rule) => rule.module === module && rule.exportName.test(exportName))

export const forbiddenGlobals: ReadonlyMap<string, string> = new Map([
  ["Promise", "library code composes Effects, not Promises"],
  ["PromiseLike", "library code composes Effects, not Promises"],
  ["setTimeout", "use Effect.sleep, Effect.timeout or Schedule"],
  ["setInterval", "use Effect.repeat with a Schedule"],
  ["setImmediate", "use Effect.yieldNow"],
  ["queueMicrotask", "use Effect.yieldNow"],
  ["requestAnimationFrame", "host scheduling belongs to the application"],
  ["globalThis", "hides which global is used"],
  ["process", "the portable core cannot depend on Node"],
  ["Buffer", "the portable core cannot depend on Node"],
  ["require", "the package is ESM only"],
  ["Function", "a function built from text hides what it does from this check"],
  ["eval", "hides what the code does from this check"]
])

/** Members, by type and name, with a replacement in Effect that keeps services or types intact. */
export const replacedMembers: ReadonlyMap<string, string> = new Map([
  ["DateConstructor.now", "`Date.now` bypasses the Clock service"],
  ["Math.random", "`Math.random` bypasses the Random service"],
  ["ArrayConstructor.isArray", "`Array.isArray` narrows to `any[]`; use `isArray` from `effect/Array`"],
  ["Reference.defaultValue", "`defaultValue` ignores the service that the application provides"]
])
