import { describe, expect, it } from "@effect/vitest"
import { Cache, Context, Deferred, Effect, Exit, Fiber, Logger, Request, RequestResolver, Schema } from "effect"
import * as Gql from "../../src/index.ts"

class Unavailable extends Schema.TaggedError<Unavailable>()("Unavailable", { reason: Schema.String }) {}

const Author = Schema.Struct({ id: Schema.String, name: Schema.String })
type Author = typeof Author.Type

class GetAuthor extends Request.TaggedClass("GetAuthor")<{ readonly id: string }, Author | null, Unavailable> {}
class Authors extends Context.Service<Authors, Cache.Cache<GetAuthor, Author | null, Unavailable>>()("test/Authors") {}

const authorOf = (id: string) => Authors.use((authors) => Cache.get(authors, new GetAuthor({ id })))
const errors = ({ reason }: Unavailable) => ({ message: reason })

const AuthorType: Gql.ObjectType<Author, Authors> = Gql.object("Author", Author, () => ({
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  name: Gql.property("name", Gql.nonNull(Gql.String)),
  /** The author whose id has one more letter, so that each level needs other keys. */
  next: Gql.field({ output: AuthorType, resolve: ({ id }) => authorOf(`${id}x`), errors })
}))
const Post = Gql.object("Post", Schema.Struct({ authorId: Schema.String }), {
  author: Gql.field({ output: AuthorType, resolve: ({ authorId }) => authorOf(authorId), errors })
})

/** `posts` has one post for each of these authors. */
const makeApi = (authorIds: ReadonlyArray<string>) =>
  Gql.schema({
    query: {
      author: Gql.field({ args: { id: Gql.nonNull(Gql.ID) }, output: AuthorType, resolve: (_, { id }) => authorOf(id), errors }),
      posts: Gql.field({ output: Gql.list(Post), resolve: () => Effect.succeed(authorIds.map((authorId) => ({ authorId }))) })
    }
  })

const nameOf = (id: string): Author => ({ id, name: `Author ${id}` })

/** A backend that returns its rows in the reverse order, and records the keys of each read. */
const makeBackend = (find: (id: string) => Exit.Exit<Author | null, Unavailable> = (id) => Exit.succeed(nameOf(id))) => {
  const reads: Array<ReadonlyArray<string>> = []
  const resolver = RequestResolver.make<GetAuthor>((entries) =>
    Effect.gen(function*() {
      reads.push(entries.map(({ request }) => request.id))
      yield* Effect.yieldNow
      for (const entry of entries.toReversed()) entry.completeUnsafe(find(entry.request.id))
    }))
  return { reads, resolver }
}

/** Runs one operation with a loader of its own. */
const run = <R>(compiled: Gql.CompiledSchema<R>, resolver: RequestResolver.RequestResolver<GetAuthor>, document: string) =>
  Gql.execute(compiled, { document }).pipe(Effect.provideServiceEffect(Authors, Gql.loader(resolver)))

const names = (length: number) => Array.from({ length }, (_, index) => `${index}`)
const sizes = (reads: ReadonlyArray<ReadonlyArray<string>>) => reads.map(({ length }) => length)
const repeat = (length: number, size: number) => Array.from({ length }, () => size)

const authorError = (index: number, message: string) => ({ message, path: ["posts", index, "author"], locations: [{ line: 1, column: 11 }] })

describe("a batch", () => {
  it.effect("reads the keys A, B, A once, and gives each field its own result when the backend returns B, A", () =>
    Effect.gen(function*() {
      const { reads, resolver } = makeBackend()
      const compiled = yield* Gql.compile(makeApi(["A", "B", "A"]))
      const result = { data: { posts: [{ author: { name: "Author A" } }, { author: { name: "Author B" } }, { author: { name: "Author A" } }] } }

      expect(yield* run(compiled, resolver, "{ posts { author { name } } }")).toEqual(result)
      expect(reads).toEqual([["A", "B"]])
      // Another operation starts without the results of the first one.
      expect(yield* run(compiled, resolver, "{ posts { author { name } } }")).toEqual(result)
      expect(reads).toEqual([["A", "B"], ["A", "B"]])
    }))

  // A resolver keeps its permit while it waits, so with one key each no batch can have more keys than `concurrency`.
  it.effect.each<readonly [concurrency: number, posts: number, selection: string, expected: ReadonlyArray<number>]>([
    [1, 10, "author { name }", repeat(10, 1)],
    [1, 10, "author { next { name } }", repeat(20, 1)],
    [2, 10, "author { name }", repeat(5, 2)],
    [16, 10, "author { name }", [10]],
    [16, 50, "author { name }", [16, 16, 16, 2]],
    [16, 50, "author { next { name } }", [16, 16, 16, 16, 16, 16, 4]],
    [1_000_000, 50, "author { name }", [50]],
    [1_000_000, 50, "author { next { name } }", [50, 50]],
    // A large list starts in more than one turn.
    [1_000_000, 1_200, "author { name }", [500, 500, 200]]
  ])("has at most as many keys as resolvers may run at the same time, when each needs one: %i for %i posts with %s", ([concurrency, posts, selection, expected]) =>
    Effect.gen(function*() {
      const { reads, resolver } = makeBackend()
      const compiled = yield* Gql.compile(makeApi(names(posts)), { concurrency })
      const result = yield* run(compiled, resolver, `{ posts { ${selection} } }`)

      expect(result.errors).toBeUndefined()
      expect(sizes(reads)).toEqual(expected)
      expect(new Set(reads.flat()).size).toBe(reads.flat().length)
    }))

  it.effect("has 16 keys when nothing sets the concurrency", () =>
    Effect.gen(function*() {
      const { reads, resolver } = makeBackend()
      yield* run(yield* Gql.compile(makeApi(names(40))), resolver, "{ posts { author { name } } }")
      expect(sizes(reads)).toEqual([16, 16, 8])
    }))

  it.effect("reads a key once with one resolver at a time too", () =>
    Effect.gen(function*() {
      const { reads, resolver } = makeBackend()
      const result = yield* run(yield* Gql.compile(makeApi(["A", "B", "A"]), { concurrency: 1 }), resolver, "{ posts { author { name } } }")
      expect(result.data).toEqual({ posts: [{ author: { name: "Author A" } }, { author: { name: "Author B" } }, { author: { name: "Author A" } }] })
      expect(reads).toEqual([["A"], ["B"]])
    }))

  it.effect("has every key that one resolver asks for at the same time, also with one resolver at a time", () =>
    Effect.gen(function*() {
      const { reads, resolver } = makeBackend()
      const all = Gql.field({
        output: Gql.list(AuthorType),
        resolve: () => Effect.forEach(names(20), authorOf, { concurrency: "unbounded" }),
        errors
      })
      yield* run(yield* Gql.compile(Gql.schema({ query: { all } }), { concurrency: 1 }), resolver, "{ all { name } }")
      expect(sizes(reads)).toEqual([20])
    }))

  it.effect("fails only the keys without a result when the whole resolver fails", () =>
    Effect.gen(function*() {
      const resolver = RequestResolver.make<GetAuthor>(([first]) => {
        first.completeUnsafe(Exit.succeed(nameOf(first.request.id)))
        return Effect.fail(new Unavailable({ reason: "The backend is gone" }))
      })
      const result = yield* run(yield* Gql.compile(makeApi(["A", "B"])), resolver, "{ posts { author { name } } }")
      expect(result).toEqual({
        data: { posts: [{ author: { name: "Author A" } }, { author: null }] },
        errors: [authorError(1, "The backend is gone")]
      })
    }))

  it.effect("misses a field whose resolver does something else first", () =>
    Effect.gen(function*() {
      const { reads, resolver } = makeBackend()
      const late = Gql.field({ output: AuthorType, resolve: () => Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 3 }), authorOf("late")), errors })
      const soon = Gql.field({ output: AuthorType, resolve: () => authorOf("soon"), errors })
      yield* run(yield* Gql.compile(Gql.schema({ query: { late, soon } })), resolver, "{ late { name } soon { name } }")
      expect(reads).toEqual([["soon"], ["late"]])
    }))

  it.effect("completes a missing, a failed, a denied and a forgotten key without the others", () =>
    Effect.gen(function*() {
      const reads: Array<ReadonlyArray<string>> = []
      const resolver = RequestResolver.make<GetAuthor>((entries) =>
        Effect.sync(() => {
          reads.push(entries.map(({ request }) => request.id))
          for (const { completeUnsafe, request: { id } } of entries.toReversed()) {
            if (id === "missing") completeUnsafe(Exit.succeed(null))
            else if (id === "failed" || id === "denied") completeUnsafe(Exit.fail(new Unavailable({ reason: `It is ${id}` })))
            else if (id !== "forgotten") completeUnsafe(Exit.succeed(nameOf(id)))
          }
        }))
      const compiled = yield* Gql.compile(makeApi(["missing", "failed", "ok", "denied", "forgotten", "failed"]))
      const result = yield* run(compiled, resolver, "{ posts { author { name } } }").pipe(Effect.provide(Logger.layer([])))
      expect(reads).toEqual([["missing", "failed", "ok", "denied", "forgotten"]])
      expect(result.data).toEqual({
        posts: [{ author: null }, { author: null }, { author: { name: "Author ok" } }, { author: null }, { author: null }, { author: null }]
      })
      expect(result.errors).toHaveLength(4)
      expect(result.errors).toEqual(expect.arrayContaining([authorError(1, "It is failed"), authorError(3, "It is denied"), authorError(4, "Internal error"), authorError(5, "It is failed")]))
    }))

  it.effect("keeps the limits and the groups of its resolver", () =>
    Effect.gen(function*() {
      const { reads, resolver } = makeBackend()
      const compiled = yield* Gql.compile(makeApi(["a1", "b1", "a2", "b2", "a3"]))
      yield* run(compiled, RequestResolver.batchN(resolver, 2), "{ posts { author { name } } }")
      expect(reads.splice(0)).toEqual([["a1", "b1"], ["a2", "b2"], ["a3"]])

      const grouped = RequestResolver.makeGrouped<GetAuthor, string>({
        key: ({ request }) => request.id.slice(0, 1),
        resolver: (entries, key) => resolver.runAll(entries, key)
      })
      yield* run(compiled, grouped, "{ posts { author { name } } }")
      expect(reads).toEqual([["a1", "a2", "a3"], ["b1", "b2"]])
    }))
})

const denied = (message: string) => [{ message, path: ["secret"], locations: [{ line: 1, column: 26 }] }]

describe("operations at the same time", () => {
  class Tenant extends Context.Service<Tenant, { readonly name: string; readonly user: string }>()("test/Tenant") {}
  class GetNote extends Request.TaggedClass("GetNote")<{ readonly id: string }, string, Unavailable, Tenant> {}
  class Notes extends Context.Service<Notes, Cache.Cache<GetNote, string, Unavailable, Tenant>>()("test/Notes") {}

  /** One resolver for the whole process, as an application would have. Each read waits until `count` of them have started. */
  const makeNotes = (count: number) => {
    const reads: Array<ReadonlyArray<string>> = []
    const all = Deferred.makeUnsafe<void>()
    const resolver = RequestResolver.make<GetNote>((entries) =>
      Effect.gen(function*() {
        reads.push(entries.map(({ context, request }) => {
          const { name, user } = Context.get(context, Tenant)
          return `${name}/${user}/${request.id}`
        }))
        if (reads.length === count) yield* Deferred.succeed(all, undefined)
        yield* Deferred.await(all)
        for (const { completeUnsafe, context, request } of entries) {
          const { name, user } = Context.get(context, Tenant)
          completeUnsafe(request.id === "secret" && user !== "admin"
            ? Exit.fail(new Unavailable({ reason: `${user} of ${name} cannot read this` }))
            : Exit.succeed(`${request.id} of ${name} for ${user}`))
        }
      }))
    return { reads, resolver }
  }
  const api = Gql.schema({
    query: {
      note: Gql.field({ args: { id: Gql.nonNull(Gql.ID) }, output: Gql.String, resolve: (_, { id }) => Notes.use((notes) => Cache.get(notes, new GetNote({ id }))), errors })
    }
  })
  const document = `{ open: note(id: "open") secret: note(id: "secret") }`

  it.effect.each<readonly [string, (resolver: ReturnType<typeof makeNotes>["resolver"]) => () => ReturnType<typeof Gql.loader<GetNote>>]>([
    ["an effect of its own", (resolver) => () => Gql.loader(resolver)],
    ["one effect for all of them", (resolver) => {
      const shared = Gql.loader(resolver)
      return () => shared
    }]
  ])("share no batch, no result and no error, with loaders from %s: two tenants, and two users of one", ([, prepare]) =>
    Effect.gen(function*() {
      const compiled = yield* Gql.compile(api)
      const { reads, resolver } = makeNotes(3)
      const makeLoader = prepare(resolver)
      const as = (name: string, user: string) =>
        Gql.execute(compiled, { document }).pipe(Effect.provideServiceEffect(Notes, makeLoader()), Effect.provideService(Tenant, { name, user }))
      expect(yield* Effect.all([as("acme", "admin"), as("acme", "guest"), as("zeta", "guest")], { concurrency: "unbounded" })).toEqual([
        { data: { open: "open of acme for admin", secret: "secret of acme for admin" } },
        { errors: denied("guest of acme cannot read this"), data: { open: "open of acme for guest", secret: null } },
        { errors: denied("guest of zeta cannot read this"), data: { open: "open of zeta for guest", secret: null } }
      ])
      expect(reads).toEqual([
        ["acme/admin/open", "acme/admin/secret"], ["acme/guest/open", "acme/guest/secret"], ["zeta/guest/open", "zeta/guest/secret"]
      ])
    }))
})

/** `lost` is cancelled as soon as the batch runs, because the field next to it fails and cannot be null. */
const makeCancelling = (started: Deferred.Deferred<void>) => {
  const Pair = Gql.object("Pair", Schema.Struct({}), {
    lost: Gql.field({ args: { id: Gql.nonNull(Gql.ID) }, output: AuthorType, resolve: (_, { id }) => authorOf(id), errors }),
    fails: Gql.field({ output: Gql.nonNull(Gql.Int), resolve: () => Effect.andThen(Deferred.await(started), Effect.fail(new Unavailable({ reason: "No" }))), errors })
  })
  const answers = Gql.field({
    args: { id: Gql.nonNull(Gql.ID) },
    output: AuthorType,
    resolve: (_, { id }) => authorOf(id),
    errors
  })
  return Gql.schema({ query: { pair: Gql.field({ output: Pair, resolve: () => Effect.succeed({}) }), author: answers } })
}

describe("a batch that nothing waits for", () => {
  /** Reads that end only when the test says so, and that record how they ended. */
  const makeBlocked = Effect.gen(function*() {
    const events: Array<string> = []
    const started = yield* Deferred.make<void>()
    const answer = yield* Deferred.make<void>()
    const resolver = (name: string) => RequestResolver.make<GetAuthor>((entries) =>
      Effect.gen(function*() {
        events.push(`${name} starts ${entries.map(({ request }) => request.id).join()}`)
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(answer)
        for (const { completeUnsafe, request } of entries) if (request.id !== "never") completeUnsafe(Exit.succeed(nameOf(request.id)))
        if (entries.some(({ request }) => request.id === "never")) yield* Effect.never
      }).pipe(Effect.onExit((exit) => Effect.andThen(Exit.isSuccess(exit) ? Effect.void : Effect.yieldNow, Effect.sync(() => {
        events.push(`${name} ${Exit.isSuccess(exit) ? "ends" : "is interrupted"}`)
      })))))
    return { answer, events, resolver, started }
  })

  it.effect("is interrupted with its operation, which waits until it has cleaned up, and another operation goes on", () =>
    Effect.gen(function*() {
      const [one, two] = [yield* makeBlocked, yield* makeBlocked]
      const compiled = yield* Gql.compile(makeApi(["A", "B"]))
      const document = "{ posts { author { name } } }"
      const first = yield* Effect.forkChild(run(compiled, one.resolver("first"), document))
      const second = yield* Effect.forkChild(run(compiled, two.resolver("second"), document))
      yield* Effect.andThen(Deferred.await(one.started), Deferred.await(two.started))

      yield* Fiber.interrupt(first)
      expect(one.events).toEqual(["first starts A,B", "first is interrupted"])

      expect(two.events).toEqual(["second starts A,B"])
      yield* Deferred.succeed(two.answer, undefined)
      expect((yield* Fiber.join(second)).data).toEqual({ posts: [{ author: { name: "Author A" } }, { author: { name: "Author B" } }] })
      expect(two.events).toEqual(["second starts A,B", "second ends"])
    }))

  it.effect("goes on for another operation that waits for the same key, through a resolver that remembers results", () =>
    Effect.gen(function*() {
      const { answer, events, resolver, started } = yield* makeBlocked
      const compiled = yield* Gql.compile(makeApi(["A"]))
      const shared = yield* RequestResolver.withCache(resolver("batch"), { capacity: 10 })
      const first = yield* Effect.forkChild(run(compiled, shared, "{ posts { author { name } } }"))
      yield* Deferred.await(started)
      const second = yield* Effect.forkChild(run(compiled, shared, "{ posts { author { name } } }"))
      yield* Effect.repeat(Effect.yieldNow, { times: 10 })

      yield* Fiber.interrupt(first)
      yield* Deferred.succeed(answer, undefined)
      expect(yield* Fiber.join(second)).toEqual({ data: { posts: [{ author: { name: "Author A" } }] } })
      expect(events).toEqual(["batch starts A", "batch ends"])
    }))

  it.effect("does not fail an operation that asks a resolver that remembers results while the batch cleans up", () =>
    Effect.gen(function*() {
      const [started, cleaning, cleaned] = [yield* Deferred.make<void>(), yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      let reads = 0
      const shared = yield* RequestResolver.withCache(RequestResolver.make<GetAuthor>((entries) => {
        reads++
        if (reads > 1) return Effect.sync(() => {
          for (const { completeUnsafe, request } of entries) completeUnsafe(Exit.succeed(nameOf(request.id)))
        })
        return Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Effect.andThen(Deferred.succeed(cleaning, undefined), Deferred.await(cleaned)))
        )
      }), { capacity: 10 })
      const compiled = yield* Gql.compile(makeApi(["A"]))
      const first = yield* Effect.forkChild(run(compiled, shared, "{ posts { author { name } } }"))
      yield* Deferred.await(started)
      const interruption = yield* Effect.forkChild(Fiber.interrupt(first))
      yield* Deferred.await(cleaning)

      const second = yield* Effect.forkChild(run(compiled, shared, "{ posts { author { name } } }"))
      yield* Effect.repeat(Effect.yieldNow, { times: 10 })
      yield* Deferred.succeed(cleaned, undefined)
      expect(yield* Fiber.join(second)).toEqual({ data: { posts: [{ author: { name: "Author A" } }] } })
      expect(reads).toBe(2)
      yield* Fiber.join(interruption)
    }))

  it.effect("does not start when its operation is interrupted before that", () =>
    Effect.gen(function*() {
      const { events, resolver } = yield* makeBlocked
      const compiled = yield* Gql.compile(makeApi(["A"]))
      const waits = yield* Deferred.make<void>()
      const slow = RequestResolver.setDelayEffect(resolver("batch"), Effect.andThen(Deferred.succeed(waits, undefined), Effect.never))
      const request = yield* Effect.forkChild(run(compiled, slow, "{ posts { author { name } } }"))
      yield* Deferred.await(waits)
      yield* Fiber.interrupt(request)
      expect(events).toEqual([])
    }))

  it.effect("is interrupted while the rest of the operation goes on", () =>
    Effect.gen(function*() {
      const { events, resolver, started } = yield* makeBlocked
      const compiled = yield* Gql.compile(makeCancelling(started))
      expect((yield* run(compiled, resolver("batch"), `{ pair { lost(id: "A") { name } fails } }`)).data).toEqual({ pair: null })
      expect(events).toEqual(["batch starts A", "batch is interrupted"])
    }))

  it.effect("goes on for a field that needs the same key as one that is cancelled", () =>
    Effect.gen(function*() {
      const { answer, events, resolver, started } = yield* makeBlocked
      const compiled = yield* Gql.compile(makeCancelling(started))
      const request = yield* Effect.forkChild(run(compiled, resolver("batch"), `{ pair { lost(id: "A") { name } fails } author(id: "A") { name } }`))
      yield* Deferred.await(started)
      yield* Effect.repeat(Effect.yieldNow, { times: 10 })
      expect(events).toEqual(["batch starts A"])
      yield* Deferred.succeed(answer, undefined)
      expect((yield* Fiber.join(request)).data).toEqual({ pair: null, author: { name: "Author A" } })
      expect(events).toEqual(["batch starts A", "batch ends"])
    }))

  it.effect("is interrupted after the last key that something waited for", () =>
    Effect.gen(function*() {
      const { answer, events, resolver, started } = yield* makeBlocked
      const compiled = yield* Gql.compile(makeCancelling(started))
      const request = yield* Effect.forkChild(run(compiled, resolver("batch"), `{ pair { lost(id: "never") { name } fails } author(id: "A") { name } }`))
      yield* Deferred.await(started)
      yield* Effect.repeat(Effect.yieldNow, { times: 10 })
      yield* Deferred.succeed(answer, undefined)
      expect((yield* Fiber.join(request)).data).toEqual({ pair: null, author: { name: "Author A" } })
      yield* Effect.repeat(Effect.yieldNow, { times: 10 })
      expect(events).toEqual(["batch starts never,A", "batch is interrupted"])
    }))
})

/** A store with one name for each author. `forget` is what a write does with the loader. */
const makeStore = (forget: (id: string) => Effect.Effect<unknown, Unavailable, Authors>) => {
  const stored = new Map([["1", "Ada"], ["2", "Grace"]])
  const { reads, resolver } = makeBackend((id) => Exit.succeed(stored.has(id) ? { id, name: stored.get(id) ?? "" } : null))
  const author = Gql.field({ args: { id: Gql.nonNull(Gql.ID) }, output: AuthorType, resolve: (_, { id }) => authorOf(id), errors })
  const rename = Gql.field({
    args: { id: Gql.nonNull(Gql.ID), name: Gql.nonNull(Gql.String) },
    output: AuthorType,
    resolve: (_, { id, name }) => Effect.sync(() => stored.set(id, name)).pipe(Effect.andThen(forget(id)), Effect.andThen(authorOf(id))),
    errors
  })
  return { reads, resolver, schema: Gql.schema({ query: { author }, mutation: { author, rename } }) }
}

describe("a loader", () => {
  const document = `mutation {
    before: author(id: 1) { name }
    other: author(id: 2) { name }
    rename(id: 1, name: "Ada Lovelace") { name }
    after: author(id: 1) { name }
    otherAfter: author(id: 2) { name }
  }`

  it.effect.each([
    ["invalidate", (id: string) => Authors.use((authors) => Cache.invalidate(authors, new GetAuthor({ id })))],
    ["refresh", (id: string) => Authors.use((authors) => Cache.refresh(authors, new GetAuthor({ id })))]
  ] as const)("shows a write to the later fields of the operation after %s, also for a key that it had", ([, forget]) =>
    Effect.gen(function*() {
      const { reads, resolver, schema } = makeStore(forget)
      expect(yield* run(yield* Gql.compile(schema), resolver, document)).toEqual({
        data: {
          before: { name: "Ada" },
          other: { name: "Grace" },
          rename: { name: "Ada Lovelace" },
          after: { name: "Ada Lovelace" },
          otherAfter: { name: "Grace" }
        }
      })
      // Only the key that changed is read again.
      expect(reads).toEqual([["1"], ["2"], ["1"]])
    }))

  it.effect("drops the result that was asked for the longest ago when it is full", () =>
    Effect.gen(function*() {
      const { reads, resolver } = makeBackend()
      const authors = yield* Gql.loader(resolver, { capacity: 2 })
      for (const id of ["A", "B", "A", "C", "A", "B"]) yield* Cache.get(authors, new GetAuthor({ id }))
      expect(reads).toEqual([["A"], ["B"], ["C"], ["B"]])
    }))
})
