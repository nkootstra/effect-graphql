/**
 * Measures the library and compares the result with `budgets.json`:
 *
 *     pnpm run measure
 *
 * The times say something about this machine only, so their budgets are wide, and hold for
 * the fastest run, which other programs disturb least. What a machine does not change is
 * exact: reads of the backend, where fewer are wrong too, and fibers that are left.
 */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import { Cache, Context, Deferred, Effect, Exit, Fiber, Latch, Layer, Metric, Record, Request, RequestResolver, Result, Schema, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/http"
import { readFileSync } from "node:fs"
import { connect } from "node:net"
import { cpus, totalmem } from "node:os"
import * as Gql from "../../src/index.ts"
import * as GqlHttp from "../../src/http.ts"

class GetAuthor extends Request.TaggedClass("GetAuthor")<{ readonly id: string }, { readonly id: string }> {}
class Authors extends Context.Service<Authors, Cache.Cache<GetAuthor, { readonly id: string }>>()("measure/Authors") {}

const Author = Gql.object("Author", Schema.Struct({ id: Schema.String }), { id: Gql.property("id", Gql.nonNull(Gql.ID)) })
const Post = Gql.object("Post", Schema.Struct({ id: Schema.String, title: Schema.String, authorId: Schema.String }), {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  title: Gql.property("title", Gql.nonNull(Gql.String)),
  author: Gql.field({ output: Author, resolve: ({ authorId }) => Authors.use((authors) => Cache.get(authors, new GetAuthor({ id: authorId }))) })
})
const posts = Array.from({ length: 40_000 }, (_, index) => ({ id: `${index}`, title: `Post ${index}`, authorId: `${index % 50}` }))

/** What a run counts besides its time. */
const reads = { batches: 0, keys: 0 }
const findAuthors = RequestResolver.make<GetAuthor>((entries) =>
  Effect.sync(() => {
    reads.batches++
    reads.keys += entries.length
    for (const entry of entries) entry.completeUnsafe(Exit.succeed({ id: entry.request.id }))
  }))
const authors = Effect.provideServiceEffect(Authors, Gql.loader(findAuthors))
/** A backend that never answers. Its batch starts, and is interrupted. */
const batch = { started: Latch.makeUnsafe(false), released: 0 }
const silent = Effect.provideServiceEffect(
  Authors,
  Gql.loader(RequestResolver.make<GetAuthor>(() =>
    Effect.andThen(batch.started.open, Effect.never).pipe(Effect.onInterrupt(() => Effect.sync(() => {
      batch.released++
    })))
  ))
)

/** An object type with 10 fields. */
const makeType = (index: number, next: () => Gql.ObjectType<object>) =>
  Gql.object(`Type${index}`, Schema.Struct({}), () => ({
    next: Gql.field({ output: next(), resolve: () => Effect.succeed({}) }),
    ...Object.fromEntries(Array.from({ length: 9 }, (_, field) => [
      `field${field}`,
      Gql.field({ args: { first: Gql.Int }, output: Gql.String, resolve: () => Effect.succeed("") })
    ]))
  }))
/** 100 object types. Each refers to the one before it, and the first to the last. */
const large = () => {
  const last: Gql.ObjectType<object> = Array.from({ length: 99 }).reduce<Gql.ObjectType<object>>(
    (before, _, index) => makeType(index + 1, () => before),
    makeType(0, () => last)
  )
  return Gql.schema({ query: { start: Gql.field({ output: last, resolve: () => Effect.succeed({}) }) } })
}

const waiting = Latch.makeUnsafe(false)
let hasStarted = Deferred.makeUnsafe<void>()
let started = 0
let released = 0
/** How many resolvers run at the same time. */
const waiters = 16

/** What the sources of all subscriptions did. */
const sources = { opened: 0, released: 0, pulled: 0 }
const eventText = "x".repeat(100_000)

const api = Gql.schema({
  directives: [Gql.defer, Gql.stream],
  subscription: {
    /** Has as many events as a client takes. */
    ticks: Gql.subscription({
      output: Gql.nonNull(Post),
      subscribe: () =>
        Effect.as(
          Effect.acquireRelease(Effect.sync(() => sources.opened++), () => Effect.sync(() => sources.released++)),
          Stream.map(Stream.rechunk(Stream.range(0, Number.MAX_SAFE_INTEGER), 1), (index) => {
            sources.pulled++
            return posts[index % posts.length] as typeof posts[number]
          })
        ),
      resolve: Effect.succeed
    }),
    quiet: Gql.subscription({ output: Gql.Int, subscribe: () => Effect.succeed(Stream.never), resolve: () => Effect.succeed(1) }),
    large: Gql.subscription({
      output: Gql.String,
      subscribe: () => Effect.succeed(Stream.map(Stream.rechunk(Stream.range(0, Number.MAX_SAFE_INTEGER), 1), () => sources.pulled++)),
      resolve: (index) => Effect.succeed(`${index}${eventText}`)
    })
  },
  query: {
    posts: Gql.field({ args: { first: Gql.nonNull(Gql.Int) }, output: Gql.nonNull(Gql.list(Gql.nonNull(Post))), resolve: (_, { first }) => Effect.succeed(posts.slice(0, first)) }),
    broken: Gql.field({ output: Gql.Int, resolve: () => Effect.fail("broken"), errors: () => ({ message: "Broken" }) }),
    fast: Gql.field({ args: { id: Gql.ID }, output: Gql.Int, resolve: () => Effect.succeed(1) }),
    slow: Gql.field({ args: { id: Gql.ID }, output: Gql.Int, resolve: () => Effect.as(Effect.sleep("20 millis"), 1) }),
    wait: Gql.field({
      args: { id: Gql.ID },
      output: Gql.Int,
      resolve: () =>
        Effect.suspend(() => {
          if (++started === waiters) Deferred.doneUnsafe(hasStarted, Effect.void)
          return Effect.as(waiting.await, 1)
        }).pipe(Effect.onInterrupt(() => Effect.sync(() => {
          released++
        })))
    })
  }
})
const repeated = (field: string, length: number) => `{ ${Array.from({ length }, (_, index) => `f${index}: ${field}(id: "${index}")`).join(" ")} }`
const page = "query Page($first: Int!) { posts(first: $first) { id title } }"
const pageWithAuthors = "query Page($first: Int!) { posts(first: $first) { id title author { id } } }"
/** One part for each object. */
const pageWithDefer = "query Page($first: Int!) { posts(first: $first) { id ... @defer { title author { id } } } }"
const pageWithStream = "query Page($first: Int!) { posts(first: $first) @stream(initialCount: 10) { id title } }"
/** What a client sends that also takes a response in parts. */
const acceptsParts = "multipart/mixed;incrementalSpec=v0.2,application/graphql-response+json,application/json;q=0.9"
/** Three fields for each part, and four in the fragment. */
const documentOf = (parts: number) => `{ ${Array.from({ length: parts }, (_, index) => `p${index}: posts(first: ${index}) { ...Card author { id } }`).join(" ")} } fragment Card on Post { id title author { id } }`

const expect = (holds: boolean, what: string) => holds ? Effect.void : Effect.die(new Error(what))
const succeeds = (result: Gql.ExecutionResult) => expect(result.errors === undefined && result.data != null, JSON.stringify(result.errors))

const round = (value: number) => Number(value.toPrecision(3))

/** Runs an effect many times, one after the other. The first run is cold and is shown apart. */
const measure = Effect.fnUntraced(function*<E, R>(runs: number, effect: Effect.Effect<unknown, E, R>) {
  reads.batches = 0
  reads.keys = 0
  const times: Array<number> = []
  for (let run = 0; run <= runs; run++) {
    const start = performance.now()
    yield* effect
    times.push(performance.now() - start)
  }
  const [first = 0, ...others] = times
  const sorted = others.toSorted((a, b) => a - b)
  const at = (part: number) => round(sorted[Math.floor(sorted.length * part)] ?? 0)
  return { runs, first: round(first), fastest: round(sorted[0] ?? 0), p50: at(0.5), p95: at(0.95), batches: reads.batches / (runs + 1), keys: reads.keys / (runs + 1) }
}, Effect.orDie)

/** Ends the process when a scenario hangs, for example because it cannot be interrupted. An Effect timeout would wait for it. */
const within = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      setTimeout(() => {
        console.error(`${name}: did not end within two minutes`)
        process.exit(1)
      }, 120_000)
    ),
    () => effect,
    (timer) => Effect.sync(() => clearTimeout(timer))
  )
/** Runs scenarios one after the other, so they do not slow each other down. */
const inOrder = <A, E, R>(scenarios: Readonly<Record<string, Effect.Effect<A, E, R>>>) => Effect.all(Record.map(scenarios, (scenario, name) => within(name, scenario)))

const megabyte = 1024 * 1024
/** What stays in the heap. Objects with a finalizer, such as responses of the client, only go in the second collection. */
const heapUsed = Effect.gen(function*() {
  if (global.gc === undefined) return yield* Effect.die(new Error("Run this with --expose-gc"))
  global.gc()
  yield* Effect.sleep("100 millis")
  global.gc()
  return process.memoryUsage().heapUsed / megabyte
})

/**
 * Repeats requests, and says what they leave behind. The first requests fill caches of the runtime, so these are not counted.
 * Few of them show what grows with the requests between two garbage collections and then stays.
 */
const leftBy = Effect.fnUntraced(function*<E, R>(requests: number, concurrency: number, effect: Effect.Effect<unknown, E, R>, warmup = requests) {
  // Found by its name in all metrics, because a metric with another description or other attributes would be another one.
  const activeFibers = Effect.map(Metric.snapshot, (metrics) => {
    const found = metrics.filter((metric) => metric.type === "Gauge" && metric.id === "child_fibers_active")
    if (found.length === 0) throw new Error("Effect does not count its fibers")
    return found.reduce((sum, metric) => sum + (metric.type === "Gauge" ? Number(metric.state.value) : 0), 0)
  })
  // A client has its response a moment before the fiber of the server ends. A fiber that is still there after five seconds is left.
  const settled = (goal: number) =>
    Effect.andThen(Effect.sleep("100 millis"), activeFibers).pipe(Effect.repeat({ until: (fibers) => fibers <= goal, times: 50 }))
  const repeat = (times: number) => Effect.forEach(Array.from({ length: times }), () => effect, { concurrency, discard: true })
  const work = repeat(requests)
  const fibersBefore = yield* activeFibers
  yield* repeat(warmup)
  yield* settled(fibersBefore)
  const heapBefore = yield* heapUsed
  let peak = 0
  yield* Effect.forEach(Array.from({ length: 5 }), () =>
    Effect.andThen(work, Effect.sync(() => {
      peak = Math.max(peak, process.memoryUsage().heapUsed / megabyte)
    })))
  const fibersAfter = yield* settled(fibersBefore)
  const heapAfter = yield* heapUsed
  return { requests: requests * 5, heapGrowth: round(Math.max(0, heapAfter - heapBefore)), heapAfterRound: round(peak), fibersLeft: fibersAfter - fibersBefore }
}, Effect.orDie)

const program = Effect.gen(function*() {
  const compiled = yield* Gql.compile(api, { concurrency: waiters })
  const small = yield* Gql.prepare(compiled, { document: page })
  const joined = yield* Gql.prepare(compiled, { document: pageWithAuthors })
  const slow = yield* Gql.prepare(compiled, { document: repeated("slow", 100) })
  const wait = yield* Gql.prepare(compiled, { document: repeated("wait", 1_000) })
  const fast = yield* Gql.prepare(compiled, { document: repeated("fast", 1_000) })
  const run = (operation: Gql.PreparedOperation, first = 0) => Effect.flatMap(Gql.execute(compiled, { operation, variables: { first } }), succeeds)
  const cancel = Effect.gen(function*() {
    hasStarted = Deferred.makeUnsafe()
    started = 0
    released = 0
    const fiber = yield* Effect.forkChild(Gql.execute(compiled, { operation: wait }))
    yield* Deferred.await(hasStarted)
    yield* Fiber.interrupt(fiber)
    yield* expect(released === waiters, `${released} of ${waiters} resolvers were interrupted`)
  }).pipe(authors)
  const cancelBatch = Effect.gen(function*() {
    batch.started.closeUnsafe()
    batch.released = 0
    const fiber = yield* Effect.forkChild(Gql.execute(compiled, { operation: joined, variables: { first: 20 } }))
    yield* batch.started.await
    yield* Fiber.interrupt(fiber)
    yield* expect(batch.released > 0, "the batch was not interrupted")
  }).pipe(silent)
  const fails = Effect.flatMap(Gql.execute(compiled, { document: "{ broken }" }), ({ errors }) => expect(errors?.length === 1, "the resolver did not fail")).pipe(authors)
  const request = HttpClientRequest.post("/graphql").pipe(HttpClientRequest.bodyJsonUnsafe({ query: pageWithAuthors, variables: { first: 10 } }))
  const overHttp = Effect.flatMap(HttpClient.execute(request), (response) => Effect.andThen(expect(response.status === 200, `status ${response.status}`), response.json))
  const withParts = HttpClientRequest.setHeader("accept", acceptsParts)
  const atOnce = Effect.flatMap(HttpClient.execute(withParts(request)), (response) =>
    Effect.andThen(expect(response.headers["content-type"]?.startsWith("application/graphql-response+json") === true, `a response as ${response.headers["content-type"]}`), response.json))
  const deferring = yield* Gql.prepare(compiled, { document: pageWithDefer })
  const streaming = yield* Gql.prepare(compiled, { document: pageWithStream })
  /** Takes all parts of a response, and checks how many there are, and how many items of a list they bring. */
  const inParts = (operation: Gql.PreparedOperation, first: number, parts: number, late = 0) => Effect.gen(function*() {
    let completed = 0
    let items = 0
    yield* Stream.runForEach(Gql.executeIncrementally(compiled, { operation, variables: { first } }), (result) => {
      const ended = "completed" in result ? result.completed ?? [] : []
      completed += ended.length
      for (const brought of "incremental" in result ? result.incremental ?? [] : []) if ("items" in brought) items += brought.items.length
      return expect(!("errors" in result) && ended.every(({ errors }) => errors === undefined), JSON.stringify(result))
    })
    yield* expect(completed === parts && items === late, `${completed} of ${parts} parts are complete, with ${items} of ${late} items`)
  })
  /** Takes the first part of a response and leaves. The other part never comes. */
  const leavesEarly = Effect.scoped(Effect.gen(function*() {
    const response = yield* HttpClient.execute(withParts(HttpClientRequest.post("/graphql").pipe(HttpClientRequest.bodyJsonUnsafe({ query: "{ fast ... @defer { wait } }" }))))
    yield* expect(response.headers["content-type"]?.startsWith("multipart/mixed") === true, `a response as ${response.headers["content-type"]}`)
    yield* Stream.runDrain(Stream.take(Stream.filter(Stream.splitLines(Stream.decodeText(response.stream)), (line) => line.includes(`"hasNext":true`)), 1))
  }))

  const refused = Effect.flatMap(
    HttpClient.execute(HttpClientRequest.post("/graphql").pipe(HttpClientRequest.bodyJsonUnsafe({ query: "{ missing }" }))),
    (response) => Effect.andThen(expect(response.status === 422, `status ${response.status}`), response.json)
  )
  /** Subscribes, takes some events and leaves. */
  const subscribing = yield* Gql.prepare(compiled, { document: "subscription { ticks { id author { id } } }" })
  const subscribe = (operation: Gql.PreparedOperation) => Effect.flatMap(
    Gql.subscribe(compiled, { operation }, { services: Layer.effect(Authors, Gql.loader(findAuthors)) }),
    (result) => Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.die(new Error(JSON.stringify(result.failure)))
  )
  const takeThree = Effect.scoped(Effect.flatMap(subscribe(subscribing), (stream) => Stream.runForEach(Stream.take(stream, 3), succeeds)))
  const overEvents = Effect.scoped(Effect.gen(function*() {
    const response = yield* HttpClient.execute(HttpClientRequest.post("/graphql", { headers: { accept: "text/event-stream" } }).pipe(
      HttpClientRequest.bodyJsonUnsafe({ query: "subscription { ticks { id author { id } } }" })
    ))
    yield* expect(response.status === 200, `status ${response.status}`)
    yield* Stream.runDrain(Stream.take(Stream.filter(Stream.splitLines(Stream.decodeText(response.stream)), (line) => line === "event: next"), 3))
  }))
  const unlimited = yield* Gql.compile(api, { limits: { bytes: 10_000_000, tokens: 1_000_000, selections: 1_000_000, work: 1_000_000 } })
  const long = yield* Gql.prepare(unlimited, { document: page })

  const times = yield* inOrder({
    "compile 100 types with 1,000 fields": measure(30, Effect.suspend(() => Gql.compile(large()))),
    "parse and check a document with 1,000 fields": measure(100, Gql.prepare(compiled, { document: documentOf(332) })),
    "parse and check a document with 8,000 fields": measure(30, Gql.prepare(unlimited, { document: documentOf(2_666) })),
    "run a prepared operation, 100 objects": measure(500, authors(run(small, 100))),
    "run a prepared operation, 1,000 objects": measure(100, authors(run(small, 1_000))),
    "run a prepared operation, 40,000 objects": measure(10, authors(Effect.flatMap(Gql.execute(unlimited, { operation: long, variables: { first: 40_000 } }), succeeds))),
    "1,000 objects that need 50 keys": measure(100, authors(run(joined, 1_000))),
    "100 objects with a @defer each": measure(100, authors(inParts(deferring, 100, 100))),
    "1,000 objects with @stream": measure(100, authors(inParts(streaming, 1_000, 1, 990))),
    "100 fields that wait 20 ms": measure(20, authors(run(slow))),
    "interrupt an operation of 1,000 fields, 16 of them running": measure(100, cancel),
    "a request over HTTP, 10 objects": measure(1_000, overHttp),
    "the same request from a client that accepts parts": measure(1_000, atOnce)
  })
  const left = yield* inOrder({
    "without HTTP": leftBy(2_000, 10, authors(run(joined, 20))),
    "an operation of 1,000 fields that was prepared once": leftBy(200, 1, authors(run(fast)), 1),
    "interrupted": leftBy(200, 1, cancel),
    "interrupted in a batch": leftBy(1_000, 1, cancelBatch),
    "a resolver that fails": leftBy(2_000, 10, fails),
    "refused over HTTP": leftBy(2_000, 10, refused),
    "over HTTP": leftBy(2_000, 10, overHttp),
    "a response in parts": leftBy(2_000, 10, authors(inParts(deferring, 20, 20))),
    "a response in parts over HTTP, whose client leaves after the first": leftBy(400, 10, leavesEarly),
    // The first round and the five that count are more than 10,000 subscriptions.
    "a subscription that ends after three events": leftBy(2_000, 10, takeThree),
    "a subscription over HTTP, whose client leaves after three events": leftBy(400, 10, overEvents)
  })
  // `cancel` starts again at zero, so these are of the last one and of the clients that leave after the first part.
  yield* expect(started === waiters + 2_400 && started === released, `${started} resolvers waited, and ${released} were interrupted`)
  yield* expect(sources.opened > 14_000 && sources.opened === sources.released, `${sources.opened} sources were opened, and ${sources.released} released`)

  const quiet = yield* Gql.prepare(compiled, { document: "subscription { quiet }" })
  const waitingFor = yield* Gql.prepare(compiled, { document: "subscription { large }" })
  const subscriptions = {
    "KB for each of 2,000 that are open": yield* Effect.scoped(Effect.gen(function*() {
      const before = yield* heapUsed
      yield* Effect.forEach(Array.from({ length: 2_000 }), () => Effect.flatMap(subscribe(quiet), (stream) => Effect.forkScoped(Stream.runDrain(stream))), { discard: true })
      return round((yield* heapUsed) - before) * 1024 / 2_000
    })),
    "events taken early for a slow consumer": yield* Effect.scoped(Effect.gen(function*() {
      sources.pulled = 0
      let taken = 0
      let early = 0
      yield* Stream.runForEach(Stream.take(yield* subscribe(waitingFor), 20), () => Effect.andThen(Effect.sleep("5 millis"), Effect.sync(() => {
        early = Math.max(early, sources.pulled - ++taken)
      })))
      return early
    })),
    "MB of events taken for a client that does not read": yield* Effect.scoped(Effect.gen(function*() {
      const { address } = yield* HttpServer.HttpServer
      const { hostname, port } = new URL(HttpServer.formatAddress(address))
      sources.pulled = 0
      const body = JSON.stringify({ query: "subscription { large }" })
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const socket = connect(Number(port), hostname)
          socket.pause()
          socket.write(`POST /graphql HTTP/1.1\r\nHost: x\r\nAccept: text/event-stream\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
          return socket
        }),
        (socket) => Effect.sync(() => socket.destroy())
      )
      // The buffers of the connection fill up in a moment. A source that does not wait goes on for all of this time.
      yield* Effect.sleep("2 seconds")
      return round(sources.pulled * eventText.length / megabyte)
    }))
  }
  return { times, left, subscriptions }
})

const { left, subscriptions, times } = await program.pipe(
  Effect.provide(
    HttpRouter.serve(GqlHttp.route(api, { path: "/graphql", services: Layer.effect(Authors, Gql.loader(findAuthors)) }), { disableLogger: true, disableListenLog: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest)
    )
  ),
  Metric.enableRuntimeMetrics,
  Effect.runPromise
)

interface Budgets {
  readonly times: Readonly<Record<string, { readonly fastest: number; readonly batches: number; readonly keys: number }>>
  readonly growth: Readonly<Record<string, { readonly from: string; readonly times: number }>>
  readonly subscriptions: Readonly<Record<string, number>>
  readonly left: { readonly heapGrowth: number; readonly fibersLeft: number }
}
const budgets: Budgets = JSON.parse(readFileSync(new URL("budgets.json", import.meta.url), "utf8"))

console.log(`Node ${process.version}, ${process.platform} ${process.arch}, ${cpus()[0]?.model}, ${cpus().length} cores, ${Math.round(totalmem() / 1024 / megabyte)} GB\n`)
console.table(times)
console.table(left)
console.table(subscriptions)

const growth = Object.entries(budgets.growth).map(([name, { from, times: budget }]) => ({ name, from, budget, ratio: round((times[name]?.fastest ?? Infinity) / (times[from]?.fastest ?? 0)) }))
console.table(growth)

const problems: Array<string> = []
const atMost = (what: string, value: number, budget: number | undefined) => {
  if (budget === undefined || !(value <= budget)) problems.push(`${what}: ${value} is more than ${budget ?? "a budget that is missing"}`)
}
const exactly = (what: string, value: number, wanted: number | undefined) => {
  if (value !== wanted) problems.push(`${what}: ${value} is not ${wanted ?? "in the budgets"}`)
}
for (const [name, { batches, fastest, keys }] of Object.entries(times)) {
  const budget = budgets.times[name]
  atMost(`${name}, fastest in ms`, fastest, budget?.fastest)
  exactly(`${name}, batches`, batches, budget?.batches)
  exactly(`${name}, keys`, keys, budget?.keys)
}
for (const { budget, from, name, ratio } of growth) atMost(`${name}, how many times as long as "${from}"`, ratio, budget)
for (const [name, { fibersLeft, heapGrowth }] of Object.entries(left)) {
  atMost(`${name}, growth of the heap in MB`, heapGrowth, budgets.left.heapGrowth)
  exactly(`${name}, fibers left`, fibersLeft, budgets.left.fibersLeft)
}
for (const [name, value] of Object.entries(subscriptions)) atMost(name, value, budgets.subscriptions[name])
for (const problem of problems) console.error(problem)
process.exit(problems.length === 0 ? 0 : 1)
