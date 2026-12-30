import { typeName } from "./coercion.ts"
import { builtInDirectives } from "./directives.ts"
import type { OperationType } from "./language/ast.ts"
import { type AnnotationsPlan, type ArgumentPlan, type DirectivePlan, type NamedPlan, rootNames, type SchemaPlan, type SignaturePlan } from "./registry.ts"
import { builtInScalars } from "./scalars.ts"

interface Annotated {
  readonly annotations?: AnnotationsPlan
}

/** Escapes what a string of the GraphQL language cannot contain. JSON has the same escapes. */
const quote = (text: string): string => JSON.stringify(text)

const isBlank = (line = ""): boolean => /^[\t ]*$/.test(line)

/**
 * Whether a block string gives the same text back. It loses empty lines around
 * the text, an indentation that all lines share, and the difference between line
 * ends. Other control characters would be invisible in it.
 */
const fitsBlock = (text: string): boolean => {
  const lines = text.split("\n")
  return lines.length > 1
    // oxlint-disable-next-line no-control-regex
    && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)
    && !isBlank(lines[0]) && !isBlank(lines.at(-1))
    && lines.some((line) => /^[^\t ]/.test(line))
}

const describe = ({ annotations }: Annotated, indent = ""): string => {
  const description = annotations?.description
  if (description === undefined) return ""
  if (!fitsBlock(description)) return `${indent}${quote(description)}\n`
  const lines = ["\"\"\"", ...description.replaceAll("\"\"\"", "\\\"\"\"").split("\n"), "\"\"\""]
  return lines.map((line) => line === "" ? "\n" : `${indent}${line}\n`).join("")
}

/** The directives behind a part of the schema: those of the language that its options declare, and those of the application. */
const directivesOf = ({ annotations }: Annotated, builtIn = ""): string => [
  builtIn,
  annotations?.deprecated === undefined ? "" : ` @deprecated(reason: ${quote(annotations.deprecated)})`,
  ...(annotations?.applied ?? []).map(({ args, name }) =>
    ` @${name}${args.size === 0 ? "" : `(${[...args].map(([arg, text]) => `${arg}: ${text}`).join(", ")})`}`)
].join("")

const printArgument = ([name, plan]: readonly [string, ArgumentPlan]): string =>
  `${name}: ${typeName(plan.type)}${plan.defaultInput === undefined ? "" : ` = ${plan.defaultInput.text}`}${directivesOf(plan)}`

/** On one line, unless one of them has a description. */
const printArguments = (args: ReadonlyMap<string, ArgumentPlan>, indent = ""): string => {
  if (args.size === 0) return ""
  const inner = `${indent}  `
  return [...args.values()].every(({ annotations }) => annotations?.description === undefined)
    ? `(${[...args].map(printArgument).join(", ")})`
    : `(\n${[...args].map((arg) => `${describe(arg[1], inner)}${inner}${printArgument(arg)}\n`).join("")}${indent})`
}

const block = (lines: ReadonlyArray<string>): string => ` {\n${lines.join("")}}`
const printFields = (fields: ReadonlyMap<string, SignaturePlan<unknown>>): string =>
  block([...fields].map(([name, plan]) =>
    `${describe(plan, "  ")}  ${name}${printArguments(plan.args, "  ")}: ${typeName(plan.output)}${directivesOf(plan)}\n`))

const printType = (type: NamedPlan<unknown>): string => {
  const { name } = type
  switch (type.kind) {
    case "Scalar": {
      const { specifiedBy } = type.definition
      return `scalar ${name}${directivesOf(type, specifiedBy === undefined ? "" : ` @specifiedBy(url: ${quote(specifiedBy)})`)}`
    }
    case "Enum":
      return `enum ${name}${directivesOf(type)}${block(type.definition.values.map(([value]) => {
        const annotations = type.valueAnnotations.get(value)
        const annotated = annotations === undefined ? {} : { annotations }
        return `${describe(annotated, "  ")}  ${value}${directivesOf(annotated)}\n`
      }))}`
    case "InputObject":
      return `input ${name}${directivesOf(type, type.isOneOf ? " @oneOf" : "")}${block([...type.fields].map((field) => `${describe(field[1], "  ")}  ${printArgument(field)}\n`))}`
    case "Union":
      return `union ${name}${directivesOf(type)} = ${[...type.possible].join(" | ")}`
    case "Object":
    case "Interface":
      return `${type.kind === "Object" ? "type" : "interface"} ${name}${type.interfaces.length === 0 ? "" : ` implements ${type.interfaces.join(" & ")}`}${directivesOf(type)}${printFields(type.fields)}`
  }
}

const printDirective = (directive: DirectivePlan): string =>
  `directive @${directive.name}${printArguments(directive.args)}${directivesOf(directive)}${directive.isRepeatable ? " repeatable" : ""} on ${directive.locations.join(" | ")}`

/** Without them, an ordinary type with the name of a root type would be taken for the type that such an operation starts with. */
const needsRoots = ({ annotations, operations, types }: SchemaPlan<unknown>): boolean =>
  annotations !== undefined || Object.entries(rootNames).some(([operation, name]) => types.has(name) && !operations.has(operation as OperationType))

/**
 * Writes the schema in the GraphQL language, in the order in
 * which the compilation finds its parts.
 * What every service has is left out: the built-in scalars and directives, and
 * the types of introspection.
 */
export const printSchema = (plan: SchemaPlan<unknown>): string => [
  ...needsRoots(plan) ? [`${describe(plan)}schema${directivesOf(plan)} {\n${[...plan.operations].map((operation) => `  ${operation}: ${rootNames[operation]}\n`).join("")}}`] : [],
  ...[...plan.directives.values()].filter(({ name }) => !builtInDirectives.has(name)).map((directive) => `${describe(directive)}${printDirective(directive)}`),
  ...[...plan.types.values()].filter(({ name }) => !builtInScalars.has(name) && !name.startsWith("__")).map((type) => `${describe(type)}${printType(type)}`)
].map((part) => `${part}\n`).join("\n")
