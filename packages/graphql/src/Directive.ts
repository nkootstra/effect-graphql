import type { Types } from "effect"
import type { Arguments, DefaultedKeys, RequiredKeys, ValueOfArgument } from "./Field.ts"
import { type Annotations as AnnotationsDefinition, type AppliedDefinition, type ArgumentDefinition, definition, type DirectiveDefinition, type directiveArguments, type locations } from "./internal/definition.ts"
import { declaredIn } from "./internal/record.ts"

/** The places in a document where a directive can be. */
export type ExecutableLocation = "QUERY" | "MUTATION" | "SUBSCRIPTION" | "FIELD" | "FRAGMENT_DEFINITION" | "FRAGMENT_SPREAD" | "INLINE_FRAGMENT" | "VARIABLE_DEFINITION"

/** The parts of a schema where a directive can be. */
export type SchemaLocation =
  | "SCHEMA" | "SCALAR" | "OBJECT" | "FIELD_DEFINITION" | "ARGUMENT_DEFINITION" | "INTERFACE" | "UNION" | "ENUM" | "ENUM_VALUE"
  | "INPUT_OBJECT" | "INPUT_FIELD_DEFINITION" | "DIRECTIVE_DEFINITION"

/** A directive that can be at `Locations` and takes `Args`. */
export interface DirectiveType<in Locations extends ExecutableLocation | SchemaLocation, out Args = unknown> {
  readonly [locations]?: (location: Locations) => void
  readonly [directiveArguments]?: Args
  readonly [definition]: DirectiveDefinition
}

/** A directive with its arguments, for a part of the schema at `Location`. */
export interface AppliedDirective<in Location extends ExecutableLocation | SchemaLocation> {
  readonly [locations]?: (location: Location) => void
  readonly [definition]: AppliedDefinition
}

/** What a schema says about one of its parts, for clients and tools. */
export interface Annotations<Location extends SchemaLocation> {
  /** Markdown, for the people who use the schema. */
  readonly description?: string | undefined
  /** Directives of your own. `toSDL` writes them, and introspection has no field for them. */
  readonly appliedDirectives?: ReadonlyArray<AppliedDirective<Location>> | undefined
}

/** The same for a part that can be deprecated. */
export interface DeprecableAnnotations<Location extends SchemaLocation> extends Annotations<Location> {
  /** Why it is deprecated, and what to use instead. */
  readonly deprecated?: string | undefined
}

export interface DirectiveOptions<Args extends Arguments, Location extends ExecutableLocation | SchemaLocation> extends DeprecableAnnotations<"DIRECTIVE_DEFINITION"> {
  readonly args?: Args | undefined
  readonly locations: ReadonlyArray<Location>
  /** Whether one place can have it more than once. */
  readonly repeatable?: boolean | undefined
}

/** With these, an option `args` that is undefined means that there are none. TypeScript would infer that there can be any. */
type WithoutArguments<Location extends ExecutableLocation | SchemaLocation> = DirectiveOptions<{}, Location> & { readonly args?: undefined }

/** Reads the options that annotate a part of the schema. */
export const annotationsOf = (
  { appliedDirectives = [], deprecated, description }: { readonly description?: string | undefined; readonly deprecated?: string | undefined; readonly appliedDirectives?: ReadonlyArray<{ readonly [definition]: AppliedDefinition }> | undefined } = {}
): { readonly annotations?: AnnotationsDefinition } =>
  description === undefined && deprecated === undefined && appliedDirectives.length === 0 ? {} : {
    annotations: {
      ...(description === undefined ? {} : { description }),
      ...(deprecated === undefined ? {} : { deprecated }),
      applied: appliedDirectives.map((applied) => applied?.[definition])
    }
  }

export function directive<const Location extends ExecutableLocation | SchemaLocation>(
  name: string,
  options: WithoutArguments<Location> | (() => WithoutArguments<Location>)
): DirectiveType<Location, {}>
/**
 * A directive of your own. The library checks where it is used and with which
 * arguments, and does nothing else with it. An argument that a variable makes
 * wrong is an error of the field that has the directive, of the object around
 * its fragment, or of the whole operation.
 *
 * Pass a function that returns the options to refer to something that is
 * declared later. A directive cannot refer to itself.
 */
export function directive<const Location extends ExecutableLocation | SchemaLocation, Args extends Arguments = {}>(
  name: string,
  options: DirectiveOptions<Args, Location> | (() => DirectiveOptions<Args, Location>)
): DirectiveType<Location, Args>
export function directive<Location extends ExecutableLocation | SchemaLocation, Args extends Arguments>(
  name: string,
  options: DirectiveOptions<Args, Location> | (() => DirectiveOptions<Args, Location>)
): DirectiveType<Location, Args> {
  return {
    [definition]: {
      kind: "Directive",
      name,
      read: () => {
        const read = typeof options === "function" ? options() : options
        return {
          args: new Map(declaredIn<ArgumentDefinition>(read.args ?? {})),
          // Compilation checks and keeps this copy.
          locations: [...read.locations ?? []],
          isRepeatable: read.repeatable === true,
          annotations: annotationsOf(read).annotations ?? { applied: [] }
        }
      }
    }
  }
}

/** The arguments of a directive as a resolver would receive them, except that those with a default can be left out. */
export type DirectiveArguments<Args> = Types.Simplify<
  & { readonly [K in Exclude<RequiredKeys<Args>, DefaultedKeys<Args>>]: ValueOfArgument<Args[K]> }
  & { readonly [K in Exclude<keyof Args, Exclude<RequiredKeys<Args>, DefaultedKeys<Args>>>]?: ValueOfArgument<Args[K]> }
>

/** Uses a directive on a part of the schema. Compilation copies and checks the arguments. */
export const apply = <Location extends ExecutableLocation | SchemaLocation, Args>(
  type: DirectiveType<Location, Args>,
  ...[args]: [keyof Args] extends [never] ? [args?: Readonly<Record<string, never>>] : {} extends DirectiveArguments<Args> ? [args?: DirectiveArguments<Args>] : [args: DirectiveArguments<Args>]
): AppliedDirective<Location> => ({ [definition]: { directive: type?.[definition], args: args ?? {} } })
