import { spawnSync } from "node:child_process"
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { readBlocks } from "../docs/blocks.ts"
import { printsText } from "../docs/check.ts"

export interface ConsumerVersions {
  readonly effect: string
  readonly typescript: string
}

/** The public surface a release must have. Change it in the pull request that changes the surface. */
const names = [
  "Boolean", "Float", "ID", "Int", "InvalidCoordinateError", "InvalidRequestError", "InvalidSchemaError", "String", "SubscriptionError", "annotate", "apply", "as", "compile", "defer", "directive", "enum", "execute", "executeIncrementally", "field", "input", "interface", "list", "loader", "mask", "nonNull", "object", "oneOf", "prepare", "property", "resolveCoordinate", "scalar", "schema", "signature", "stream", "subscribe", "subscription", "toSDL", "union", "withDefault"
]

const program = `import * as Gql from "@nkootstra/effect-graphql"
import { enum as enumType } from "@nkootstra/effect-graphql"
import * as GqlHttp from "@nkootstra/effect-graphql/http"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpRouter } from "effect/http"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

const User = Schema.Struct({ id: Schema.String, name: Schema.String })
class NotAllowed extends Schema.TaggedError<NotAllowed>()("NotAllowed", {}) {}
class Users extends Context.Service<Users, {
  readonly find: (id: string) => Effect.Effect<typeof User.Type | null, NotAllowed>
}>()("Users") {}

const UserType = Gql.object("User", User, {
  id: Gql.property("id", Gql.nonNull(Gql.ID)),
  shout: Gql.field({ output: Gql.nonNull(Gql.String), resolve: (user) => Effect.succeed(user.name.toUpperCase()) })
})
const Role = enumType("Role", { ADMIN: "admin", GUEST: 0 })
const Uuid = Gql.scalar("Uuid", { codec: Schema.String })
const hasValues: Equal<typeof Role, Gql.EnumType<"admin" | 0>> = true
const Filter = Gql.input("Filter", { role: Role, first: Gql.withDefault(Gql.nonNull(Gql.Int), 10), by: Gql.oneOf("By", { id: Gql.ID, uuid: Uuid }) })
const decodes: Equal<typeof Filter, Gql.InputObjectType<{
  readonly role?: "admin" | 0 | null
  readonly first: number
  readonly by?: { readonly id: string; readonly uuid?: never } | { readonly uuid: string; readonly id?: never } | null
}>> = true
const user = Gql.field({
  args: { filter: Filter, role: Role, uuid: Uuid, id: Gql.nonNull(Gql.ID), tags: Gql.list(Gql.Int), limit: Gql.withDefault(Gql.Float, 0.5), strict: Gql.withDefault(Gql.Boolean, null) },
  output: UserType,
  resolve: (_, { id }) => Users.use((users) => users.find(id)),
  errors: (error) => ({ message: error._tag })
})
const api = Gql.schema({ query: { user } })
const needsUsers: Equal<typeof api, Gql.SchemaDefinition<Users>> = true
const route = GqlHttp.route(api, { path: "/graphql", services: Layer.succeed(Users, { find: (id) => Effect.succeed({ id, name: "Ada" }) }) })
const servesUsers: Equal<typeof route, Layer.Layer<never, Gql.InvalidSchemaError, HttpRouter.HttpRouter>> = true
const { handler } = HttpRouter.toWebHandler(route, { disableLogger: true })
const answer = await handler(new Request("http://localhost/graphql?query=" + encodeURIComponent("{ user(id: 1) { shout } }")))
const wrong = Gql.schema({ query: { user: Gql.field({ output: Gql.object("Empty", User, {}), resolve: () => Effect.succeed(null) }) } })

const refused = (specifier: string) =>
  import(specifier).then(
    () => "loaded",
    (error: { readonly code?: string }) => error.code ?? "unknown"
  )

// A variable, so that the compiler does not need \`resolveJsonModule\`.
const metadata: string = "@nkootstra/effect-graphql/package.json"
const declaresOnlyListedNames: Equal<keyof typeof Gql, ${names.map((name) => JSON.stringify(name)).join(" | ")}> = true
const outcome = {
  declaresOnlyListedNames,
  names: Object.keys(Gql).toSorted(),
  needsUsers,
  hasValues,
  compiles: Effect.runSync(Effect.as(Gql.compile(api), true)),
  problem: Effect.runSync(Effect.flip(Gql.compile(wrong))).message,
  metadata: (await import(metadata, { with: { type: "json" } })).default.name,
  servesUsers,
  http: [Object.keys(GqlHttp), answer.status, await answer.json()],
  deep: await refused("@nkootstra/effect-graphql/dist/index.js"),
  graphql: await refused("graphql")
}
console.log(JSON.stringify(outcome))
`

/** Functions that a library of types can export. The compiler has to write their types with names that the package exports. */
const helpers = `import * as Gql from "@nkootstra/effect-graphql"
import { Schema } from "effect"

type Members = ReadonlyArray<Gql.ObjectType<never, unknown>>
type Fields<A> = Readonly<Record<string, Gql.Field<A, unknown>>>

export const withTypes = <const T extends Members>(types: T) => Gql.schema({ query: {}, types })
export const withRoots = <F extends Fields<unknown>, S extends Readonly<Record<string, Gql.SubscriptionField<unknown>>>>(query: F, subscription: S) => Gql.schema({ query, subscription })
export const entity = <A, F extends Fields<A>, const Name extends string>(name: Name, domain: Schema.Schema<A>, fields: F) => Gql.object(name, domain, fields)
export const anyOf = <const Name extends string, const M extends Members>(name: Name, members: M) => Gql.union(name, members)
`

const expected = {
  declaresOnlyListedNames: true,
  names,
  needsUsers: true,
  hasValues: true,
  compiles: true,
  problem: "Empty: has no fields",
  metadata: "@nkootstra/effect-graphql",
  servesUsers: true,
  http: [["route"], 200, { data: { user: { shout: "ADA" } } }],
  deep: "ERR_PACKAGE_PATH_NOT_EXPORTED",
  graphql: "ERR_MODULE_NOT_FOUND"
}

/** The first program in the README of the archive, and the output that the README promises. */
const readmeExample = (tarball: string): { readonly schema: string; readonly program: string; readonly output: string } => {
  const { status, stdout, stderr } = spawnSync("tar", ["-xzOf", tarball, "package/README.md"], { encoding: "utf8" })
  if (status !== 0) throw new Error(`The README cannot be read from ${tarball}\n${stderr}`)
  const blocks = readBlocks(stdout)
  const schema = blocks.find(({ file }) => file === "schema.ts")
  const main = blocks.find(({ file }) => file === "main.ts")
  const output = blocks.find(({ introduction, previous }) => previous !== undefined && previous === main && introduction === printsText)
  if (schema === undefined || main === undefined || output === undefined) throw new Error("The README has no program with its output")
  return { schema: schema.text, program: main.text, output: output.text }
}

/**
 * Installs the archive with Effect as its only peer in a new project outside
 * the workspace, compiles a strict program against it and runs the result.
 */
export const checkConsumer = (tarball: string, versions: ConsumerVersions): void => {
  const example = readmeExample(tarball)
  const directory = mkdtempSync(join(tmpdir(), "effect-graphql-consumer-"))
  const run = (command: string, args: ReadonlyArray<string>): string => {
    const { status, stdout, stderr, error } = spawnSync(command, args, { cwd: directory, encoding: "utf8" })
    if (error !== undefined) throw error
    if (status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${status}\n${stdout}${stderr}`)
    return stdout
  }
  try {
    copyFileSync(tarball, join(directory, basename(tarball)))
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "consumer",
      private: true,
      type: "module",
      dependencies: { "@nkootstra/effect-graphql": `file:./${basename(tarball)}`, effect: versions.effect },
      devDependencies: { typescript: versions.typescript }
    }))
    writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        target: "ES2023",
        lib: ["ES2023", "DOM"],
        types: [],
        strict: true,
        exactOptionalPropertyTypes: true,
        declaration: true,
        rewriteRelativeImportExtensions: true,
        outDir: "out"
      },
      files: ["main.ts", "helpers.ts", "schema.ts", "readme.ts"]
    }))
    writeFileSync(join(directory, "main.ts"), program)
    writeFileSync(join(directory, "helpers.ts"), helpers)
    writeFileSync(join(directory, "schema.ts"), example.schema)
    writeFileSync(join(directory, "readme.ts"), example.program)

    run("npm", ["install", "--engine-strict", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"])
    const lock = JSON.parse(readFileSync(join(directory, "package-lock.json"), "utf8")) as {
      readonly packages: Readonly<Record<string, { readonly dev?: boolean }>>
    }
    const installed = Object.entries(lock.packages)
      .filter(([path, { dev }]) => path !== "" && dev !== true)
      .map(([path]) => path)
      .toSorted()
    assertEqual("installed packages", installed, ["node_modules/@nkootstra/effect-graphql", "node_modules/effect"])
    run(join(directory, "node_modules/.bin/tsc"), ["-p", "."])
    assertEqual("program output", JSON.parse(run(process.execPath, ["out/main.js"])), expected)
    assertEqual("output of the README program", run(process.execPath, ["out/readme.js"]), example.output)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const assertEqual = (what: string, actual: unknown, wanted: unknown): void => {
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`Unexpected ${what}\n  actual:   ${JSON.stringify(actual)}\n  expected: ${JSON.stringify(wanted)}`)
  }
}
