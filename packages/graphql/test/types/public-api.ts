import { Cache, Context, Effect, Exit, Layer, type Option, Request, RequestResolver, type Result, Schema, type Scope, Stream } from "effect"
import type { FieldOptions } from "../../src/Field.ts"
import * as Gql from "../../src/index.ts"

// Each `@ts-expect-error` below has a neighbor that compiles and differs only
// in what the comment names, so an unrelated error cannot satisfy it.

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
declare const is: <T>() => <A>(value: A, same: Equal<A, T>) => void
declare const accept: <T>(value: T) => void

// @ts-expect-error `Equal` has to be able to report a difference.
is<string>()(1 as number, true)

const User = Schema.Struct({ id: Schema.String, name: Schema.String, nick: Schema.NullOr(Schema.String) })
type User = typeof User.Type
declare const user: User

class Users extends Context.Service<Users, { readonly find: (id: string) => Effect.Effect<User | null> }>()("Users") {}
class Audit extends Context.Service<Audit, { readonly note: Effect.Effect<string> }>()("Audit") {}
class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { id: Schema.String }) {}
class Denied extends Schema.TaggedError<Denied>()("Denied", { by: Schema.String }) {}

// ---------------------------------------------------------------------------
// Inference
// ---------------------------------------------------------------------------

const UserType = Gql.object("User", User, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  note: Gql.field({
    output: Gql.nonNull(Gql.String),
    resolve: (parent) => {
      is<User>()(parent, true)
      return Effect.flatMap(Audit, ({ note }) => note)
    }
  })
})
is<Gql.ObjectType<User, Audit, "User">>()(UserType, true)
is<Gql.NullableType<ReadonlyArray<User>, Audit, ReadonlyArray<Gql.Named<"User">>>>()(Gql.list(Gql.nonNull(UserType)), true)

const userField = Gql.field({
  args: { id: Gql.nonNull(Gql.ID), hint: Gql.String },
  output: UserType,
  resolve: (parent, args) => {
    is<unknown>()(parent, true)
    is<string>()(args.id, true)
    is<string | null | undefined>()(args.hint, true)
    return Effect.flatMap(Users, (users) => users.find(args.id))
  }
})
is<Gql.Field<unknown, Users | Audit, Gql.FieldShape<Gql.Named<"User"> | null, { id: Gql.InputOutputType<string>; hint: Gql.ScalarType<string> }>>>()(userField, true)
accept<Gql.Field<unknown, Users | Audit>>(userField)

// A stub needs no services.
const stub = Gql.field({
  output: Gql.String,
  resolve: () => {
    throw new Error("Not written yet")
  }
})
is<Gql.Field<unknown, never, Gql.FieldShape<string | null, {}>>>()(stub, true)

const api = Gql.schema({ query: { user: userField, version: Gql.field({ output: Gql.String, resolve: () => Effect.succeed("1") }) } })
is<Gql.SchemaDefinition<Users | Audit>>()(api, true)
is<Effect.Effect<Gql.CompiledSchema<Users | Audit>, Gql.InvalidSchemaError>>()(Gql.compile(api), true)

// To find a part of a schema needs none of the services of its resolvers.
const located = Effect.flatMap(Gql.compile(api), (compiled) => Gql.resolveCoordinate(compiled, "Query.user"))
is<Effect.Effect<Option.Option<Gql.SchemaElement>, Gql.InvalidSchemaError | Gql.InvalidCoordinateError>>()(located, true)
declare const element: Gql.SchemaElement
if (element.kind === "FieldArgument") is<string>()(element.argument, true)
// @ts-expect-error Only an argument has this name.
if (element.kind === "Field") accept<string>(element.argument)

// The services of a mutation count too, and those of a query stay.
const audits = Gql.field({ output: Gql.String, resolve: () => Effect.flatMap(Audit, ({ note }) => note) })
is<Gql.SchemaDefinition<Audit>>()(Gql.schema({ query: { stub }, mutation: { audits } }), true)
is<Gql.SchemaDefinition<Users | Audit>>()(Gql.schema({ query: { user: userField }, mutation: { audits } }), true)
is<Gql.SchemaDefinition<never>>()(Gql.schema({ query: { stub }, mutation: { stub } }), true)
is<Gql.SchemaDefinition<Audit>>()(Gql.schema({ query: { stub }, types: [UserType], mutation: { stub } }), true)
Gql.schema({
  query: { stub },
  mutation: {
    // @ts-expect-error A root field has no parent.
    rename: Gql.field({ output: Gql.String, resolve: (parent: User) => Effect.succeed(parent.name) })
  }
})
Gql.schema({
  query: { stub },
  mutation: {
    rename: Gql.field({
      output: Gql.String,
      // @ts-expect-error A resolver that can fail needs `errors`, also in a mutation.
      resolve: () => Effect.fail(new NotFound({ id: "1" }))
    })
  }
})

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

class Topics extends Context.Service<Topics, { readonly names: Stream.Stream<{ readonly id: string }, NotFound> }>()("test/Topics") {}
class Pool extends Context.Service<Pool, { readonly lease: Effect.Effect<number, Denied, Scope.Scope> }>()("test/Pool") {}

// The services of the source, of its stream, of the resolver and of the output all count. The library provides the scope.
const changed = Gql.subscription({
  args: { room: Gql.nonNull(Gql.ID), first: Gql.Int },
  output: UserType,
  subscribe: (args) => {
    is<{ readonly room: string; readonly first?: number | null }>()(args, true)
    return Effect.map(Pool.use(({ lease }) => lease), () => Stream.unwrap(Topics.use(({ names }) => Effect.succeed(names))))
  },
  resolve: (event, { room }) => {
    is<{ readonly id: string }>()(event, true)
    is<string>()(room, true)
    return Users.use(() => Effect.succeed(null))
  },
  errors: (error) => {
    is<NotFound | Denied>()(error, true)
    return { message: error.message }
  }
})
// A query can also need those of the output, and no others.
is<Gql.SubscriptionField<Topics | Pool | Users | Audit, Audit>>()(changed, true)
is<Gql.SchemaDefinition<Topics | Pool | Users | Audit, Audit>>()(Gql.schema({ query: { stub }, subscription: { changed } }), true)
// @ts-expect-error `Topics` is missing.
accept<Gql.SchemaDefinition<Pool | Users | Audit>>(Gql.schema({ query: { stub }, subscription: { changed } }))

const quiet = Gql.subscription({ output: Gql.String, subscribe: () => Effect.succeed(Stream.succeed("a")), resolve: (event) => Effect.succeed(event) })
is<Gql.SubscriptionField>()(quiet, true)
is<Gql.SchemaDefinition<never>>()(Gql.schema({ query: { stub }, subscription: { quiet } }), true)

// Each of the three can fail, and then `errors` says what clients learn.
const failing = Effect.fail(new NotFound({ id: "1" }))
// @ts-expect-error The source cannot always be created.
Gql.subscription({ output: Gql.String, subscribe: () => Effect.as(failing, Stream.succeed("a")), resolve: (event) => Effect.succeed(event) })
// @ts-expect-error The source can fail later.
Gql.subscription({ output: Gql.String, subscribe: () => Effect.succeed(Stream.fromEffect(failing)), resolve: () => Effect.succeed("a") })
// @ts-expect-error The resolver can fail.
Gql.subscription({ output: Gql.String, subscribe: () => Effect.succeed(Stream.succeed("a")), resolve: () => failing })
Gql.subscription({ output: Gql.String, subscribe: () => Effect.succeed(Stream.succeed("a")), resolve: () => failing, errors: Gql.mask })
// A source that is never there needs no services either.
is<Gql.SubscriptionField>()(Gql.subscription({ output: Gql.String, subscribe: () => failing, resolve: () => Effect.succeed("a"), errors: Gql.mask }), true)

// @ts-expect-error The value does not fit the output.
Gql.subscription({ output: Gql.String, subscribe: () => Effect.succeed(Stream.succeed(1)), resolve: (event) => Effect.succeed(event) })
// @ts-expect-error A null is not allowed.
Gql.subscription({ output: Gql.nonNull(Gql.String), subscribe: () => Effect.succeed(Stream.succeed(null)), resolve: (event) => Effect.succeed(event) })
// @ts-expect-error A field has no source of events.
Gql.schema({ query: { stub }, subscription: { stub } })
// @ts-expect-error A subscription is not a field of a query.
Gql.schema({ query: { quiet } })
// @ts-expect-error A subscription is not a field of a mutation.
Gql.schema({ query: { stub }, mutation: { quiet } })
// @ts-expect-error A subscription is not a field of an object.
Gql.object("Holder", User, { quiet })

Gql.field({
  output: Gql.String,
  resolve: (_: User, args) => {
    is<{}>()(args, true)
    return Effect.fail(new NotFound({ id: "1" })) as Effect.Effect<string, NotFound | Denied>
  },
  errors: (error) => {
    is<NotFound | Denied>()(error, true)
    return { message: error.message }
  }
})

// A type that refers to itself says what it needs.
const Node: Gql.ObjectType<User, Audit> = Gql.object("Node", User, () => ({
  self: Gql.field({ output: Node, resolve: (parent) => Effect.succeed(parent) }),
  user: Gql.field({ output: UserType, resolve: (parent) => Effect.succeed(parent) })
}))
// @ts-expect-error It cannot leave out a service.
const Incomplete: Gql.ObjectType<User> = Gql.object("Node", User, () => ({
  user: Gql.field({ output: UserType, resolve: (parent) => Effect.succeed(parent) })
}))
accept(Incomplete)

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

accept<Gql.SchemaDefinition<Users | Audit>>(api)
// @ts-expect-error `Audit` is missing.
accept<Gql.SchemaDefinition<Users>>(api)
// @ts-expect-error Every service is missing.
accept<Gql.SchemaDefinition<never>>(api)

// Either record needs `Audit`, and they have no field in common.
const audited = Gql.field({ output: UserType, resolve: () => Effect.succeed(null) })
declare const either: { readonly a: typeof audited } | { readonly b: typeof audited }
is<Gql.SchemaDefinition<Audit>>()(Gql.schema({ query: either }), true)
is<Gql.ObjectType<User, Audit, "Either">>()(Gql.object("Either", User, either), true)
is<Gql.ObjectType<User, Audit, "Either">>()(Gql.object("Either", User, () => either), true)

// What only the source and the resolver of a subscription need is no requirement of `execute`. Everything else is.
const ask = { document: "{ a }" }
const live = Gql.subscription({
  output: Gql.String,
  subscribe: () => Pool.use(({ lease }) => lease).pipe(Effect.as(Stream.unwrap(Topics.use(({ names }) => Effect.succeed(names))))),
  resolve: ({ id }) => Users.use(() => Effect.succeed(id)),
  errors: Gql.mask
})
const separate = Gql.schema({ query: { audits }, subscription: { live } })
is<Gql.SchemaDefinition<Topics | Pool | Users | Audit, Audit>>()(separate, true)
declare const compiledSeparate: Effect.Success<ReturnType<typeof Gql.compile<Topics | Pool | Users | Audit, Audit>>>
is<Effect.Effect<Gql.CompiledSchema<Topics | Pool | Users | Audit, Audit>, Gql.InvalidSchemaError>>()(Gql.compile(separate), true)
is<Effect.Effect<Gql.ExecutionResult, never, Audit>>()(Gql.execute(compiledSeparate, ask), true)
// @ts-expect-error `Audit` is missing.
accept<Effect.Effect<Gql.ExecutionResult>>(Gql.execute(compiledSeparate, ask))
// A subscription can read what queries read, so it needs all of them.
accept<Effect.Effect<unknown, never, Topics | Pool | Users | Audit | Scope.Scope>>(Gql.subscribe(compiledSeparate, ask))
// @ts-expect-error `Topics` is missing.
accept<Effect.Effect<unknown, never, Pool | Users | Audit | Scope.Scope>>(Gql.subscribe(compiledSeparate, ask))

// A response in parts needs what `execute` needs, without the services of its option, and with what that layer needs and fails with.
type AnyResult = Gql.ExecutionResult | Gql.InitialResult | Gql.UpdateResult
declare const auditing: Layer.Layer<Audit, "no audit", Pool>
is<Stream.Stream<AnyResult, never, Audit>>()(Gql.executeIncrementally(compiledSeparate, ask), true)
is<Stream.Stream<AnyResult, "no audit", Pool>>()(Gql.executeIncrementally(compiledSeparate, ask, { services: auditing, timeout: "5 seconds" }), true)
// @ts-expect-error `Audit` is missing.
accept<Stream.Stream<AnyResult>>(Gql.executeIncrementally(compiledSeparate, ask))
// Only a test of the library learns which directives are ignored.
// @ts-expect-error `onDecided` is not public.
Gql.executeIncrementally(compiledSeparate, ask, { onDecided: () => {} })

// A service that queries or mutations need too stays, also when a subscription needs it.
is<Gql.SchemaDefinition<Topics | Pool | Users | Audit, Users | Audit>>()(Gql.schema({ query: { user: userField }, subscription: { live } }), true)
is<Gql.SchemaDefinition<Topics | Pool | Users | Audit, Users | Audit>>()(Gql.schema({ query: { stub }, mutation: { user: userField }, subscription: { live } }), true)
is<Gql.SchemaDefinition<Topics | Pool | Users | Audit, Audit>>()(Gql.schema({ query: { stub }, types: [UserType], subscription: { live } }), true)

// The type of an interface does not say what the object types behind it need. Here only the subscription names
// `Noted`, and a query reaches it through `Known`.
const Known = Gql.interface("Known", { id: Gql.signature({ output: Gql.nonNull(Gql.ID) }) })
const Noted = Gql.object("Noted", User, { id: Gql.property("id", Gql.nonNull(Gql.ID)), audits }, { implements: [Known] })
const behind = Gql.schema({
  query: { known: Gql.field({ output: Known, resolve: () => Effect.succeed(Gql.as(Noted, user)) }) },
  subscription: { noted: Gql.subscription({ output: Noted, subscribe: () => Topics.use(() => Effect.succeed(Stream.empty)), resolve: () => Effect.succeed(null) }) }
})
is<Gql.SchemaDefinition<Topics | Audit, Audit>>()(behind, true)

// A type with one parameter says that a query can need everything, so it never loses a service.
const stored: Gql.CompiledSchema<Topics | Pool | Users | Audit> = compiledSeparate
is<Effect.Effect<Gql.ExecutionResult, never, Topics | Pool | Users | Audit>>()(Gql.execute(stored, ask), true)
const executeAny = <R>(compiled: Gql.CompiledSchema<R>) => Gql.execute(compiled, ask)
is<Effect.Effect<Gql.ExecutionResult, never, Topics | Pool | Users | Audit>>()(executeAny(compiledSeparate), true)
const executeOnly = <R, Q>(compiled: Gql.CompiledSchema<R, Q>) => Gql.execute(compiled, ask)
is<Effect.Effect<Gql.ExecutionResult, never, Audit>>()(executeOnly(compiledSeparate), true)
const executeDeclared = (schema: Gql.SchemaDefinition<Topics | Pool | Users | Audit>) => Effect.flatMap(Gql.compile(schema), (compiled) => Gql.execute(compiled, ask))
is<Effect.Effect<Gql.ExecutionResult, Gql.InvalidSchemaError, Topics | Pool | Users | Audit>>()(executeDeclared(separate), true)
// @ts-expect-error The query needs `Audit`.
accept<Gql.CompiledSchema<Topics | Pool | Users | Audit, never>>(compiledSeparate)
// @ts-expect-error A copy needs `Audit` too.
accept<Gql.CompiledSchema<Topics | Pool | Users | Audit, never>>({ ...compiledSeparate })
// @ts-expect-error A copy needs `Audit` too.
accept<Gql.SchemaDefinition<Topics | Pool | Users | Audit, never>>({ ...separate })
// @ts-expect-error A copy needs `Audit` too.
accept<Gql.SubscriptionField<Topics | Pool | Users | Audit, never>>({ ...changed })
// A type that lost keys fits no schema, whether these were its own or those of its definition.
type Filtered = Pick<typeof compiledSeparate, Extract<keyof typeof compiledSeparate, keyof Gql.OutputType<never>> | Exclude<keyof typeof compiledSeparate, keyof typeof separate>>
declare const filtered: Filtered
// @ts-expect-error The query needs `Audit`.
accept<Gql.CompiledSchema<Topics | Pool | Users | Audit, never>>(filtered)
type Texts<T> = { readonly [K in keyof T]: Pick<T[K], Extract<keyof T[K], string>> }
const [texts, declaredTexts, fieldTexts]: [Texts<typeof compiledSeparate>, Texts<typeof separate>, Texts<typeof changed>] = [compiledSeparate, separate, changed]
// @ts-expect-error The query needs `Audit`.
accept<Gql.CompiledSchema<Topics | Pool | Users | Audit, never>>(texts)
// @ts-expect-error The query needs `Audit`.
accept<Gql.SchemaDefinition<Topics | Pool | Users | Audit, never>>(declaredTexts)
// @ts-expect-error A query can reach the output, which needs `Audit`.
accept<Gql.SubscriptionField<Topics | Pool | Users | Audit, never>>(fieldTexts)
// @ts-expect-error The query needs `Audit`.
accept<Gql.SchemaDefinition<Topics | Pool | Users | Audit, Users>>(separate)
// @ts-expect-error The subscription needs `Topics`.
accept<Gql.CompiledSchema<Pool | Users | Audit>>(compiledSeparate)
// @ts-expect-error The output of the subscription needs `Audit`, and a query can reach it.
accept<Gql.SubscriptionField<Topics | Pool | Users | Audit, never>>(changed)
// An annotation without the second parameter keeps everything too.
const annotated: Gql.SubscriptionField<Topics | Pool | Users> = live
is<Gql.SchemaDefinition<Topics | Pool | Users>>()(Gql.schema({ query: { stub }, subscription: { annotated } }), true)
declare const eitherLive: { readonly a: typeof live } | { readonly b: typeof changed }
is<Gql.SchemaDefinition<Topics | Pool | Users | Audit, Audit>>()(Gql.schema({ query: { stub }, subscription: eitherLive }), true)

// ---------------------------------------------------------------------------
// Loaders
// ---------------------------------------------------------------------------

class GetUser extends Request.TaggedClass("GetUser")<{ readonly id: string }, User | null, NotFound, Audit> {}
declare const findUsers: RequestResolver.RequestResolver<GetUser>
is<Effect.Effect<Cache.Cache<GetUser, User | null, NotFound, Audit>>>()(Gql.loader(findUsers), true)
is<Effect.Effect<Cache.Cache<GetUser, User | null, NotFound, Audit>>>()(Gql.loader(findUsers, { capacity: 100 }), true)
is<Effect.Effect<Cache.Cache<GetUser, User | null, NotFound, Audit>>>()(
  Gql.loader(RequestResolver.make<GetUser>((entries) => Effect.sync(() => {
    for (const entry of entries) entry.completeUnsafe(Exit.succeed(null))
  }))),
  true
)

class UserLoader extends Context.Service<UserLoader, Cache.Cache<GetUser, User | null, NotFound, Audit>>()("UserLoader") {}
const loadUser = UserLoader.use((loader) => Cache.get(loader, new GetUser({ id: "1" })))
// The services of a request reach the schema, next to the loader itself.
const loaded = Gql.field({
  output: UserType,
  resolve: () => loadUser,
  errors: (error) => {
    is<NotFound>()(error, true)
    return { message: error.message }
  }
})
is<Gql.SchemaDefinition<UserLoader | Audit>>()(Gql.schema({ query: { loaded } }), true)
Gql.field({
  output: UserType,
  // @ts-expect-error The error of a request needs `errors`, like that of any resolver.
  resolve: () => loadUser
})
// Providing the loader leaves what its requests need.
declare const loading: Gql.CompiledSchema<UserLoader | Audit>
is<Effect.Effect<Gql.ExecutionResult, never, Audit>>()(
  Gql.execute(loading, { document: "{ loaded { id } }" }).pipe(Effect.provideServiceEffect(UserLoader, Gql.loader(findUsers))),
  true
)
// @ts-expect-error The limit is a number.
Gql.loader(findUsers, { capacity: "all" })

// ---------------------------------------------------------------------------
// Interfaces and unions
// ---------------------------------------------------------------------------

const Entity = Gql.interface("Entity", { id: Gql.signature({ output: Gql.nonNull(Gql.ID) }) })
is<Gql.InterfaceType<"Entity", never, { id: Gql.Signature<never, Gql.FieldShape<string, {}>> }>>()(Entity, true)
const Titled = Gql.interface("Titled", {
  id: Gql.signature({ output: Gql.nonNull(Gql.ID) }),
  title: Gql.signature({ args: { long: Gql.Boolean }, output: Gql.String })
}, { implements: [Entity] })
const entityId = Gql.property("id", Gql.nonNull(Gql.ID))
const title = Gql.field({ args: { long: Gql.Boolean }, output: Gql.String, resolve: () => Effect.succeed("") })
const Author = Gql.object("Author", User, { id: entityId, user: Gql.field({ output: UserType, resolve: () => Effect.succeed(user) }) }, { implements: [Entity] })
is<Gql.ObjectType<User, Audit, "Author" | "Entity">>()(Author, true)
const Book = Gql.object("Book", User, { id: entityId, title }, { implements: [Titled, Entity] })
is<Gql.ObjectType<User, never, "Book" | "Titled" | "Entity">>()(Book, true)
is<Gql.Instance<"Book" | "Titled" | "Entity">>()(Gql.as(Book, user), true)
const Work = Gql.union("Work", [Author, Book])
is<Gql.UnionType<
  Gql.Instance<"Author" | "Entity"> | Gql.Instance<"Book" | "Titled" | "Entity">,
  Audit,
  Gql.Named<"Work"> | Gql.Named<"Author" | "Entity"> | Gql.Named<"Book" | "Titled" | "Entity">
>>()(Work, true)

// @ts-expect-error The value has to be one of the object type.
Gql.as(Book, { id: "1" })
Gql.field({ output: Entity, resolve: () => Effect.succeed(Gql.as(Book, user)) })
Gql.field({ output: Entity, resolve: () => Effect.succeed([Gql.as(Book, user), Gql.as(Author, user)][0] ?? null) })
// @ts-expect-error A value does not say by itself which type it has.
Gql.field({ output: Entity, resolve: () => Effect.succeed(user) })
// @ts-expect-error An author has no title.
Gql.field({ output: Titled, resolve: () => Effect.succeed(Gql.as(Author, user)) })
Gql.field({ output: Work, resolve: () => Effect.succeed(Gql.as(Author, user)) })
// @ts-expect-error A user is not a member of the union.
Gql.field({ output: Work, resolve: () => Effect.succeed(Gql.as(UserType, user)) })
Gql.field({ output: Gql.list(Gql.nonNull(Work)), resolve: () => Effect.succeed([Gql.as(Author, user), Gql.as(Book, user)]) })
// @ts-expect-error One of the items is not a member.
Gql.field({ output: Gql.list(Gql.nonNull(Work)), resolve: () => Effect.succeed([Gql.as(Author, user), Gql.as(UserType, user)]) })
// @ts-expect-error An object type takes its values as they are.
Gql.field({ output: Book, resolve: () => Effect.succeed(Gql.as(Book, user)) })

// A type that can implement one of two interfaces surely has neither, and only the names that both have.
const Sized = Gql.interface("Sized", { id: Gql.signature({ output: Gql.String }) })
const Counted = Gql.interface("Counted", { id: Gql.signature({ output: Gql.String }) })
const sameId = Gql.field({ output: Gql.String, resolve: () => Effect.succeed("1") })
// The annotation does not say what the type of the field is, so `compile` checks that. A field that is missing is still an error.
const annotatedId: Gql.Field<unknown> = sameId
Gql.object("Annotated", User, { id: annotatedId }, { implements: [Sized] })
// @ts-expect-error The interface has `id`.
Gql.object("Annotated", User, { other: annotatedId }, { implements: [Sized] })
const OneOfTwo = Gql.object("OneOfTwo", User, { id: sameId }, { implements: [either ? Sized : Counted] })
const OneList = Gql.object("OneList", User, { id: sameId }, { implements: either ? [Sized] : [Counted] })
const Both = Gql.object("Both", User, { id: sameId }, { implements: [Sized, Counted] })
const OneName = Gql.object(either ? "First" : "Second", User, { id: sameId }, { implements: [Sized] })
const First = Gql.object("First", User, { id: sameId })
const Second = Gql.object("Second", User, { id: sameId })
Gql.field({ output: Sized, resolve: () => Effect.succeed(Gql.as(Both, user)) })
Gql.field({ output: Counted, resolve: () => Effect.succeed(Gql.as(Both, user)) })
Gql.field({ output: Sized, resolve: () => Effect.succeed(Gql.as(OneName, user)) })
const EitherInterface = Gql.interface(either ? "Sized" : "Counted", { id: Gql.signature({ output: Gql.String }) })
// @ts-expect-error The interface can have the other name.
Gql.field({ output: EitherInterface, resolve: () => Effect.succeed(Gql.as(Both, user)) })
Gql.field({ output: Gql.union("Own", [OneOfTwo]), resolve: () => Effect.succeed(Gql.as(OneOfTwo, user)) })
// @ts-expect-error It can implement the other interface.
Gql.field({ output: Sized, resolve: () => Effect.succeed(Gql.as(OneOfTwo, user)) })
// @ts-expect-error It can implement the other interface.
Gql.field({ output: Counted, resolve: () => Effect.succeed(Gql.as(OneList, user)) })
// @ts-expect-error It can have the other name.
Gql.field({ output: Gql.union("Own", [First]), resolve: () => Effect.succeed(Gql.as(OneName, user)) })
// @ts-expect-error The union can have the other member.
Gql.field({ output: Gql.union("Own", [either ? First : Second]), resolve: () => Effect.succeed(Gql.as(First, user)) })
// @ts-expect-error The union can have the other members.
Gql.field({ output: Gql.union("Own", either ? [First] : [Second]), resolve: () => Effect.succeed(Gql.as(First, user)) })

// @ts-expect-error A list of any length can lack a member.
Gql.field({ output: Gql.union("Own", [First, Second].filter(() => either)), resolve: () => Effect.succeed(Gql.as(First, user)) })
// @ts-expect-error It can lack its only member too.
Gql.field({ output: Gql.union("Own", [First].filter(() => either)), resolve: () => Effect.succeed(Gql.as(First, user)) })
const Filtered = Gql.object("Filtered", User, { id: sameId }, { implements: [Sized].filter(() => either) })
// @ts-expect-error A list of any length can lack the interface.
Gql.field({ output: Sized, resolve: () => Effect.succeed(Gql.as(Filtered, user)) })
Gql.field({ output: Gql.union("Own", [Filtered]), resolve: () => Effect.succeed(Gql.as(Filtered, user)) })

// The services of every member and of every type that the schema lists are needed.
is<Gql.SchemaDefinition<Audit>>()(Gql.schema({ query: { work: Gql.field({ output: Work, resolve: () => Effect.succeed(null) }) } }), true)
const entity = Gql.field({ output: Entity, resolve: () => Effect.succeed(null) })
is<Gql.SchemaDefinition<never>>()(Gql.schema({ query: { entity }, types: [Book] }), true)
is<Gql.SchemaDefinition<Audit>>()(Gql.schema({ query: { entity }, types: [Book, Author] }), true)
// Each of the types can need services of its own.
const Member = Gql.object("Member", User, () => ({ id: Gql.field({ output: Gql.String, resolve: ({ id }) => Effect.as(Users.use((users) => users.find(id)), id) }) }))
is<Gql.SchemaDefinition<Audit | Users>>()(Gql.schema({ query: { entity }, types: [Author, Member] }), true)
is<Gql.SchemaDefinition<Audit>>()(Gql.schema({ query: { entity }, types: [Author, Member] }), false)
const Owned = Gql.interface("Owned", { owner: Gql.signature({ output: UserType }) })
is<Gql.SchemaDefinition<Audit>>()(Gql.schema({ query: { owned: Gql.field({ output: Owned, resolve: () => Effect.succeed(null) }) } }), true)

// A type that is annotated without its names does not fit where these are needed.
const Unnamed: Gql.ObjectType<User> = Book
// @ts-expect-error The annotation does not say that this is an entity.
Gql.field({ output: Entity, resolve: () => Effect.succeed(Gql.as(Unnamed, user)) })
// @ts-expect-error Nor that it is the member of this union.
Gql.field({ output: Gql.union("Unnameds", [Unnamed]), resolve: () => Effect.succeed(Gql.as(Unnamed, user)) })
// @ts-expect-error An annotation cannot add a name.
const Renamed: Gql.ObjectType<User, never, "Book" | "Other"> = Book
accept(Renamed)

// A name that TypeScript does not know fits nothing, and not everything.
declare const anyName: string
const Dynamic = Gql.object(anyName, User, { id: entityId })
is<Gql.ObjectType<User>>()(Dynamic, true)
// @ts-expect-error It does not say that this is an entity.
Gql.field({ output: Entity, resolve: () => Effect.succeed(Gql.as(Dynamic, user)) })
// @ts-expect-error Nor that it is a member of the union.
Gql.field({ output: Work, resolve: () => Effect.succeed(Gql.as(Dynamic, user)) })
// @ts-expect-error Nor that it is the member of this union.
Gql.field({ output: Gql.union("Dynamics", [Dynamic]), resolve: () => Effect.succeed(Gql.as(Dynamic, user)) })
Gql.field({ output: Entity, resolve: () => Effect.succeed(Gql.as(Gql.object(anyName, User, { id: entityId }, { implements: [Entity] }), user)) })
const DynamicEntity = Gql.object(anyName, User, { id: entityId }, { implements: [Entity] })
// @ts-expect-error Another type with the same interface is not a member either.
Gql.field({ output: Gql.union("Entities", [DynamicEntity]), resolve: () => Effect.succeed(Gql.as(Author, user)) })
// @ts-expect-error Nor is another type without a known name.
Gql.field({ output: Gql.union("Entities", [DynamicEntity]), resolve: () => Effect.succeed(Gql.as(DynamicEntity, user)) })
const DynamicInterface = Gql.interface(anyName, { id: Gql.signature({ output: Gql.nonNull(Gql.ID) }) })
// @ts-expect-error A book does not implement an interface without a known name.
Gql.field({ output: DynamicInterface, resolve: () => Effect.succeed(Gql.as(Book, user)) })
// @ts-expect-error Implementing one adds no name.
Gql.field({ output: Entity, resolve: () => Effect.succeed(Gql.as(Gql.object("A", User, { id: entityId }, { implements: [DynamicInterface] }), user)) })
// Naming only the domain and the fields still works.
const written = { id: entityId }
is<Gql.ObjectType<User>>()(Gql.object<User, typeof written>("Written", User, written), true)

// Fields that do not implement the interface.
Gql.object("A", User, { id: entityId, title }, { implements: [Titled] })
Gql.object("A", User, () => ({ id: entityId, title }), { implements: [Titled] })
// @ts-expect-error The title is missing.
Gql.object("A", User, { id: entityId }, { implements: [Titled] })
// @ts-expect-error The title is missing here too.
Gql.object("A", User, () => ({ id: entityId }), { implements: [Titled] })
// @ts-expect-error Another interface that fits does not hide it.
Gql.object("A", User, { id: entityId }, { implements: [Entity, Titled] })
// @ts-expect-error The ID can be null.
Gql.object("A", User, { id: Gql.property("id", Gql.ID), title }, { implements: [Titled] })
// @ts-expect-error The title is a number.
Gql.object("A", User, { id: entityId, title: Gql.field({ args: { long: Gql.Boolean }, output: Gql.Int, resolve: () => Effect.succeed(1) }) }, { implements: [Titled] })
// @ts-expect-error The argument is missing.
Gql.object("A", User, { id: entityId, title: Gql.property("name", Gql.String) }, { implements: [Titled] })
// @ts-expect-error The argument is a string.
Gql.object("A", User, { id: entityId, title: Gql.field({ args: { long: Gql.String }, output: Gql.String, resolve: () => Effect.succeed("") }) }, { implements: [Titled] })
Gql.object("A", User, { id: entityId, title: Gql.field({ args: { long: Gql.Boolean, first: Gql.Int }, output: Gql.nonNull(Gql.String), resolve: () => Effect.succeed("") }) }, { implements: [Titled] })
// @ts-expect-error The interface has no argument that is required.
Gql.object("A", User, { id: entityId, title: Gql.field({ args: { long: Gql.Boolean, first: Gql.nonNull(Gql.Int) }, output: Gql.String, resolve: () => Effect.succeed("") }) }, { implements: [Titled] })
// @ts-expect-error An interface has the same rules.
Gql.interface("A", { id: Gql.signature({ output: Gql.ID }) }, { implements: [Entity] })

// The output can be a type that fits the one of the interface.
const Holder = Gql.interface("Holder", { entity: Gql.signature({ output: Entity }), works: Gql.signature({ output: Gql.list(Work) }) })
const works = Gql.field({ output: Gql.list(Gql.nonNull(Book)), resolve: () => Effect.succeed([user]) })
Gql.object("A", User, { entity: Gql.field({ output: Book, resolve: () => Effect.succeed(user) }), works }, { implements: [Holder] })
Gql.object("A", User, { entity: Gql.field({ output: Titled, resolve: () => Effect.succeed(null) }), works }, { implements: [Holder] })
// @ts-expect-error A user does not implement the interface.
Gql.object("A", User, { entity: Gql.field({ output: UserType, resolve: () => Effect.succeed(user) }), works }, { implements: [Holder] })
// @ts-expect-error A union is not one of its members' interfaces.
Gql.object("A", User, { entity: Gql.field({ output: Work, resolve: () => Effect.succeed(null) }), works }, { implements: [Holder] })

// @ts-expect-error A union has object types only.
Gql.union("U", [Book, Entity])
// @ts-expect-error An object type is not an interface.
Gql.object("A", User, { id: entityId }, { implements: [Book] })

// ---------------------------------------------------------------------------
// Parents
// ---------------------------------------------------------------------------

Gql.object("A", User, { a: Gql.field({ output: Gql.String, resolve: (parent: { readonly name: string }) => Effect.succeed(parent.name) }) })
// @ts-expect-error `User` has no `zip`.
Gql.object("A", User, { a: Gql.field({ output: Gql.String, resolve: (parent: { readonly zip: string }) => Effect.succeed(parent.zip) }) })

Gql.object("A", User, { a: Gql.property("name", Gql.String) })
// @ts-expect-error `User` has no `zip`.
Gql.object("A", User, { a: Gql.property("zip", Gql.String) })

declare const anyKey: string
declare const prefixed: `n${string}`
declare const oneOf: "id" | "name"
declare const mixed: "id" | `n${string}`
Gql.object("A", Schema.Struct({ id: Schema.String, name: Schema.String }), { a: Gql.property(oneOf, Gql.nonNull(Gql.String)) })
// @ts-expect-error The parent may not have this key.
Gql.object("A", Schema.Struct({ id: Schema.String, name: Schema.String }), { a: Gql.property(anyKey, Gql.nonNull(Gql.String)) })
// @ts-expect-error The parent may not have this key.
Gql.object("A", Schema.Struct({ id: Schema.String, name: Schema.String }), { a: Gql.property(prefixed, Gql.nonNull(Gql.String)) })

// @ts-expect-error The parent may not have every one of these keys.
Gql.object("A", Schema.Struct({ id: Schema.String, name: Schema.String }), { a: Gql.property(mixed, Gql.nonNull(Gql.String)) })

Gql.schema({ query: { a: Gql.field({ output: Gql.String, resolve: (parent: unknown) => Effect.succeed(typeof parent) }) } })
// @ts-expect-error A root field has no parent.
Gql.schema({ query: { a: Gql.field({ output: Gql.String, resolve: (parent: User) => Effect.succeed(typeof parent) }) } })

// ---------------------------------------------------------------------------
// Null
// ---------------------------------------------------------------------------

Gql.field({ output: Gql.String, resolve: () => Effect.succeed(null) })
// @ts-expect-error The output may not be null.
Gql.field({ output: Gql.nonNull(Gql.String), resolve: () => Effect.succeed(null) })

Gql.field({ output: Gql.list(Gql.String), resolve: () => Effect.succeed([null]) })
// @ts-expect-error An item may not be null.
Gql.field({ output: Gql.list(Gql.nonNull(Gql.String)), resolve: () => Effect.succeed([null]) })

Gql.object("A", User, { a: Gql.property("nick", Gql.String) })
// @ts-expect-error `nick` may be null.
Gql.object("A", User, { a: Gql.property("nick", Gql.nonNull(Gql.String)) })

const Anything = Gql.object("Anything", Schema.Unknown, { a: Gql.field({ output: Gql.String, resolve: () => Effect.succeed("") }) })
Gql.field({ output: Gql.nonNull(Anything), resolve: () => Effect.succeed({}) })
// @ts-expect-error The output may not be null, also when its domain includes null.
Gql.field({ output: Gql.nonNull(Anything), resolve: () => Effect.succeed(null) })

const loose: Gql.ScalarType<string | null> = { ...Gql.String }
Gql.field({ output: Gql.nonNull(loose), resolve: () => Effect.succeed("") })
// @ts-expect-error The output may not be null, also when the scalar says that it includes null.
Gql.field({ output: Gql.nonNull(loose), resolve: () => Effect.succeed(null) })

const required = Gql.nonNull(Gql.ID)
const onlyInput: Gql.InputType<string> = required
Gql.field({ output: required, resolve: () => Effect.succeed("1") })
// @ts-expect-error A type that is only known as an input type does not say what it completes.
Gql.field({ output: onlyInput, resolve: () => Effect.succeed("1") })
Gql.field({ args: { id: onlyInput }, output: Gql.String, resolve: (_, { id }) => Effect.succeed(id.trim()) })

accept<Gql.SchemaDefinition<Audit>>(Gql.schema({ query: { a: audited } }))
// @ts-expect-error An object type is not a schema.
accept<Gql.SchemaDefinition<Audit>>(UserType)
// @ts-expect-error A schema is not an output type.
accept<Gql.OutputType<User, Audit>>(Gql.schema({ query: { a: audited } }))

// @ts-expect-error `undefined` is not `null`.
Gql.field({ output: Gql.String, resolve: () => Effect.succeed(undefined) })

accept(Gql.nonNull(Gql.list(Gql.String)))
// @ts-expect-error A type cannot be non-null twice.
Gql.nonNull(Gql.nonNull(Gql.list(Gql.String)))

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

Gql.field({ args: { id: Gql.nonNull(Gql.ID) }, output: Gql.String, resolve: (_, { id }) => Effect.succeed(id.trim()) })
// @ts-expect-error An optional argument may be absent or null.
Gql.field({ args: { id: Gql.ID }, output: Gql.String, resolve: (_, { id }) => Effect.succeed(id.trim()) })
declare const sometimes: typeof Gql.ID | Gql.InputOutputType<string>
Gql.field({
  args: { id: sometimes },
  output: Gql.String,
  resolve: (_, args) => {
    is<{ readonly id?: string | null }>()(args, true)
    return Effect.succeed("")
  }
})
// Holds without `noUncheckedIndexedAccess` too, because it does not read a key.
is<{ readonly [x: string]: string | undefined }>()({} as Gql.DecodedArguments<Record<string, Gql.InputOutputType<string>>>, true)
declare const maybe: { readonly id?: Gql.InputOutputType<string> }
Gql.field({
  args: maybe,
  output: Gql.String,
  resolve: (_, args) => {
    accept<string | undefined>(args.id)
    // @ts-expect-error The record may not declare the argument.
    accept<string>(args.id)
    // @ts-expect-error An ID decodes to a string.
    accept<{ readonly id?: number }>(args)
    return Effect.succeed("")
  }
})
// @ts-expect-error An ID decodes to a string.
Gql.field({ args: { id: Gql.nonNull(Gql.ID) }, output: Gql.String, resolve: (_, { id }) => Effect.succeed(id.toFixed()) })
Gql.field({
  args: {
    ids: Gql.nonNull(Gql.list(Gql.nonNull(Gql.ID))),
    sizes: Gql.list(Gql.Float),
    first: Gql.withDefault(Gql.Int, 10),
    last: Gql.withDefault(Gql.nonNull(Gql.Int), 10),
    deep: Gql.withDefault(Gql.list(Gql.nonNull(Gql.Boolean)), [true])
  },
  output: Gql.list(Gql.nonNull(Gql.ID)),
  resolve: (_, args) => {
    is<{
      readonly ids: ReadonlyArray<string>
      readonly sizes?: ReadonlyArray<number | null> | null
      readonly first: number | null
      readonly last: number
      readonly deep: ReadonlyArray<boolean> | null
    }>()(args, true)
    return Effect.succeed(args.ids)
  }
})
Gql.withDefault(Gql.Int, null)
// @ts-expect-error The type does not allow null.
Gql.withDefault(Gql.nonNull(Gql.Int), null)
// @ts-expect-error The default is not a number.
Gql.withDefault(Gql.Int, "10")
// @ts-expect-error A default belongs to an argument, not to a type inside it.
Gql.list(Gql.withDefault(Gql.Int, 10))
// @ts-expect-error A list of an output type is not an input type.
Gql.field({ args: { users: Gql.list(UserType) }, output: Gql.String, resolve: () => Effect.succeed("") })
Gql.field({ output: Gql.nonNull(Gql.list(Gql.Int)), resolve: () => Effect.succeed([1, null]) })
// @ts-expect-error An item may not be null.
Gql.field({ output: Gql.nonNull(Gql.list(Gql.nonNull(Gql.Int))), resolve: () => Effect.succeed([1, null]) })
// @ts-expect-error Only declared arguments exist.
Gql.field({ args: { id: Gql.nonNull(Gql.ID) }, output: Gql.String, resolve: (_, { key }) => Effect.succeed(key) })
declare const symbol: unique symbol
// @ts-expect-error A symbol is not the name of an argument.
Gql.field({ args: { [symbol]: Gql.nonNull(Gql.ID) }, output: Gql.String, resolve: (_, args) => Effect.succeed(args[symbol]) })
// @ts-expect-error An object type is not an input type.
Gql.field({ args: { id: UserType }, output: Gql.String, resolve: () => Effect.succeed("") })

type Identified = { readonly id: Gql.InputOutputType<string> }
const trims = (_: unknown, { id }: Gql.DecodedArguments<Identified>) => Effect.succeed(id.trim())
accept<FieldOptions<unknown, Identified, string, never, never, never>>({ args: { id: Gql.nonNull(Gql.ID) }, output: Gql.nonNull(Gql.String), resolve: trims })
// @ts-expect-error The resolver expects an argument that is not declared.
accept<FieldOptions<unknown, Identified, string, never, never, never>>({ output: Gql.nonNull(Gql.String), resolve: trims })

// ---------------------------------------------------------------------------
// Enums and custom scalars
// ---------------------------------------------------------------------------

const Role = Gql.enum("Role", { ADMIN: "admin", GUEST: 0, OFF: false })
is<Gql.EnumType<"admin" | 0 | false>>()(Role, true)
Gql.field({ output: Role, resolve: () => Effect.succeed("admin" as const) })
// @ts-expect-error Resolvers return the value, and not its name.
Gql.field({ output: Role, resolve: () => Effect.succeed("ADMIN" as const) })
Gql.object("A", Schema.Struct({ role: Schema.Literals(["admin", 0]) }), { a: Gql.property("role", Gql.nonNull(Role)) })
// @ts-expect-error The enum has no value for every role of the domain.
Gql.object("A", Schema.Struct({ role: Schema.Literals(["admin", "owner"]) }), { a: Gql.property("role", Gql.nonNull(Role)) })
accept(Gql.enum("E", { A: 1 }))
declare const eitherValues: { readonly A: "a"; readonly B: 2 } | { readonly A: "a"; readonly C: false }
is<Gql.EnumType<"a" | 2 | false>>()(Gql.enum("Either", eitherValues), true)
// @ts-expect-error A value is a string, a number or a boolean.
accept(Gql.enum("E", { A: null }))

const Time = Gql.scalar("Time", { codec: Schema.DateTimeUtcFromString })
type Utc = typeof Schema.DateTimeUtcFromString.Type
is<Gql.ScalarType<Utc>>()(Time, true)
Gql.field({
  args: { at: Gql.nonNull(Time), role: Role, roles: Gql.withDefault(Gql.nonNull(Gql.list(Gql.nonNull(Role))), ["admin", 0]) },
  output: Time,
  resolve: (_, args) => {
    is<{ readonly at: Utc; readonly role?: "admin" | 0 | false | null; readonly roles: ReadonlyArray<"admin" | 0 | false> }>()(args, true)
    return Effect.succeed(args.at)
  }
})
// @ts-expect-error A resolver returns what the codec decodes to, and not what clients see.
Gql.field({ output: Time, resolve: () => Effect.succeed("2026-01-01T00:00:00Z") })
// @ts-expect-error The default is not a value of the enum.
Gql.withDefault(Role, "ADMIN")

accept(Gql.scalar("Big", { codec: Schema.BigIntFromString, literal: (literal) => literal.kind === "Int" ? literal.text : undefined }))
// @ts-expect-error The codec decodes a string.
accept(Gql.scalar("Big", { codec: Schema.BigIntFromString, literal: (literal) => literal.kind === "Int" ? 1 : undefined }))
// @ts-expect-error The codec does not encode to JSON.
accept(Gql.scalar("Big", { codec: Schema.BigInt }))
declare const freeCodec: Schema.Codec<string>
declare const auditedCodec: Schema.Codec<string, string, Audit>
accept(Gql.scalar("Text", { codec: freeCodec }))
// @ts-expect-error A codec may not need services.
accept(Gql.scalar("Text", { codec: auditedCodec }))

// ---------------------------------------------------------------------------
// Input objects
// ---------------------------------------------------------------------------

const By = Gql.oneOf("By", { id: Gql.ID, tags: Gql.list(Gql.nonNull(Gql.String)) })
is<Gql.InputObjectType<{ readonly id: string; readonly tags?: never } | { readonly tags: ReadonlyArray<string>; readonly id?: never }>>()(By, true)
const Filter = Gql.input("Filter", { by: By, name: Gql.String, first: Gql.withDefault(Gql.Int, 1), at: Gql.nonNull(Time) })
Gql.field({
  args: { filter: Gql.nonNull(Filter), more: Gql.withDefault(Gql.list(Gql.nonNull(By)), [{ id: "1" }]) },
  output: Gql.String,
  resolve: (_, args) => {
    is<{ readonly by?: Gql.DecodedOneOf<{ readonly id: typeof Gql.ID; readonly tags: Gql.NullableInputOutputType<ReadonlyArray<string>> }> | null; readonly name?: string | null; readonly first: number | null; readonly at: Utc }>()(args.filter, true)
    // @ts-expect-error The client may leave the field out.
    accept<string>(args.filter.name)
    const by = args.filter.by
    if (by?.id !== undefined) return Effect.succeed(by.id.trim())
    // The field that is given tells which one it is.
    return Effect.succeed(by?.tags.join(" ") ?? null)
  }
})
declare const eitherFields: { readonly a: typeof Gql.ID } | { readonly b: typeof Gql.Int }
is<Gql.InputObjectType<{ readonly a: string } | { readonly b: number }>>()(Gql.oneOf("Either", eitherFields), true)

declare const optionalFields: { readonly id: typeof Gql.ID; readonly email?: typeof Gql.Int }
is<Gql.InputObjectType<{ readonly id: string; readonly email?: never } | { readonly email: number; readonly id?: never }>>()(Gql.oneOf("Optional", optionalFields), true)
declare const anyFields: Readonly<Record<string, typeof Gql.ID>>
Gql.field({
  args: { by: Gql.nonNull(Gql.oneOf("Dynamic", anyFields)) },
  output: Gql.String,
  resolve: (_, { by }) => {
    // Without known names, the field that is given can be another one.
    is<{ readonly [name: string]: string | undefined }>()(by, true)
    return Effect.succeed(null)
  }
})

type Tree = { readonly value?: number | null; readonly children?: ReadonlyArray<Tree> | null }
const Tree: Gql.InputObjectType<Tree> = Gql.input("Tree", () => ({ value: Gql.Int, children: Gql.list(Gql.nonNull(Tree)) }))
// @ts-expect-error The value of the field is not text.
const WrongTree: Gql.InputObjectType<{ readonly value?: string | null }> = Gql.input("Tree", () => ({ value: Gql.Int }))
accept(WrongTree)

// @ts-expect-error A client can send a value that leaves out a required field, but a default cannot.
Gql.withDefault(Filter, { first: 1 })
// @ts-expect-error A default has one of the fields.
Gql.withDefault(By, { id: "1", tags: [] })
// @ts-expect-error An input object is not an output type.
Gql.field({ output: Filter, resolve: () => Effect.succeed(null) })
// @ts-expect-error A list of an input object is not an output type.
Gql.field({ output: Gql.list(Filter), resolve: () => Effect.succeed([]) })
// @ts-expect-error An object type is not an input type.
Gql.input("Wrong", { user: UserType })
// @ts-expect-error A field of a OneOf input object cannot be non-null.
Gql.oneOf("Wrong", { id: Gql.nonNull(Gql.ID) })
// @ts-expect-error A field of a OneOf input object has no default.
Gql.oneOf("Wrong", { id: Gql.withDefault(Gql.ID, "1") })

// ---------------------------------------------------------------------------
// Directives and annotations
// ---------------------------------------------------------------------------

const Owner = Gql.directive("owner", { args: { team: Gql.nonNull(Gql.String), level: Gql.withDefault(Gql.nonNull(Role), "admin"), at: Time }, locations: ["OBJECT", "FIELD_DEFINITION"] })
const Cached = Gql.directive("cached", { locations: ["FIELD", "ENUM"] })
is<Gql.DirectiveType<"FIELD" | "ENUM", {}>>()(Cached, true)
declare const time: Utc
Gql.apply(Owner, { team: "a", level: 0, at: time })
const owned = Gql.apply(Owner, { team: "a" })
is<Gql.AppliedDirective<"OBJECT" | "FIELD_DEFINITION">>()(owned, true)
Gql.apply(Cached)
Gql.apply(Cached, {})
// @ts-expect-error The directive has no arguments.
Gql.apply(Cached, 42)
// @ts-expect-error The directive has no arguments.
Gql.apply(Cached, { unknown: 1 })
// @ts-expect-error The directive needs a team.
Gql.apply(Owner)
// @ts-expect-error The directive needs a team.
Gql.apply(Owner, { level: "admin" })
// @ts-expect-error The team is text.
Gql.apply(Owner, { team: 1 })
// @ts-expect-error An argument has the value that resolvers use, and not its name.
Gql.apply(Owner, { team: "a", level: "ADMIN" })
// @ts-expect-error The directive has no such argument.
Gql.apply(Owner, { team: "a", other: 1 })
// @ts-expect-error The location does not exist.
Gql.directive("wrong", { locations: ["FIELDS"] })
// @ts-expect-error A directive is for at least something.
Gql.directive("wrong", {})
// @ts-expect-error An argument has an input type.
Gql.directive("wrong", { args: { user: UserType }, locations: ["FIELD"] })

const described = { description: "Text", appliedDirectives: [owned] }
const old = { deprecated: "Use another" }
Gql.object("A", User, { id: Gql.property("id", Gql.ID, { ...described, ...old }) }, described)
Gql.field({ ...described, ...old, output: Gql.Int, resolve: () => Effect.succeed(1) })
Gql.signature({ ...described, ...old, output: Gql.Int })
Gql.enum("E", { A: 1 }, { description: "Text", appliedDirectives: [Gql.apply(Cached)], values: { A: old } })
Gql.scalar("S", { codec: Schema.String, description: "Text", specifiedBy: "https://example.com" })
Gql.schema({ query: {}, description: "Text", directives: [Owner, Cached] })
is<Gql.DirectiveType<"FRAGMENT_SPREAD" | "INLINE_FRAGMENT">>()(Gql.defer, true)
is<Gql.DirectiveType<"FIELD">>()(Gql.stream, true)
Gql.schema({ query: {}, directives: [Gql.defer, Gql.stream, Owner] })
// @ts-expect-error The directive is for documents, and not for a part of the schema.
Gql.object("A", User, { id: Gql.property("id", Gql.ID) }, { appliedDirectives: [Gql.apply(Gql.defer)] })
// @ts-expect-error The directive is not for an interface.
Gql.interface("I", { a: Gql.signature({ output: Gql.Int }) }, { appliedDirectives: [owned] })
// @ts-expect-error The directive is not for a union.
Gql.union("U", [UserType], { appliedDirectives: [owned] })
// @ts-expect-error The directive is not for an object type.
Gql.object("A", User, { id: Gql.property("id", Gql.ID) }, { appliedDirectives: [Gql.apply(Cached)] })
// @ts-expect-error The directive is not for a schema.
Gql.schema({ query: {}, appliedDirectives: [owned] })
// @ts-expect-error The enum has no such value.
Gql.enum("E", { A: 1 }, { values: { B: old } })
// @ts-expect-error A type cannot be deprecated.
Gql.object("A", User, { id: Gql.property("id", Gql.ID) }, old)
// @ts-expect-error A type cannot be deprecated.
Gql.enum("E", { A: 1 }, old)

is<Gql.NullableArgumentType<string>>()(Gql.annotate(Gql.ID, old), true)
Gql.field({
  args: { a: Gql.annotate(Gql.nonNull(Gql.Int), { description: "Text" }), b: Gql.annotate(Gql.withDefault(Gql.Int, 1), old), c: Gql.annotate(Gql.Int, old) },
  output: Gql.Int,
  resolve: (_, args) => {
    is<{ readonly a: number; readonly b: number | null; readonly c?: number | null }>()(args, true)
    return Effect.succeed(args.a)
  }
})
Gql.oneOf("By", { id: Gql.annotate(Gql.ID, old) })
// @ts-expect-error A field of a OneOf input object cannot be non-null.
Gql.oneOf("By", { id: Gql.annotate(Gql.nonNull(Gql.ID), { description: "Text" }) })
// @ts-expect-error A field of a OneOf input object has no default.
Gql.oneOf("By", { id: Gql.annotate(Gql.withDefault(Gql.ID, "1"), old) })
// @ts-expect-error The directive is not for an argument or an input field.
Gql.annotate(Gql.ID, { appliedDirectives: [owned] })
// @ts-expect-error A description belongs to an argument, not to a type inside it.
Gql.list(Gql.annotate(Gql.Int, { description: "Text" }))
// @ts-expect-error The default goes inside.
Gql.withDefault(Gql.annotate(Gql.Int, { description: "Text" }), 1)
// @ts-expect-error An object type is not an input type.
Gql.annotate(UserType, { description: "Text" })

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const fails = Effect.fail(new NotFound({ id: "1" }))
Gql.field({ output: Gql.String, resolve: () => fails, errors: Gql.mask })
Gql.field({ output: Gql.String, resolve: () => fails, errors: ({ id }) => ({ message: id }) })
Gql.field({ output: Gql.String, resolve: () => fails, errors: () => ({ message: "No", code: "NOT_FOUND" }) })
Gql.field({ output: Gql.String, resolve: () => fails, errors: ({ id }) => ({ message: "No", code: id === "1" ? "FIRST" : undefined }) })
// @ts-expect-error A code is text.
Gql.field({ output: Gql.String, resolve: () => fails, errors: () => ({ message: "No", code: 404 }) })
// @ts-expect-error The code goes next to the message, and the response has nothing else.
Gql.field({ output: Gql.String, resolve: () => fails, errors: () => ({ message: "No", extensions: { code: "NOT_FOUND" } }) })
// @ts-expect-error Nothing says what clients learn about `NotFound`.
Gql.field({ output: Gql.String, resolve: () => fails })
// @ts-expect-error The policy handles another error.
Gql.field({ output: Gql.String, resolve: () => fails, errors: ({ by }: Denied) => ({ message: by }) })

accept(user)

// ---------------------------------------------------------------------------
// Options that a program passes on
// ---------------------------------------------------------------------------

declare const isSet: boolean
const absent = { description: undefined, appliedDirectives: undefined }
const nothing = { ...absent, deprecated: undefined }
const Absent = Gql.directive("absent", { ...nothing, args: undefined, repeatable: undefined, locations: ["OBJECT"] })
Gql.apply(Absent)
// @ts-expect-error The directive has no arguments.
Gql.apply(Absent, { anything: 1 })
is<Gql.ScalarType<string>>()(Gql.scalar("S", { ...absent, codec: Schema.String, specifiedBy: undefined, literal: undefined }), true)
is<Gql.EnumType<1>>()(Gql.enum("E", { A: 1 }, { ...absent, values: undefined }), true)
Gql.enum("E", { A: 1 }, { values: { A: undefined } })
Gql.annotate(Gql.Int, nothing)
Gql.input("I", { a: Gql.Int }, absent)
Gql.oneOf("O", { a: Gql.Int }, absent)
Gql.union("U", [UserType], absent)
// The option that is undefined adds nothing to what the compiler infers.
is<Gql.ObjectType<typeof User.Type, never, "Plain">>()(Gql.object("Plain", User, { id: Gql.property("id", Gql.ID) }, { ...absent, implements: undefined }), true)
const Bare = Gql.interface("N", { id: Gql.signature({ ...nothing, args: undefined, output: Gql.ID }) }, { ...absent, implements: undefined })
Gql.object("Plain", User, { id: Gql.property("id", Gql.ID) }, { implements: [Bare] })
// A type that only sometimes implements an interface does not surely have its name.
is<Gql.ObjectType<User, never, "Plain">>()(Gql.object("Plain", User, { id: Gql.property("id", Gql.ID) }, { implements: isSet ? [Bare] : undefined }), true)
const plain = Gql.field({ ...nothing, args: undefined, errors: undefined, output: Gql.Int, resolve: () => Effect.succeed(1) })
is<Gql.Field<unknown, never, Gql.FieldShape<number | null, {}>>>()(plain, true)
// @ts-expect-error No argument is declared.
Gql.field({ args: undefined, output: Gql.String, resolve: (_: unknown, { id }) => Effect.succeed(String(id)) })
Gql.field({ args: undefined, output: Gql.String, resolve: () => fails, errors: Gql.mask })
// @ts-expect-error No argument is declared.
Gql.subscription({ args: undefined, output: Gql.String, subscribe: ({ id }) => Effect.succeed(Stream.make(String(id))), resolve: Effect.succeed })
// An option that is only sometimes there still says which services it needs.
is<Gql.SchemaDefinition<Users>>()(Gql.schema({ query: { plain }, mutation: isSet ? { rename: Gql.field({ output: Gql.String, resolve: () => Effect.as(Users, "") }) } : undefined }), true)
Gql.field({ errors: isSet ? Gql.mask : undefined, output: Gql.Int, resolve: () => Effect.succeed(1) })
// An interface whose argument is only sometimes there needs it in each type, because `compile` may ask for it.
const Chosen = Gql.interface("C", { id: Gql.signature({ args: isSet ? { by: Gql.nonNull(Gql.ID) } : undefined, output: Gql.ID }) })
Gql.object("Plain", User, { id: Gql.field({ args: { by: Gql.nonNull(Gql.ID) }, output: Gql.ID, resolve: ({ id }) => Effect.succeed(id) }) }, { implements: [Chosen] })
// @ts-expect-error The argument is missing.
Gql.object("Plain", User, { id: Gql.property("id", Gql.ID) }, { implements: [Chosen] })
// @ts-expect-error A resolver that can fail still needs a policy.
Gql.field({ errors: undefined, output: Gql.String, resolve: () => fails })
const events = Gql.subscription({ ...nothing, args: undefined, errors: undefined, output: Gql.Int, subscribe: () => Effect.succeed(Stream.make(1)), resolve: Effect.succeed })
is<Gql.SubscriptionField<never, never>>()(events, true)
is<Gql.SchemaDefinition<never>>()(Gql.schema({ ...absent, query: { plain }, mutation: undefined, subscription: undefined, types: undefined, directives: undefined }), true)

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

declare const needsUsers: Gql.CompiledSchema<Users>
declare const prepared: Gql.PreparedOperation
// The services of the resolvers stay, and there is no error to handle.
is<Effect.Effect<Gql.ExecutionResult, never, Users>>()(Gql.execute(needsUsers, { document: "{ a }" }), true)
is<Effect.Effect<Gql.ExecutionResult, never, Users>>()(Gql.execute(needsUsers, { operation: prepared, variables: { a: 1 } }), true)
is<Effect.Effect<Gql.PreparedOperation, Gql.InvalidRequestError>>()(Gql.prepare(needsUsers, { document: "{ a }", operationName: "A" }), true)
accept<Gql.Request>({ document: "{ a }", operation: undefined, operationName: null, variables: undefined })
accept<Gql.Request>({ operation: prepared, document: undefined, operationName: undefined, variables: undefined })
// @ts-expect-error A prepared operation is one operation already, so there is no name to choose.
accept<Gql.Request>({ operation: prepared, operationName: "A" })
// @ts-expect-error Only `prepare` makes an operation.
accept<Gql.Request>({ operation: {} })
// @ts-expect-error A type alone is no operation.
accept<Gql.Request>({ operation: { type: "query" } })
is<"query" | "mutation" | "subscription">()(prepared.type, true)
// @ts-expect-error The type of an operation does not change.
prepared.type = "query"
is<string | undefined>()(prepared.name, true)
// @ts-expect-error An operation can be without a name.
accept<string>(prepared.name)
accept<Gql.CompileOptions>({ introspection: false })
// @ts-expect-error The text "false" is not false.
accept<Gql.CompileOptions>({ introspection: "false" })
// @ts-expect-error The document is in an object, as for `execute`.
Gql.prepare(needsUsers, "{ a }")
// @ts-expect-error Variables are for `execute`, because `prepare` does not read them.
Gql.prepare(needsUsers, { document: "{ a }", variables: {} })
Gql.prepare(needsUsers, { document: "{ a }", operationName: undefined })
// @ts-expect-error A schema has to be compiled first.
Gql.execute(Gql.schema({ query: {} }), { document: "{ a }" })

/** What `subscribe` gives: an answer that says why nothing starts, or the results. */
type Subscribed<E, R> = Result.Result<Stream.Stream<Gql.ExecutionResult, Gql.SubscriptionError | E, R>, Gql.ExecutionResult>
declare const topics: Gql.CompiledSchema<Topics | Users>
// Without a layer, the application provides all services, both to start and while the stream runs.
is<Effect.Effect<Subscribed<never, Topics | Users>, never, Topics | Users | Scope.Scope>>()(Gql.subscribe(topics, { document: "subscription { a }" }), true)
is<Effect.Effect<Subscribed<never, Topics | Users>, never, Topics | Users | Scope.Scope>>()(Gql.subscribe(topics, { operation: prepared }, { timeout: "1 second" }), true)
// A layer takes away what it gives, and adds its own error and what it needs, also for the events.
declare const users: Layer.Layer<Users, Denied, Audit>
is<Effect.Effect<Subscribed<Denied, Topics | Audit>, Denied, Topics | Audit | Scope.Scope>>()(Gql.subscribe(topics, { document: "subscription { a }" }, { services: users }), true)
is<Effect.Effect<Subscribed<never, never>, never, Scope.Scope>>()(Gql.subscribe(topics, { document: "subscription { a }" }, { services: Layer.merge(Layer.succeed(Topics, { names: Stream.empty }), Layer.succeed(Users, { find: () => Effect.succeed(null) })) }), true)
// @ts-expect-error A layer that gives something else leaves `Users` to the application.
accept<Effect.Effect<unknown, never, Topics | Scope.Scope>>(Gql.subscribe(topics, { document: "subscription { a }" }, { services: Layer.succeed(Audit, { note: Effect.succeed("") }) }))
// @ts-expect-error The stream can fail, because its source can.
accept<(subscribed: Subscribed<never, never>) => Result.Result<Stream.Stream<Gql.ExecutionResult>, Gql.ExecutionResult>>((subscribed) => subscribed)
// @ts-expect-error A schema has to be compiled first.
Gql.subscribe(Gql.schema({ query: {} }), { document: "subscription { a }" })
declare const failure: Gql.SubscriptionError
is<ReadonlyArray<{ readonly message: string; readonly locations?: ReadonlyArray<Gql.Location>; readonly extensions?: { readonly code: string } }>>()(failure.errors, true)

declare const result: Gql.ExecutionResult
// A request that did not run has no `data`, which differs from `null`.
is<Gql.ResponseMap | null | undefined>()(result.data, true)
is<Effect.Effect<Gql.CompiledSchema<never>, Gql.InvalidSchemaError>>()(Gql.compile(Gql.schema({ query: {} }), { concurrency: 1, limits: { depth: 2 } }), true)
// @ts-expect-error A limit is a number.
Gql.compile(Gql.schema({ query: {} }), { limits: { depth: "2" } })
