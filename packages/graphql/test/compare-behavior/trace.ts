/**
 * Runs the cases with one build, and prints what each does as a line of JSON:
 *
 *     node trace.ts <directory with index.js> <seed> <number of random cases> [start of the names]
 *
 * It takes the copy of Effect that the build itself uses, and starts in a process
 * of its own, so that two builds share nothing.
 */
import type * as EffectModule from "effect"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type * as Library from "../../src/index.ts"
import { type Case, type Fields, makeCases } from "./cases.ts"

const [, , directory = "", seed = "1", count = "0", only = ""] = process.argv
const entry = join(resolve(directory), "index.js")
const load = (path: string): Promise<unknown> => import(pathToFileURL(path).href)
const Gql = await load(entry) as typeof Library
const { Cause, Effect, Exit, Logger, References, Result, Schema, SchemaGetter, Stream, Tracer } = await load(createRequire(entry).resolve("effect")) as typeof EffectModule

type Output = Library.OutputType<unknown, never>
type Run = Omit<Case, "interruptAt"> & { readonly interruptAt?: number | undefined; readonly blocks: boolean }

/** JSON hides these, and a caller of `execute` can see them. */
const show = (value: unknown): string => JSON.stringify(value, (_, part: unknown) => {
  if (Object.is(part, -0)) return "-0"
  if (part === undefined) return "undefined"
  if (typeof part === "number" && !Number.isFinite(part)) return `${part}`
  if (typeof part !== "object" || part === null || Array.isArray(part)) return part
  return Object.getPrototypeOf(part) === null ? { "(no prototype)": Object.entries(part) } : Object.entries(part)
})

/** What a run did, besides its result. */
const makeRecord = () => ({ events: [] as Array<string>, logs: [] as Array<string>, spans: [] as Array<string>, reads: 0, afterInterruption: 0, running: 0, mostRunning: 0, entered: 0, left: 0, rows: [] as Array<unknown>, changed: false, changedParts: new Map<string, unknown>() })
type Recorded = ReturnType<typeof makeRecord>

const Loud = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.decode({
  decode: SchemaGetter.transform((text: string) => text.toLowerCase()),
  encode: SchemaGetter.transform((text: string) => text.toUpperCase())
}))

interface Current {
  record: Recorded
  run: Run
  interrupt: () => void
  blocked: () => void
}

/** The schema of a case. What it does is in `current`, so that one compiled schema can run more than once. */
const declare = (input: Case, current: Current) => {
  const places = new WeakMap<object, string>()
  const types = new Map<string, Library.ObjectType<object, never>>()
  const scalars = { Int: Gql.Int, Float: Gql.Float, Boolean: Gql.Boolean, String: Gql.String, ID: Gql.ID, Loud: Gql.scalar("Loud", { codec: Loud }), Role: Gql.enum("Role", { ADMIN: "admin", GUEST: "guest" }) }
  const unions = new Map(Object.entries(input.unions ?? {}).map(([name, members]) =>
    [name, Gql.union(name, () => members.flatMap((member) => types.get(member) ?? []) as unknown as readonly [Library.ObjectType<object, never>])] as const))
  const outputOf = (type: string): Output => {
    if (type.endsWith("!")) return Gql.nonNull(outputOf(type.slice(0, -1)) as Library.NullableType<unknown, never>) as Output
    if (type.startsWith("[")) return Gql.list(outputOf(type.slice(1, -1))) as Output
    return (scalars[type as keyof typeof scalars] ?? types.get(type) ?? unions.get(type)) as Output
  }

  const read = (place: string) => {
    const { record, run } = current
    record.events.push(`read ${place}`)
    record.reads++
    if (run.interruptAt !== undefined && record.reads > run.interruptAt) record.afterInterruption++
    if (record.reads === run.interruptAt) current.interrupt()
  }
  const defineItem = (list: Array<unknown>, index: number, place: string, type: string) => Object.defineProperty(list, index, { configurable: true, enumerable: true, get: () => {
    read(place)
    return valueAt(place, type)
  } })
  const change = (list: Array<unknown>, how: NonNullable<NonNullable<Fields[string]["resolver"]>["changes"]>) => {
    if (how === "empty") list.length = 0
    else if (how === "add") defineItem(list, list.length, `added[${list.length}]`, "Row")
    // The first and the last one are in two groups when there is more than one.
    else for (const index of new Set([0, list.length - 1])) {
      if (how === "null") Object.defineProperty(list, index, { configurable: true, enumerable: true, value: null })
      else defineItem(list, index, `replaced[${index + 1}]`, "Row")
    }
  }
  /** What the application has at a place. Reading a part of it leaves a trace. */
  const valueAt = (place: string, declared: string): unknown => {
    const type = declared.replace(/!$/, "")
    const { changedParts, reads } = current.record
    const given = changedParts.has(place) ? { value: changedParts.get(place) } : input.give(place, type, reads)
    if ("throws" in given) throw new Error(given.throws)
    if ("value" in given) return given.value
    if ("length" in given) {
      const list: Array<unknown> = Array.from({ length: given.length })
      for (let index = 0; index < given.length; index++) defineItem(list, index, `${place}[${index}]`, type.slice(1, -1))
      if (place === "rows") current.record.rows = list
      return list
    }
    const object = {}
    places.set(object, place)
    for (const [name, { resolver, type: below }] of Object.entries(input.types[given.object] ?? {})) {
      if (resolver !== undefined) continue
      Object.defineProperty(object, name, { enumerable: true, get: () => {
        read(`${place}.${name}`)
        return valueAt(`${place}.${name}`, below)
      } })
    }
    const objectType = types.get(given.object)
    return unions.has(type) && objectType !== undefined ? Gql.as(objectType, object) : object
  }

  const resolveAt = (place: string, { resolver, type }: Fields[string], args: unknown) => Effect.gen(function*() {
    const { record, run } = current
    record.events.push(`call ${place} ${show(args)}`)
    record.running++
    record.mostRunning = Math.max(record.mostRunning, record.running)
    if (resolver?.leaves === true) {
      yield* Effect.forkChild(Effect.onInterrupt(Effect.never, () => Effect.sync(() => {
        record.events.push(`ended ${place}`)
      })), { startImmediately: true })
    }
    if (resolver?.blocks === true && run.blocks) {
      record.entered++
      if (record.entered === run.interruptBlocked) current.blocked()
      yield* Effect.never
    }
    for (let turn = 0; turn < (resolver?.turns ?? 0); turn++) yield* Effect.yieldNow
    if (resolver?.changes !== undefined) {
      record.events.push(`change ${resolver.changes}`)
      change(record.rows, resolver.changes)
      record.changed = true
    }
    for (const [part, value] of Object.entries(resolver?.changesParts ?? {})) {
      record.events.push(`change ${part}`)
      record.changedParts.set(part, value)
    }
    if (resolver?.waitsForChange === true) yield* Effect.repeat(Effect.yieldNow, { until: () => record.changed, times: 1_000 })
    return valueAt(place, type)
  }).pipe(Effect.ensuring(Effect.sync(() => {
    const { record } = current
    record.running--
    if (resolver?.blocks === true && record.entered > 0) record.left++
  })))
  const args = (names: Readonly<Record<string, string>> = {}) =>
    Object.fromEntries(Object.entries(names).map(([name, type]) => [name, outputOf(type) as unknown as Library.InputType<unknown>]))

  for (const [name, fields] of Object.entries(input.types)) {
    types.set(name, Gql.object(name, Schema.Struct({}), () => Object.fromEntries(Object.entries(fields).map(([key, spec]) => [
      key,
      spec.resolver === undefined
        ? Gql.property(key as never, outputOf(spec.type)) as unknown as Library.Field<object, never>
        : Gql.field({ args: args(spec.resolver.args), output: outputOf(spec.type), resolve: (parent: object, given: unknown) => resolveAt(`${places.get(parent)}.${key}`, spec, given) })
    ]))) as Library.ObjectType<object, never>)
  }
  const root = Object.fromEntries(Object.entries(input.root).map(([name, spec]) =>
    [name, Gql.field({ args: args(spec.resolver?.args), output: outputOf(spec.type), resolve: (_, given) => resolveAt(name, spec, given) })]))
  const events = Object.fromEntries(Object.entries(input.root).map(([name, spec]) =>
    [name, Gql.subscription({ output: outputOf(spec.type), subscribe: () => Effect.succeed(Stream.make(1, 2)), resolve: () => resolveAt(name, spec, {}) })]))
  return Gql.schema({ query: root, mutation: root, ...(input.document.startsWith("subscription") ? { subscription: events } : {}) })
}

const turnsOfNode = async (turns: number) => {
  for (let turn = 0; turn < turns; turn++) await new Promise((resume) => {
    setImmediate(resume)
  })
}

const observing = <A, E>(effect: EffectModule.Effect.Effect<A, E>, record: Recorded): EffectModule.Effect.Effect<A, E> => {
  const logger = Logger.make<unknown, void>(({ cause, fiber, logLevel, message }) => {
    record.logs.push(show([logLevel, message, fiber.getRef(References.CurrentLogAnnotations), Cause.pretty(cause).split("\n")[0]]))
  })
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)
      record.spans.push(options.name)
      return span
    }
  })
  return effect.pipe(Effect.provideService(Tracer.Tracer, tracer), Effect.provide(Logger.layer([logger])))
}

const start = async (input: Case, limits: { readonly work?: number; readonly inputs?: number } = {}) => {
  const current: Current = { record: makeRecord(), run: { ...input, blocks: true }, interrupt: () => {}, blocked: () => {} }
  const compiled = await Effect.runPromise(Gql.compile(declare(input, current), { concurrency: input.concurrency, limits: { work: 10_000_000, listSize: 1, ...limits } }))
  const prepared = await Effect.runPromise(Effect.exit(Gql.prepare(compiled, { document: input.document })))
  if (Exit.isFailure(prepared)) return { refused: Cause.pretty(prepared.cause).split("\n    at ")[0] ?? "" }
  const operation = prepared.value
  const variables = input.variables ?? {}
  const program = input.document.startsWith("subscription")
    ? Effect.scoped(Effect.flatMap(Gql.subscribe(compiled, { operation, variables }), (started) => Result.isSuccess(started) ? Stream.runCollect(started.success) : Effect.succeed([started.failure])))
    : input.isDirect === true ? Effect.map(Gql.execute(compiled, { operation, variables }), (result) => [result])
    : Effect.forEach([variables, ...(input.together === undefined ? [] : [input.together])], (own) => Gql.execute(compiled, { operation, variables: own }), { concurrency: "unbounded" })
  const run = async (change: Partial<Run> = {}) => {
    const record = makeRecord()
    current.record = record
    current.run = { ...input, blocks: true, ...change }
    // The first turn lets the runtime know the fiber before anything can interrupt it.
    const fiber = Effect.runFork(Effect.andThen(Effect.yieldNow, observing(Effect.orDie(program), record)).pipe(
      // What a resolver left behind can end before this or after it.
      Effect.tap(() => Effect.sync(() => {
        record.events.push("returned")
      }))
    ))
    current.interrupt = () => fiber.interruptUnsafe()
    current.blocked = () => {
      setImmediate(() => fiber.interruptUnsafe())
    }
    const exit = await new Promise<EffectModule.Exit.Exit<ReadonlyArray<Library.ExecutionResult>>>((resume) => {
      fiber.addObserver(resume)
    })
    return { exit, record }
  }
  return { run }
}

const isStopped = ({ data, errors }: Library.ExecutionResult) => data == null && (errors?.some(({ message }) => /needs more work|can need more work|too many|limit/.test(message)) ?? false)

const partsOf = (exit: EffectModule.Exit.Exit<ReadonlyArray<Library.ExecutionResult>>, record: Recorded) => {
  const results = Exit.isSuccess(exit) ? exit.value : []
  return {
    data: Exit.isSuccess(exit) ? show(results.map(({ data }) => data)) : Cause.pretty(exit.cause).split("\n")[0] ?? "",
    errors: show(results.map(({ errors }) => errors)),
    paths: show(results.map(({ errors }) => errors?.map(({ message, path }) => show([path, message])).toSorted())),
    order: record.events.join("\n"),
    calls: record.events.filter((event) => event.startsWith("call")).toSorted().join("\n"),
    running: `${record.mostRunning}`,
    logs: record.logs.join("\n"),
    spans: record.spans.join("\n")
  }
}

/** The lowest limit with which this holds. It holds with `high`. */
const lowest = async (high: number, holds: (limit: number) => Promise<boolean>): Promise<number> => {
  let [low, enough] = [0, high]
  while (enough - low > 1) {
    const middle = Math.floor((low + enough) / 2)
    if (await holds(middle)) enough = middle
    else low = middle
  }
  return enough
}

const trace = async (input: Case): Promise<Readonly<Record<string, string>>> => {
  const started = await start(input)
  if (started.refused !== undefined) return { refused: started.refused }
  const { exit, record } = await started.run()
  if (input.interruptAt !== undefined || input.interruptBlocked !== undefined) {
    const reads = record.reads
    await turnsOfNode(3)
    // What comes before the interruption can be compared. How much comes after it is a number of its own.
    const again = await started.run({ interruptAt: undefined, blocks: false })
    return {
      interrupted: show({ interrupted: Exit.hasInterrupts(exit), readsAfterTheEnd: record.reads - reads, before: record.events.slice(0, input.interruptAt ?? 0), entered: record.entered, left: record.left }),
      after: partsOf(again.exit, again.record).data,
      readsAfterInterruption: `${record.afterInterruption}`
    }
  }
  const parts = partsOf(exit, record)
  if (input.findsLimits !== true) return parts
  const results = async (limits: { readonly work?: number; readonly inputs?: number }) => {
    const limited = await start(input, limits)
    if (limited.refused !== undefined) throw new Error(`${input.id}: ${limited.refused}`)
    const ran = await limited.run()
    return { ...partsOf(ran.exit, ran.record), stopped: Exit.isSuccess(ran.exit) && ran.exit.value.some(isStopped) }
  }
  const work = await lowest(100_000, async (limit) => !(await results({ work: limit })).stopped)
  const inputs = await lowest(100_000, async (limit) => {
    const { data, paths } = await results({ inputs: limit })
    return data === parts.data && paths === parts.paths
  })
  const below = [work - 1, Math.floor(work * 0.75), Math.floor(work / 2)].filter((limit) => limit > 0)
  const stopped = []
  for (const limit of below) stopped.push(await results({ work: limit }))
  const refusedInputs = inputs > 1 ? await results({ inputs: inputs - 1 }) : undefined
  return {
    ...parts, work: `${work}`, inputs: `${inputs}`,
    stoppedData: stopped.map(({ data }) => data).join("\n"), stoppedErrors: stopped.map(({ paths }) => paths).join("\n"),
    stoppedOrder: stopped.map(({ order }) => order).join("\n\n"), stoppedCalls: stopped.map(({ calls }) => calls).join("\n\n"),
    belowInputs: refusedInputs === undefined ? "" : `${refusedInputs.data}\n${refusedInputs.paths}`
  }
}

for (const input of makeCases(Number(seed), Number(count), only)) {
  const line = `${JSON.stringify([input.id, await trace(input)])}\n`
  if (!process.stdout.write(line)) await new Promise((resume) => {
    process.stdout.once("drain", resume)
  })
}
