import { Effect } from "effect"
import { Bound, decodeArgument, decodeVariable, type InputBudget, describeProblem, type InputContext, trusted, Written } from "./coercion.ts"
import type { InputDefinition } from "./definition.ts"
import { fieldsOf, type Fragments } from "./fragments.ts"
import type { FieldNode, OperationNode, SelectionNode, SelectionSetNode, ValueNode } from "./language/ast.ts"
import type { Problem } from "./language/source.ts"
import { noVariables, sentAs, type VariableValue, type VariableValues, writtenIn } from "./literal.ts"
import type { ArgumentProblem, Location, Operation, SelectedProperties, SelectedProperty, Selection } from "./operation.ts"
import { recordOf } from "./record.ts"
import { type FieldPlan, isComposite, namedType, type ObjectPlan, type Registry, resolvedField, rootNames } from "./registry.ts"
import { leafPlaceOf, sizeOf, sizeOfName, sizeOfText } from "./scalars.ts"
import { makeSharedPlans } from "./shared.ts"
import { groupBy, responseKeyOf, variableType } from "./validation.ts"
import { estimateWork, workOfField } from "./work.ts"

interface VariablePlan {
  readonly name: string
  readonly type: InputDefinition
  readonly offset: number
  readonly defaultValue?: ValueNode
}

/** An operation that is valid for its schema and waits for its variables. */
export interface OperationPlan extends Pick<Operation, "type"> {
  readonly name: string | undefined
  readonly types: InputContext["types"]
  readonly variables: ReadonlyArray<VariablePlan>
  readonly locate: (offset: number) => Location
  /** Puts the variables in the arguments. */
  readonly bind: (values: VariableValues, budget: InputBudget) => ReadonlyArray<Selection>
  /** Where the operation starts in the document. */
  readonly offset: number
  /** Estimates the work of the operation with these variables, if each list has as many items as the schema expects. */
  readonly estimate: (values: VariableValues, listSize: number) => number
}

/** Expects an operation without violations. */
export const planOperation = <R>(
  operation: OperationNode,
  fragments: Fragments,
  types: Registry<R>,
  locate: (offset: number) => Location
): OperationPlan => {
  const variables = operation.variables.flatMap(({ defaultValue, name, offset, type: node }): ReadonlyArray<VariablePlan> => {
    const type = variableType(node, types)
    return type === undefined ? [] : [{ name, type, offset, ...(defaultValue === undefined ? {} : { defaultValue }) }]
  })
  const root = types.get(rootNames[operation.type])
  const planArguments = makeArguments(types, locate)
  const share = makeShared()
  const sizes = makeSizes(fragments)
  const plan = (values: VariableValues) =>
    root?.kind === "Object" ? planSelections([operation.selectionSet], { fragments, types, locate, planArguments, share, sizes, values }, root).bind : () => []
  // The fields of most operations do not depend on their variables, so these are collected once.
  const isFixed = ![operation, ...fragments.values()].some(({ selectionSet }) => hasCondition(selectionSet))
  const fixed = isFixed ? plan(noVariables) : undefined
  let estimated: number | undefined
  const estimate = (values: VariableValues, listSize: number) => {
    if (root?.kind !== "Object" || (isFixed && estimated !== undefined)) return estimated ?? 0
    return estimated = estimateWork(operation.selectionSet, root, { fragments, listSize, types, reads: (selection) => isRead(selection, values, () => {}) })
  }
  const { offset, type } = operation
  return { name: operation.name?.text, type, types, variables, locate, bind: (values, budget) => (fixed ?? plan(values))(values, budget), offset, estimate }
}

/** Whether a variable decides about a selection or one below it. */
const hasCondition = ({ selections }: SelectionSetNode): boolean =>
  selections.some((selection) =>
    conditionsOf(selection).some(({ value }) => value.kind === "Variable")
    || (selection.kind !== "FragmentSpread" && selection.selectionSet !== undefined && hasCondition(selection.selectionSet))
  )

interface Condition {
  readonly name: "skip" | "include"
  readonly value: ValueNode
}

/** Kept for each selection. A fragment can be used in many places, and a selection in it can have many other directives. */
const conditions = new WeakMap<SelectionNode, ReadonlyArray<Condition>>()

/** The arguments of `@skip` and `@include`, which have only one. */
const conditionsOf = (selection: SelectionNode): ReadonlyArray<Condition> => {
  const known = conditions.get(selection)
  if (known !== undefined) return known
  const { directives } = selection
  // Most selections have none. Leaving them out keeps the table small, which lives as long as the process.
  if (directives.length === 0) return []
  const found = directives.flatMap(({ arguments: args, name }): ReadonlyArray<Condition> =>
    name === "skip" || name === "include" ? args.map(({ value }) => ({ name, value })) : [])
    // What `@skip` leaves out has no other condition.
    .toSorted((one, other) => Number(one.name === "include") - Number(other.name === "include"))
  conditions.set(selection, found)
  return found
}

/** Whether `@skip` and `@include` let the operation read a selection. A variable with a default can still be null, which neither accepts. */
const isRead = (selection: SelectionNode, values: VariableValues, refuse: (condition: Condition) => void): boolean =>
  conditionsOf(selection).every((condition) => {
    const { name, value } = condition
    const decides = value.kind === "Variable" ? values.get(value.name)?.decoded : value.kind === "Boolean" && value.value
    if (decides === null) refuse(condition)
    return name === "skip" ? decides !== true : decides === true
  })

interface PlanContext<R> {
  readonly fragments: Fragments
  readonly types: Registry<R>
  readonly locate: (offset: number) => Location
  readonly planArguments: PlanArguments
  readonly share: ShareSelections
  readonly sizes: SizeOf
  /** For the conditions. These are the only variables that decide what a plan has. */
  readonly values: VariableValues
}

/** Remembers what `make` returns for each name. */
const memoized = <A>(make: (name: string) => A): (name: string) => A => {
  const made = new Map<string, readonly [A]>()
  return (name) => {
    const [value] = made.get(name) ?? [make(name)]
    made.set(name, [value])
    return value
  }
}

/** Gives nothing when a field needs more than reading a property, such as a resolver or a codec of the application. */
const propertiesOf = <R>(parent: ObjectPlan<R>, groups: ReadonlyMap<string, readonly [FieldNode, ...ReadonlyArray<FieldNode>]>): SelectedProperties | undefined => {
  const fields: Array<SelectedProperty> = []
  let work = 0
  for (const [responseKey, [{ name }]] of groups) {
    const field = resolvedField(parent, name)
    const key = field?.resolve.propertyKey
    const place = field && leafPlaceOf(field.output)
    if (name === "__typename") fields.push({ responseKey })
    else if (key !== undefined && place !== undefined) fields.push({ responseKey, key, ...place })
    else return undefined
    work += workOfField(responseKey)
  }
  return { fields, work }
}

/** What one object type has of a selection set. */
interface Planned {
  readonly bind: OperationPlan["bind"]
  /** How many selections of the document this read. Those that a condition leaves out count too, but nothing below them does. */
  readonly read: number
  /** Only for what belongs to the operation, and only when nothing else is selected. */
  readonly properties?: SelectedProperties | undefined
}

/** Merges fields with the same response key on one object type. Validation has checked that they ask for the same field. */
const planSelections = <R>(
  selectionSets: ReadonlyArray<SelectionSetNode>,
  context: PlanContext<R>,
  parent: ObjectPlan<R>,
  depth = 0,
  /** Counts what this keeps, when it belongs to a request and not to the operation. */
  count?: (size: number) => void
): Planned => {
  const { fragments, locate, planArguments, share, sizes, types, values: conditionValues } = context
  let refused: Condition | undefined
  let visited = 0
  const readGroups = () => {
    const fields = fieldsOf(selectionSets.map((node) => ({ parent, node })), fragments, (_, condition) => {
      const type = condition === undefined ? parent : types.get(condition.text)
      return isComposite(type) && type.possible.has(parent.name) ? parent : undefined
    }, (selection) => {
      visited++
      return isRead(selection, conditionValues, (condition) => {
        refused ??= condition
      })
    })
    return groupBy(fields.map(({ node }) => node), responseKeyOf)
  }
  const groups = readGroups()
  const read = visited
  if (refused !== undefined) {
    const { name, value } = refused
    const none: Selection = { responseKey: "", field: "", refused: { message: `The argument "if" of "@${name}" may not be null`, location: locate(value.offset) } }
    return { bind: () => [none], read }
  }
  // Only errors need these. A request can have very many plans, and a document can select one field very often,
  // so a plan keeps no list of its fields and reads them again for its first error.
  let offsets: ReadonlyMap<string, ReadonlyArray<number>> | undefined
  const offsetsOf = (key: string) => (offsets ??= new Map([...readGroups()].map(([other, group]) => [other, group.map(({ offset }) => offset)]))).get(key) ?? []
  count?.([...groups.values()].reduce((sum, group) => sum + 1 + group.filter(({ selectionSet }) => selectionSet !== undefined).length, 0))
  const plans = [...groups].map(([responseKey, group]) => {
    const [{ name: field }] = group
    const declaration = resolvedField(parent, field)
    const bindArguments = declaration && planArguments(group[0], declaration)
    let located: ReadonlyArray<Location> | undefined
    const locations = () => located ??= offsetsOf(responseKey).map(locate)

    const named = namedType(declaration?.output)
    const children = group.flatMap(({ selectionSet }) => selectionSet === undefined ? [] : [selectionSet])
    const planBelow = (name: string, countBelow?: (size: number) => void) => {
      const type = types.get(name)
      return type?.kind === "Object" ? planSelections(children, context, type, depth + 1, countBelow) : { bind: () => [], read: 0 }
    }
    // Every object of a response asks for this, and a document can select one field very often.
    let size: number | undefined
    const most = () => size ??= sizes(children)
    // Waits for the type of a value. Under interfaces and unions there can be very many combinations of types.
    // A response has few of them, but all requests together do not, so the operation keeps only what has one type.
    // Each request plans the others, and values below different types that have the same selections share these.
    const bindChildren = !isComposite(named) ? undefined
      : named.kind === "Object" && count === undefined ? bindOnce(memoized((name) => planBelow(name)), most)
      : share(children, depth, most, planBelow)

    return (values: VariableValues, budget: InputBudget): Selection => ({
      responseKey,
      field,
      get locations() {
        return locations()
      },
      ...(bindArguments === undefined ? {} : { args: bindArguments(values, budget) }),
      ...(bindChildren === undefined ? {} : { most, ...bindChildren(values, budget) })
    })
  })
  return { bind: (values, budget) => plans.map((plan) => plan(values, budget)), read, properties: count === undefined ? propertiesOf(parent, groups) : undefined }
}

type SizeOf = (selectionSets: ReadonlyArray<SelectionSetNode>) => number

/**
 * Gives at most how many selections there are to read for the fields of one
 * object, without those below its fields. Planning reads each fragment once,
 * however often these selection sets spread it, so this counts it once too.
 */
const makeSizes = (fragments: Fragments): SizeOf => {
  interface Own {
    readonly size: number
    readonly spreads: ReadonlySet<string>
  }
  const known = new WeakMap<SelectionSetNode, Own>()
  const ownOf = (selectionSet: SelectionSetNode): Own => {
    const found = known.get(selectionSet)
    if (found !== undefined) return found
    let size = 0
    const spreads = new Set<string>()
    for (const selection of selectionSet.selections) {
      size++
      if (selection.kind === "FragmentSpread") spreads.add(selection.name)
      if (selection.kind !== "InlineFragment") continue
      const inside = ownOf(selection.selectionSet)
      size += inside.size
      for (const name of inside.spreads) spreads.add(name)
    }
    const own = { size, spreads }
    known.set(selectionSet, own)
    return own
  }
  return (selectionSets) => {
    const names = new Set<string>()
    let size = 0
    const add = (selectionSet: SelectionSetNode) => {
      const own = ownOf(selectionSet)
      size += own.size
      for (const name of own.spreads) names.add(name)
    }
    for (const selectionSet of selectionSets) add(selectionSet)
    // This also comes to the names that it adds on the way.
    for (const name of names) {
      const fragment = fragments.get(name)
      if (fragment !== undefined) add(fragment.selectionSet)
    }
    return size
  }
}

type BindBelow = (values: VariableValues, budget: InputBudget) => Required<Pick<Selection, "selections" | "unread">> & Pick<Selection, "properties" | "using">
type ShareSelections = (
  children: ReadonlyArray<SelectionSetNode>,
  depth: number,
  most: () => number,
  plan: (type: string, count: (size: number) => void) => Planned
) => BindBelow

/** For what the operation itself has planned, and never drops. */
const bindOnce = (plan: (type: string) => Planned, most: () => number): BindBelow => (values, budget) => {
  const read = new Set<string>()
  const selections = memoized((type) => plan(type).bind(values, budget))
  return {
    selections: (type, count) => {
      // An earlier request may have planned it. Each request counts what it would have to read alone, so all get the same.
      if (!read.has(type)) count?.(plan(type).read)
      read.add(type)
      return selections(type)
    },
    properties: (type) => {
      const { properties, read: size } = plan(type)
      return properties && { ...properties, unread: () => read.has(type) ? 0 : size, use: () => read.add(type) }
    },
    unread: (type) => read.has(type) ? 0 : most()
  }
}

/** Plans selections once in each request for a type, whichever types are around the values, as long as they are kept or in use. */
const makeShared = (): ShareSelections => {
  const numbers = new WeakMap<SelectionSetNode, number>()
  let last = 0
  const numberOf = (node: SelectionSetNode) => {
    const number = numbers.get(node) ?? last++
    numbers.set(node, number)
    return number
  }
  const requests = new WeakMap<InputBudget, ReturnType<typeof makeSharedPlans>>()
  return (children, depth, most, plan) => {
    // Fragments bring the same selections to several depths, and these wait for each other.
    const id = `${depth}: ${children.map(numberOf).join(" ")}`
    return (values, budget) => {
      const plans = requests.get(budget) ?? makeSharedPlans()
      requests.set(budget, plans)
      const find = (type: string) => plans.find(id, type, depth)
      return {
        selections: (type, count) => {
          const shared = find(type)
          if (shared.selections !== undefined) return shared.selections
          let size = children.length
          const { bind, read } = plan(type, (more) => {
            size += more
          })
          const selections = bind(values, budget)
          count?.(read)
          shared.selections = selections
          plans.keep(shared, size)
          return selections
        },
        unread: (type) => plans.has(id, type) ? 0 : most(),
        using: (type, work) => plans.using(() => find(type), () => most() + children.length, work)
      }
    }
  }
}

type BindArguments = (values: VariableValues, budget: InputBudget) => NonNullable<Selection["args"]>
type PlanArguments = (field: FieldNode, declaration: Pick<FieldPlan<never>, "args">) => BindArguments

/**
 * Plans the arguments of each field of a document once, and prepares them once
 * for each request. A fragment brings the same field to many places, and a
 * short document could have many arguments in each of these.
 */
const makeArguments = (types: InputContext["types"], locate: (offset: number) => Location): PlanArguments => {
  const known = new WeakMap<Pick<FieldPlan<never>, "args">, WeakMap<FieldNode, BindArguments>>()
  // One table for the operation, with a map for each request. A table for each field would grow with
  // the requests between two garbage collections, and stay that large after them.
  const requests = new WeakMap<InputBudget, Map<BindArguments, ReturnType<BindArguments>>>()
  const onceForEachRequest = (bind: BindArguments): BindArguments => (values, budget) => {
    const prepared = requests.get(budget) ?? new Map<BindArguments, ReturnType<BindArguments>>()
    requests.set(budget, prepared)
    const args = prepared.get(bind) ?? bind(values, budget)
    prepared.set(bind, args)
    return args
  }
  return (field, declaration) => {
    const fields = known.get(declaration) ?? new WeakMap<FieldNode, BindArguments>()
    known.set(declaration, fields)
    const planned = fields.get(field) ?? onceForEachRequest(planArguments(field, declaration, types, locate))
    fields.set(field, planned)
    return planned
  }
}

const planArguments = ({ arguments: written }: FieldNode, { args: declared }: Pick<FieldPlan<never>, "args">, types: InputContext["types"], locate: (offset: number) => Location): BindArguments => {
  const args = written.flatMap(({ name, value }) => {
    const type = declared.get(name)?.type
    return type === undefined ? [] : [{ name, type, value, size: readSize(value, type, types) }]
  })
  return (values, budget) => {
    const given = new Map<string, Effect.Effect<unknown, ArgumentProblem>>()
    for (const { name, size, type, value } of args) {
      // An argument with a variable that has no value counts as left out.
      if (value.kind === "Variable" && !values.has(value.name)) continue
      // Reads the literal for each use, so that a resolver that changes its arguments changes no other use. Only the value of a variable is shared.
      given.set(name, decodeArgument(trusted(types, budget), type, size(values), () => inputOf(value, type, types, values)).pipe(
        Effect.mapError(({ offset, ...problem }) => offset === undefined ? problem : { ...problem, location: locate(offset) })
      ))
    }
    return given
  }
}

type InputSize = (values: VariableValues) => number

/**
 * How many values an input has, counted once for all requests. A variable is
 * one, because it is decoded already. The codec of a custom scalar reads all of
 * it again, and then its own values count too, once for each request.
 */
const readSize = (literal: ValueNode, type: InputDefinition | undefined, types: InputContext["types"]): InputSize => {
  const inScalars: Array<string> = []
  const count = (node: ValueNode, expected: InputDefinition | undefined): number => {
    const nullable = expected?.kind === "NonNull" ? expected.inner : expected
    if (node.kind === "Variable" && expected === undefined) {
      inScalars.push(node.name)
      return 0
    }
    if (node.kind === "List") return node.items.reduce((sum, item) => sum + count(item, nullable?.kind === "List" ? nullable.item : undefined), 1)
    if (node.kind === "Variable" || node.kind === "Null") return 1
    const own = ("text" in node ? sizeOfText(node.text) : node.kind === "Enum" ? sizeOfText(node.name) : 1) + bracketsOf(expected)
    if (node.kind !== "Object") return own
    const inputObject = types.get(namedType(expected)?.name ?? "")
    return node.fields.reduce((sum, { name, value }) => sum + sizeOfName(name) + count(value, inputObject?.kind === "InputObject" ? inputObject.fields.get(name)?.type : undefined), own)
  }
  const written = count(literal, type)
  // A variable without a value is null in a list. In an object it is left out, and counts too.
  return (values) => inScalars.reduce((sum, name) => sum + (values.get(name)?.size ?? 1), written)
}

/** How many lists a type has around its items. One item may be written without their brackets, and then it gets them. */
const bracketsOf = (type: InputDefinition | undefined): number => {
  let brackets = 0
  for (let current = type; current?.kind === "List" || current?.kind === "NonNull"; current = current.kind === "List" ? current.item : current.inner) {
    if (current.kind === "List") brackets++
  }
  return brackets
}

/** The input that a literal stands for, in parts that `decodeArgument` reads. */
const inputOf = (literal: ValueNode, type: InputDefinition, types: InputContext["types"], values: VariableValues): unknown => {
  if (literal.kind === "Variable") return new Bound(values.get(literal.name)?.decoded ?? null, literal.offset)
  if (literal.kind === "Null") return null
  const nullable = type.kind === "NonNull" ? type.inner : type
  if (literal.kind === "List" && nullable.kind === "List") return literal.items.map((item) => inputOf(item, nullable.item, types, values))

  const named = namedType(type)
  const inputObject = named && types.get(named.name)
  let input: unknown = literal.kind === "Object" && inputObject?.kind === "InputObject"
    ? recordOf(literal.fields.flatMap(({ name, value }) => {
      const field = inputObject.fields.get(name)
      // A field with a variable that has no value counts as left out.
      return field === undefined || (value.kind === "Variable" && !values.has(value.name)) ? [] : [[name, inputOf(value, field.type, types, values)] as const]
    }))
    : new Written(writtenIn(literal, values))
  // One item may be written without the brackets of any number of lists.
  for (let current = type; current.kind === "List" || current.kind === "NonNull"; current = current.kind === "List" ? current.item : current.inner) {
    if (current.kind === "List") input = [input]
  }
  return input
}

/** Decodes the variables that the operation declares, and reports every one that does not fit. Others are ignored. */
export const decodeVariables = Effect.fnUntraced(function*(
  { types, variables }: OperationPlan,
  given: Readonly<Record<string, unknown>>,
  /** How deep the lists and input objects of a variable may contain each other. */
  depth: number,
  budget: InputBudget
) {
  const problems: Array<Problem> = []
  const values = new Map<string, VariableValue>()
  for (const { defaultValue, name, offset, type } of variables) {
    const input = Object.hasOwn(given, name) ? given[name] : undefined
    const isDefault = input === undefined && defaultValue !== undefined
    if (isDefault || input !== undefined || type.kind === "NonNull") {
      // The value can be an object of the application, so this reads all of it only once.
      const size = isDefault ? readSize(defaultValue, undefined, types)(noVariables) : sizeOf(input)
      const decode = isDefault
        ? decodeArgument(trusted(types, budget), type, readSize(defaultValue, type, types)(noVariables), () => inputOf(defaultValue, type, types, noVariables))
        : decodeVariable({ types, depth, budget }, type, input, size)
      yield* Effect.match(decode, {
        onFailure: (problem) => {
          problems.push({ message: `Variable ${describeProblem(`$${name}`, problem)}`, offset })
        },
        onSuccess: (decoded) => {
          values.set(name, { decoded, source: isDefault ? sentAs(writtenIn(defaultValue)) : { kind: "Variable", value: input }, size })
        }
      })
    }
  }
  return { problems, values }
})
