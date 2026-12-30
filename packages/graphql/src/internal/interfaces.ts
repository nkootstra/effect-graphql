import { typeName } from "./coercion.ts"
import type { InputDefinition, OutputDefinition } from "./definition.ts"
import { type InterfacePlan, namedType, type ObjectPlan, type Registry, type SignaturePlan } from "./registry.ts"

/** Whether every value of `type` is also one of `expected`. */
const isSubtype = <R>(own: OutputDefinition<R>, promised: OutputDefinition<R>, types: Registry<R>): boolean => {
  let [type, expected] = [own, promised]
  // Lists can contain each other deeper than calls can be.
  while (type.kind === "NonNull" || type.kind === "List" || expected.kind === "NonNull" || expected.kind === "List") {
    if (type.kind === "NonNull") [type, expected] = [type.inner, expected.kind === "NonNull" ? expected.inner : expected]
    else if (type.kind === "List" && expected.kind === "List") [type, expected] = [type.item, expected.item]
    else return false
  }
  if (type.name === expected.name) return true
  const [plan, other] = [types.get(type.name), types.get(expected.name)]
  if (other?.kind === "Union") return plan?.kind === "Object" && other.possible.has(plan.name)
  return (plan?.kind === "Object" || plan?.kind === "Interface") && plan.interfaces.includes(expected.name)
}

/** Checks that a type has what its interfaces promise. */
export const checkInterfaces = <R>(
  type: ObjectPlan<R> | InterfacePlan<R>,
  types: Registry<R>,
  report: (path: string, message: string) => void
) => {
  // That a type has no fields is reported already.
  if (type.fields.size === 0) return
  const all = new Set(type.interfaces)
  const seen = new Set<string>()
  for (const name of type.interfaces) {
    if (seen.has(name)) {
      report(type.name, `implements ${JSON.stringify(name)} more than once`)
      continue
    }
    seen.add(name)
    const expected = types.get(name)
    if (expected?.kind !== "Interface") continue
    for (const parent of expected.interfaces) {
      if (!all.has(parent)) report(type.name, `also has to implement ${JSON.stringify(parent)}, because ${JSON.stringify(name)} does`)
    }
    for (const [field, signature] of expected.fields) {
      const own = type.fields.get(field)
      if (own === undefined) report(type.name, `has no field ${JSON.stringify(field)}, which ${JSON.stringify(name)} has`)
      else {
        // Clients that only know the interface would not see it.
        if (own.annotations?.deprecated !== undefined && signature.annotations?.deprecated === undefined) {
          report(`${type.name}.${field}`, `is deprecated, and "${name}.${field}" is not`)
        }
        checkField(`${type.name}.${field}`, own, `${name}.${field}`, signature, types, report)
      }
    }
  }
}

const checkField = <R>(
  path: string,
  own: SignaturePlan<R>,
  expectedPath: string,
  expected: SignaturePlan<R>,
  types: Registry<R>,
  report: (path: string, message: string) => void
) => {
  // A type that is missing is reported already.
  if (namedType(own.output) === undefined || namedType(expected.output) === undefined) return
  if (!isSubtype(own.output, expected.output, types)) {
    report(path, `has the type ${quote(own.output)}, which does not fit ${quote(expected.output)} of "${expectedPath}"`)
  }
  for (const [name, { type }] of expected.args) {
    const argument = own.args.get(name)
    if (argument === undefined) report(path, `has no argument ${JSON.stringify(name)}, which "${expectedPath}" has`)
    else if (typeName(argument.type) !== typeName(type)) {
      report(`${path}(${name}:)`, `has the type ${quote(argument.type)}, and not ${quote(type)} like in "${expectedPath}"`)
    }
  }
  for (const [name, argument] of own.args) {
    if (!expected.args.has(name) && argument.type.kind === "NonNull" && argument.defaultInput === undefined) {
      report(`${path}(${name}:)`, `cannot be required, because "${expectedPath}" does not have it`)
    }
  }
}

const quote = <R>(type: OutputDefinition<R> | InputDefinition) => JSON.stringify(typeName(type))
