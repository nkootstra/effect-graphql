import { Context, Effect, Schema } from "effect"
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
is<Gql.ObjectType<User, Audit>>()(UserType, true)
is<Gql.NullableType<ReadonlyArray<User>, Audit>>()(Gql.list(Gql.nonNull(UserType)), true)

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
is<Gql.Field<unknown, Users | Audit>>()(userField, true)

// A stub needs no services.
const stub = Gql.field({
  output: Gql.String,
  resolve: () => {
    throw new Error("Not written yet")
  }
})
is<Gql.Field<unknown>>()(stub, true)

const api = Gql.schema({ query: { user: userField, version: Gql.field({ output: Gql.String, resolve: () => Effect.succeed("1") }) } })
is<Gql.SchemaDefinition<Users | Audit>>()(api, true)
is<Effect.Effect<Gql.CompiledSchema<Users | Audit>, Gql.InvalidSchemaError>>()(Gql.compile(api), true)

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
is<Gql.ObjectType<User, Audit>>()(Gql.object("Either", User, either), true)
is<Gql.ObjectType<User, Audit>>()(Gql.object("Either", User, () => either), true)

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
accept<Gql.FieldOptions<unknown, Identified, string, never, never, never>>({ args: { id: Gql.nonNull(Gql.ID) }, output: Gql.nonNull(Gql.String), resolve: trims })
// @ts-expect-error The resolver expects an argument that is not declared.
accept<Gql.FieldOptions<unknown, Identified, string, never, never, never>>({ output: Gql.nonNull(Gql.String), resolve: trims })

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
// Errors
// ---------------------------------------------------------------------------

const fails = Effect.fail(new NotFound({ id: "1" }))
Gql.field({ output: Gql.String, resolve: () => fails, errors: Gql.mask })
Gql.field({ output: Gql.String, resolve: () => fails, errors: ({ id }) => ({ message: id }) })
// @ts-expect-error Nothing says what clients learn about `NotFound`.
Gql.field({ output: Gql.String, resolve: () => fails })
// @ts-expect-error The policy handles another error.
Gql.field({ output: Gql.String, resolve: () => fails, errors: ({ by }: Denied) => ({ message: by }) })

accept(user)

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

declare const needsUsers: Gql.CompiledSchema<Users>
declare const prepared: Gql.PreparedOperation
// The services of the resolvers stay, and there is no error to handle.
is<Effect.Effect<Gql.ExecutionResult, never, Users>>()(Gql.execute(needsUsers, { document: "{ a }" }), true)
is<Effect.Effect<Gql.ExecutionResult, never, Users>>()(Gql.execute(needsUsers, { operation: prepared, variables: { a: 1 } }), true)
is<Effect.Effect<Gql.PreparedOperation, Gql.InvalidRequestError>>()(Gql.prepare(needsUsers, "{ a }", "A"), true)
accept<Gql.Request>({ document: "{ a }", operationName: null, variables: undefined })
// @ts-expect-error A prepared operation is one operation already, so there is no name to choose.
accept<Gql.Request>({ operation: prepared, operationName: "A" })
// @ts-expect-error Only `prepare` makes an operation.
accept<Gql.Request>({ operation: {} })
// @ts-expect-error A schema has to be compiled first.
Gql.execute(Gql.schema({ query: {} }), { document: "{ a }" })
declare const result: Gql.ExecutionResult
// A request that did not run has no `data`, which differs from `null`.
is<Gql.ResponseMap | null | undefined>()(result.data, true)
is<Effect.Effect<Gql.CompiledSchema<never>, Gql.InvalidSchemaError>>()(Gql.compile(Gql.schema({ query: {} }), { concurrency: 1, limits: { depth: 2 } }), true)
// @ts-expect-error A limit is a number.
Gql.compile(Gql.schema({ query: {} }), { limits: { depth: "2" } })
