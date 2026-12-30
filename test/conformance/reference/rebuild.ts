/**
 * A client that knows a schema only from what a service says about it. It builds
 * the schema with GraphQL.js, in a process of its own, and prints it with sorted
 * names, so that two of them can be compared.
 *
 * Usage: rebuild.ts < sources.json, where each source has the result of the
 * introspection query, or the text of a schema.
 */
import { readFileSync } from "node:fs"
import * as graphql from "graphql"
import type { Rebuilt, SchemaSource } from "../engines.ts"

const build = (source: SchemaSource): graphql.GraphQLSchema =>
  "text" in source ? graphql.buildSchema(source.text) : graphql.buildClientSchema(source.introspected as unknown as graphql.IntrospectionQuery)

const rebuilt: Rebuilt = {
  query: graphql.getIntrospectionQuery({
    descriptions: true,
    directiveIsRepeatable: true,
    experimentalDirectiveDeprecation: true,
    inputValueDeprecation: true,
    oneOf: true,
    schemaDescription: true,
    specifiedByUrl: true
  }),
  schemas: (JSON.parse(readFileSync(0, "utf8")) as ReadonlyArray<SchemaSource>).map((source) => {
    const schema = build(source)
    graphql.assertValidSchema(schema)
    return graphql.printSchema(graphql.lexicographicSortSchema(schema))
  })
}
console.log(JSON.stringify(rebuilt))
