import type { DirectiveType } from "./Directive.ts"
import { definition } from "./internal/definition.ts"
import * as directives from "./internal/directives.ts"

/**
 * `@defer`, with which a client allows the fields of a fragment to come later
 * than the rest of the response. Clients can use it when `directives` of
 * `schema` has it.
 *
 * The library does not send parts of a response yet: `execute` gives one
 * complete result, which the proposal allows.
 *
 * It is not in the GraphQL specification yet, and can change in a minor version
 * with [the proposal](https://github.com/graphql/graphql-spec/pull/1110).
 *
 * @experimental
 */
export const defer: DirectiveType<"FRAGMENT_SPREAD" | "INLINE_FRAGMENT"> = { [definition]: directives.defer }

/**
 * `@stream`, with which a client allows the items of a list to come later than
 * the rest of the response. Clients can use it when `directives` of `schema`
 * has it.
 *
 * The library does not send parts of a response yet: `execute` gives one
 * complete result, which the proposal allows.
 *
 * It is not in the GraphQL specification yet, and can change in a minor version
 * with [the proposal](https://github.com/graphql/graphql-spec/pull/1110).
 *
 * @experimental
 */
export const stream: DirectiveType<"FIELD"> = { [definition]: directives.stream }
