import { Array as Arr, Effect, identity } from "effect"
import { Bound, decodeArgument, decodeVariable, type InputBudget, describeProblem, type InputContext, trusted, Written } from "./coercion.ts"
import type { InputDefinition } from "./definition.ts"
import { type Budget, fieldsOf, type Fragments } from "./fragments.ts"
import { findActive, hasIncremental, isIncremental, readStream } from "./incremental.ts"
import type { ArgumentNode, DirectiveNode, FieldNode, FragmentNode, NameNode, OperationNode, SelectionNode, SelectionSetNode, ValueNode } from "./language/ast.ts"
import type { Problem } from "./language/source.ts"
import { noVariables, sentAs, type VariableValue, type VariableValues, writtenIn } from "./literal.ts"
import type { ArgumentProblem, Check, DeferUse, Location, Operation, SelectedProperties, SelectedProperty, Selection } from "./operation.ts"
import { type Deferred, divide, makeDeferUses } from "./parts.ts"
import { recordOf } from "./record.ts"
import { type FieldPlan, isComposite, namedType, type ObjectPlan, type Registry, resolvedField, rootNames, type SchemaPlan } from "./registry.ts"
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

/** Learns for a place of `@defer` or `@stream` in the document whether it is ignored for an object. */
export type OnDecided = (offset: number, isIgnored: boolean) => void

/** An operation that is valid for its schema and waits for its variables. */
export interface OperationPlan extends Pick<Operation, "type"> {
  readonly name: string | undefined
  readonly types: InputContext["types"]
  readonly variables: ReadonlyArray<VariablePlan>
  readonly locate: (offset: number) => Location
  /** Puts the variables in the arguments. */
  readonly bind: (values: VariableValues, budget: InputBudget) => ReadonlyArray<Selection>
  /** Does the same with the parts of `@defer`, or gives nothing when the operation has none. After `reading` selections it ignores every other `@defer`, and those around an object that it did not read yet. */
  readonly bindParts: (values: VariableValues, budget: InputBudget, reading: number, onDecided?: OnDecided) => ReadonlyArray<Selection> | undefined
  /** Whether the document uses `@defer` or `@stream` at all. It can only do that when the schema has them. */
  readonly canDivide: () => boolean
  /** Where the operation starts in the document. */
  readonly offset: number
  /** Estimates the work of the operation with these variables, if each list has as many items as the schema expects. */
  readonly estimate: (values: VariableValues, listSize: number) => number
  /** Finds a directive in a subscription that asks with these variables for a part of an event to come later. */
  readonly findPostponed: (values: VariableValues) => DirectiveNode | undefined
}

/** Expects an operation without violations. */
export const planOperation = <R>(
  operation: OperationNode,
  fragments: Fragments,
  { directives, types }: Pick<SchemaPlan<R>, "directives" | "types">,
  locate: (offset: number) => Location
): OperationPlan => {
  const variables = operation.variables.flatMap(({ defaultValue, name, offset, type: node }): ReadonlyArray<VariablePlan> => {
    const type = variableType(node, types)
    return type === undefined ? [] : [{ name, type, offset, ...(defaultValue === undefined ? {} : { defaultValue }) }]
  })
  const root = types.get(rootNames[operation.type])
  const planArguments = makeArguments(types, locate)
  const planCheck = makeChecks(variables, directives, types, locate)
  const share = makeShared()
  const sizes = makeSizes(fragments)
  const plan = (values: VariableValues, parts?: PartsContext) =>
    root?.kind === "Object" ? planSelections([operation.selectionSet], { operation, fragments, types, locate, planArguments, planCheck, share: parts === undefined ? share : makeShared(), sizes, values, parts }, root).bind : () => []
  // The fields of most operations do not depend on their variables, so these are collected once.
  const isFixed = ![operation, ...fragments.values()].some(({ selectionSet }) => hasCondition(selectionSet))
  const fixed = isFixed ? plan(noVariables) : undefined
  let estimated: number | undefined
  const estimate = (values: VariableValues, listSize: number) => {
    if (root?.kind !== "Object" || (isFixed && estimated !== undefined)) return estimated ?? 0
    return estimated = estimateWork(operation.selectionSet, root, { fragments, listSize, types, reads: (selection) => isRead(selection, values, () => {}) })
  }
  const canDivide = () => [operation, ...fragments.values()].some(({ selectionSet }) => hasIncremental(selectionSet))
  const canPostpone = operation.type === "subscription" && canDivide()
  const findPostponed = (values: VariableValues) =>
    canPostpone ? findActive(operation.selectionSet, fragments, (selection) => isRead(selection, values, () => {}), (name) => values.get(name)?.decoded) : undefined
  const bindParts: OperationPlan["bindParts"] = (values, budget, reading, onDecided) =>
    canDivide() ? plan(values, { budget: { left: reading }, onDecided, useOf: makeDeferUses() })(values, budget) : undefined
  const { offset, type } = operation
  return { name: operation.name?.text, type, types, variables, locate, bind: (values, budget) => (fixed ?? plan(values))(values, budget), bindParts, canDivide, offset, estimate, findPostponed }
}

/** Whether a variable decides about a selection or one below it. */
const hasCondition = ({ selections }: SelectionSetNode): boolean =>
  selections.some((selection) =>
    conditionsOf(selection).some(({ value }) => value.kind === "Variable")
    || (selection.kind !== "FragmentSpread" && selection.selectionSet !== undefined && hasCondition(selection.selectionSet))
  )

interface Condition {
  readonly name: "skip" | "include" | "defer"
  readonly value: ValueNode
}

type Directed = SelectionNode | FragmentNode | OperationNode

interface Directives {
  /** The arguments of `@skip` and `@include`, which have only one. */
  readonly conditions: ReadonlyArray<Condition>
  /** The directives of the application with a variable in their arguments, whose values only a request has. */
  readonly open: ReadonlyArray<DirectiveNode>
}
const noDirectives: Directives = { conditions: [], open: [] }

/** Kept for each part of a document. A fragment can be used in many places, and a selection in it can have many directives. */
const directed = new WeakMap<Directed, Directives>()

const directivesOf = (node: Directed): Directives => {
  const found = directed.get(node)
  if (found !== undefined) return found
  const { directives } = node
  // Most selections have none. Leaving them out keeps the table small, which lives as long as the process.
  if (directives.length === 0) return noDirectives
  const conditions = directives.flatMap(({ arguments: args, name }): ReadonlyArray<Condition> =>
    name === "skip" || name === "include" ? args.map(({ value }) => ({ name, value })) : [])
    // What `@skip` leaves out has no other condition.
    .toSorted((one, other) => Number(one.name === "include") - Number(other.name === "include"))
  const open = directives.filter((directive) => directive.name !== "skip" && directive.name !== "include" && !isIncremental(directive) && directive.arguments.some(({ value }) => hasVariable(value)))
  const read = { conditions, open }
  directed.set(node, read)
  return read
}
const conditionsOf = (selection: SelectionNode) => directivesOf(selection).conditions

/** Whether a value is a variable or has one inside. */
const hasVariable = (value: ValueNode): boolean =>
  value.kind === "Variable"
  || (value.kind === "List" && value.items.some(hasVariable))
  || (value.kind === "Object" && value.fields.some((field) => hasVariable(field.value)))

/** Whether `@skip` and `@include` let the operation read a selection. A variable with a default can still be null, which neither accepts. */
const isRead = (selection: SelectionNode, values: VariableValues, refuse: (condition: Condition) => void): boolean =>
  conditionsOf(selection).every((condition) => {
    const { name, value } = condition
    const decides = value.kind === "Variable" ? values.get(value.name)?.decoded : value.kind === "Boolean" && value.value
    if (decides === null) refuse(condition)
    return name === "skip" ? decides !== true : decides === true
  })

interface PlanContext<R> {
  readonly operation: OperationNode
  readonly fragments: Fragments
  readonly types: Registry<R>
  readonly locate: (offset: number) => Location
  readonly planArguments: PlanArguments
  readonly planCheck: PlanCheck
  readonly share: ShareSelections
  readonly sizes: SizeOf
  /** For the conditions. These are the only variables that decide what a plan has. */
  readonly values: VariableValues
  /** Present when `@defer` is not ignored. */
  readonly parts: PartsContext | undefined
}

interface PartsContext {
  readonly budget: Budget
  readonly onDecided: OnDecided | undefined
  readonly useOf: ReturnType<typeof makeDeferUses>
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

/** Gives nothing when a field needs more than reading a property, such as a resolver or a codec of the application. The caller looks at directives. */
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
  count?: (size: number) => void,
  /** The same selection sets with the uses of `@defer` that they are in. Absent when none of them is in one. */
  deferred?: Deferred
): Planned => {
  const { fragments, locate, operation, planArguments, planCheck, parts, share, sizes, types, values: conditionValues } = context
  let refused: Condition | undefined
  let visited = 0
  /** What has directives that are about the whole object: the operation, and the fragments that apply to it. */
  const around = new Set<Directed>(depth === 0 ? [operation] : [])
  const within = (condition: NameNode | undefined) => {
    const type = condition === undefined ? parent : types.get(condition.text)
    return isComposite(type) && type.possible.has(parent.name) ? parent : undefined
  }
  const readGroups = () => {
    const fields = fieldsOf(selectionSets.map((node) => ({ parent, node })), fragments, (_, condition) => within(condition), (selection) => {
      visited++
      const reads = isRead(selection, conditionValues, (condition) => {
        refused ??= condition
      })
      if (!reads || selection.kind === "Field") return reads
      const nodes = [selection, ...selection.kind === "FragmentSpread" ? Arr.fromNullishOr(fragments.get(selection.name)) : []]
      if (nodes.every((part) => !("typeCondition" in part) || within(part.typeCondition) !== undefined)) for (const part of nodes) around.add(part)
      return reads
    })
    return groupBy(fields.map(({ node }) => node), responseKeyOf)
  }
  const groups = readGroups()
  const divided = parts && divide(deferred ?? { sources: selectionSets.map((node) => ({ node, use: undefined })), given: new Set() }, {
    depth,
    fragments,
    applies: (condition) => within(condition) !== undefined,
    reads: (selection) => isRead(selection, conditionValues, () => {}),
    isActive: ({ arguments: args, name }) => {
      if (name !== "defer") return false
      const value = args.find((argument) => argument.name === "if")?.value
      const decides = value?.kind === "Variable" ? conditionValues.get(value.name)?.decoded : value?.kind === "Boolean" ? value.value : true
      if (decides === null && value !== undefined) refused ??= { name, value }
      // A variable without a value leaves the argument out, which is then true.
      return decides !== false
    },
    budget: parts.budget,
    useOf: parts.useOf,
    onDecided: parts.onDecided && (({ offset }, isIgnored) => parts.onDecided?.(offset, isIgnored))
  })
  // With parts a fragment can be read once for each of them.
  const read = Math.max(visited, divided?.read ?? 0)
  if (refused !== undefined) {
    const { name, value } = refused
    const none: Selection = { responseKey: "", field: "", guard: Effect.fail({ message: `The argument "if" of "@${name}" may not be null`, location: locate(value.offset) }) }
    return { bind: () => [none], read }
  }
  const bindGuard = planCheck(around)
  // Only errors need these. A request can have very many plans, and a document can select one field very often,
  // so a plan keeps no list of its fields and reads them again for its first error.
  let offsets: ReadonlyMap<string, ReadonlyArray<number>> | undefined
  const offsetsOf = (key: string) => (offsets ??= new Map([...readGroups()].map(([other, group]) => [other, group.map(({ offset }) => offset)]))).get(key) ?? []
  count?.([...groups.values()].reduce((sum, group) => sum + 1 + group.filter(({ selectionSet }) => selectionSet !== undefined).length, 0))
  let hasChecks = bindGuard !== undefined
  const plans = [...groups].map(([responseKey, group]) => {
    const [{ name: field }] = group
    const declaration = resolvedField(parent, field)
    const bindArguments = declaration && planArguments(group[0], declaration)
    // Fields that merge have the same arguments, but each has directives of its own.
    const bindCheck = planCheck(group)
    hasChecks ||= bindCheck !== undefined
    let located: ReadonlyArray<Location> | undefined
    const locations = () => located ??= offsetsOf(responseKey).map(locate)
    const place = divided?.fields.get(responseKey)
    const divides = place?.below
    const stream = divides && readStream(group[0], (name) => conditionValues.get(name)?.decoded, locate)
    // Some clients lose the items of a list that came with a `subPath`, so that one comes whole.
    const isIgnored = divides?.isMoved === true && stream?.use.problem === undefined
    if (stream !== undefined) parts?.onDecided?.(stream.directive.offset, isIgnored)
    const streamed = isIgnored ? undefined : stream?.use
    // An item comes alone, so what is in it waits for that item, and not for a `@defer` around the list.
    const below = streamed === undefined ? divides : { given: new Set<DeferUse>(), sources: group.flatMap(({ selectionSet }) => selectionSet === undefined ? [] : [{ node: selectionSet, use: undefined }]) }

    const named = namedType(declaration?.output)
    const children = group.flatMap(({ selectionSet }) => selectionSet === undefined ? [] : [selectionSet])
    const planBelow = (name: string, countBelow?: (size: number) => void) => {
      const type = types.get(name)
      return type?.kind === "Object" ? planSelections(children, context, type, depth + 1, countBelow, below) : { bind: () => [], read: 0 }
    }
    // Every object of a response asks for this, and a document can select one field very often.
    let size: number | undefined
    const most = () => size ??= sizes(children)
    // Waits for the type of a value. Under interfaces and unions there can be very many combinations of types.
    // A response has few of them, but all requests together do not, so the operation keeps only what has one type.
    // Each request plans the others, and values below different types that have the same selections share these.
    const bindChildren = !isComposite(named) ? undefined
      : named.kind === "Object" && count === undefined ? bindOnce(memoized((name) => planBelow(name)), most)
      : share(children, depth, most, planBelow, below)

    return (values: VariableValues, budget: InputBudget): Selection => ({
      responseKey,
      field,
      get locations() {
        return locations()
      },
      ...(place?.part && { later: place.part }),
      ...(streamed && { stream: streamed }),
      ...(bindCheck === undefined ? {} : { check: bindCheck(values, budget) }),
      ...(bindArguments === undefined ? {} : { args: bindArguments(values, budget) }),
      ...(bindChildren === undefined ? {} : { most, ...bindChildren(values, budget) })
    })
  })
  const bindFields = (values: VariableValues, budget: InputBudget) => plans.map((plan) => plan(values, budget))
  return {
    bind: bindGuard === undefined ? bindFields : (values, budget) => [{ responseKey: "", field: "", guard: bindGuard(values, budget) }, ...bindFields(values, budget)],
    read,
    properties: count === undefined && !hasChecks && (divided === undefined || [...divided.fields.values()].every(({ part }) => part === undefined)) ? propertiesOf(parent, groups) : undefined
  }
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
  plan: (type: string, count: (size: number) => void) => Planned,
  deferred?: Deferred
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
  return (children, depth, most, plan, deferred) => {
    // Fragments bring the same selections to several depths, and these wait for each other.
    const id = deferred === undefined ? `${depth}: ${children.map(numberOf).join(" ")}`
      : `${depth}: ${deferred.sources.map(({ node, use }) => `${numberOf(node)}@${use?.number ?? ""}`).join(" ")} ${deferred.isMoved === true ? "moved " : ""}in ${[...deferred.given].map(({ number }) => number).join(" ")}`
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

type Bind<A> = (values: VariableValues, budget: InputBudget) => A
type BindArguments = Bind<NonNullable<Selection["args"]>>
type PlanArguments = (field: FieldNode, declaration: Pick<FieldPlan<never>, "args">) => BindArguments

/** Prepares something once for each request, however many places ask for it. */
const makeOnceForEachRequest = <A>() => {
  // One table for the operation, with a map for each request. A table for each field would grow with
  // the requests between two garbage collections, and stay that large after them.
  const requests = new WeakMap<InputBudget, Map<Bind<A>, A>>()
  return (bind: Bind<A>): Bind<A> => (values, budget) => {
    const prepared = requests.get(budget) ?? new Map<Bind<A>, A>()
    requests.set(budget, prepared)
    const made = prepared.get(bind) ?? bind(values, budget)
    prepared.set(bind, made)
    return made
  }
}

/** Gives nothing when no value of a variable can be wrong in the directives of these nodes, which is so for nearly all of them. */
type PlanCheck = (nodes: Iterable<Directed>) => Bind<Check> | undefined

/**
 * Runs a check for the first who asks, and gives all others the same result. It goes on while anyone waits for it. When
 * all of these are interrupted, it runs again for the next, and its values count again, because reading them is work.
 */
const runOnce = (check: Check): Check => {
  let cached: Check | undefined
  return Effect.suspend(() => cached ?? Effect.flatMap(Effect.cached(check), (made) => cached ??= made))
}

/**
 * Plans how to check the arguments of the directives of the application, where
 * these depend on variables. Validation has checked all others. Nothing reads
 * the decoded values, so all places of a directive in the response share one
 * result for each request.
 */
const makeChecks = (
  variables: ReadonlyArray<VariablePlan>,
  directives: SchemaPlan<never>["directives"],
  types: InputContext["types"],
  locate: (offset: number) => Location
): PlanCheck => {
  const nullable = new Set(variables.flatMap(({ name, type }) => type.kind === "NonNull" ? [] : [name]))
  const onceForEachRequest = makeOnceForEachRequest<Check>()
  const planned = new WeakMap<Directed, { readonly bind: Bind<Check> | undefined }>()
  /**
   * Whether a value of a variable can make a literal wrong that validation has accepted. A variable has a value of the
   * right type already, so that is null where it is forbidden, or anything inside a custom scalar.
   */
  const canBeWrong = (value: ValueNode, type: InputDefinition): boolean => {
    if (value.kind === "Variable") return type.kind === "NonNull" && nullable.has(value.name)
    const inner = type.kind === "NonNull" ? type.inner : type
    if (value.kind === "List" && inner.kind === "List") return value.items.some((item) => canBeWrong(item, inner.item))
    const inputObject = types.get(namedType(type)?.name ?? "")
    if (value.kind !== "Object" || inputObject?.kind !== "InputObject") return hasVariable(value)
    return value.fields.some(({ name, value: part }) => {
      const field = inputObject.fields.get(name)?.type
      // The only field of a OneOf input object cannot be null, although its type accepts that.
      return field !== undefined && canBeWrong(part, inputObject.isOneOf && field.kind !== "NonNull" ? { kind: "NonNull", inner: field } : field)
    })
  }
  const planDirective = (node: DirectiveNode): ReadonlyArray<Bind<Check>> => {
    const { name: directiveName, offset } = node
    const declaration = directives.get(directiveName)
    const args = node.arguments.filter(({ name, value }) => {
      const type = declaration?.args.get(name)?.type
      return type !== undefined && canBeWrong(value, type)
    })
    if (declaration === undefined || args.length === 0) return []
    const bind = planArguments({ arguments: args }, declaration, types, locate)
    return [(values, budget) => Effect.forEach(bind(values, budget), ([name, decoded]) =>
      Effect.mapError(decoded, (problem) => ({
        message: `Argument ${describeProblem(`@${directiveName}(${name}:)`, problem)}`,
        location: problem.location ?? locate(offset)
      })), { discard: true })]
  }
  /** The first check that fails says what is wrong. */
  const inOrder = (checks: ReadonlyArray<Bind<Check>>): Bind<Check> | undefined =>
    checks.length === 0 ? undefined : (values, budget) => runOnce(Effect.forEach(checks.map((bind) => bind(values, budget)), identity, { discard: true }))
  // A fragment brings a node to many places, and the node can have many directives. So each place only looks at the nodes.
  const planNode = (node: Directed): Bind<Check> | undefined => {
    const { open } = directivesOf(node)
    if (open.length === 0) return undefined
    const found = planned.get(node)
    if (found !== undefined) return found.bind
    const all = inOrder(open.flatMap(planDirective))
    const bind = all && onceForEachRequest(all)
    planned.set(node, { bind })
    return bind
  }
  return (nodes) => {
    const checks: Array<Bind<Check>> = []
    for (const node of nodes) {
      const bind = planNode(node)
      if (bind !== undefined) checks.push(bind)
    }
    return checks.length === 1 ? checks[0] : inOrder(checks)
  }
}

/**
 * Plans the arguments of each field of a document once, and prepares them once
 * for each request. A fragment brings the same field to many places, and a
 * short document could have many arguments in each of these.
 */
const makeArguments = (types: InputContext["types"], locate: (offset: number) => Location): PlanArguments => {
  const known = new WeakMap<Pick<FieldPlan<never>, "args">, WeakMap<FieldNode, BindArguments>>()
  const onceForEachRequest = makeOnceForEachRequest<ReturnType<BindArguments>>()
  return (field, declaration) => {
    const fields = known.get(declaration) ?? new WeakMap<FieldNode, BindArguments>()
    known.set(declaration, fields)
    const planned = fields.get(field) ?? onceForEachRequest(planArguments(field, declaration, types, locate))
    fields.set(field, planned)
    return planned
  }
}

const planArguments = ({ arguments: written }: { readonly arguments: ReadonlyArray<ArgumentNode> }, { args: declared }: Pick<FieldPlan<never>, "args">, types: InputContext["types"], locate: (offset: number) => Location): BindArguments => {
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
