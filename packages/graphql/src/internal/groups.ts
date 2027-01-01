/**
 * Follows which parts of a response are announced, what they still wait for,
 * and what the client gets next. It runs nothing itself.
 *
 * A `@defer` of one object is a group. What it selects is divided into tasks,
 * which run once, also when several groups need them. A group arrives when all
 * its tasks are ready, and fails when one of them does.
 *
 * A `@stream` of one list depends on no group once it is announced. Its items
 * arrive in their order, and the first one that fails ends it.
 */
import type { CompletedPart, ItemsResult, LaterList, LaterObject, PartData, PartItems, PartResult, Path, PendingPart, Unfinished } from "./delivery.ts"
import type { ResponseError, ResponseMap, ResponseValue } from "./execution.ts"
import type { DeferUse, Selection } from "./operation.ts"
import type { Group as Items } from "./scan.ts"

interface Group<R> {
  readonly key: string
  readonly path: Path
  readonly label: string | undefined
  /** The groups that are announced when this one has arrived. */
  readonly inside: Array<Group<R>>
  /** What it needs that the client does not have yet. */
  readonly tasks: Set<FieldsTask<R>>
  /** How many of these are not ready. */
  waitsFor: number
  /** Present once it is announced. */
  id: string | undefined
  /** Why it has to fail as soon as it is announced, when a task of it failed before that. */
  failure: ReadonlyArray<ResponseError> | undefined
  /** Whether it, or one around it, has failed. Nothing is added to it then. */
  isFailed: boolean
}

/** What is in a result that has to arrive before the client can learn of it. */
interface Inside<R> {
  /** Those that are not inside another one. */
  readonly groups: Array<Group<R>>
  readonly lists: Array<LaterList<R>>
}

/** Fields of one object that run together. */
export interface FieldsTask<R> {
  readonly kind: "fields"
  readonly object: LaterObject
  readonly selected: ReadonlyArray<Selection>
  /** Those that still need it. Without any, nothing has to run it. */
  readonly groups: Set<Group<R>>
  readonly inside: Inside<R>
  isStarted: boolean
  ready: { readonly data: ResponseMap; readonly errors: ReadonlyArray<ResponseError> } | undefined
}

/** Items of one list that run together. */
export interface ItemsTask<R> {
  readonly kind: "items"
  readonly list: LaterList<R>
  readonly group: Items
}

export type Task<R> = FieldsTask<R> | ItemsTask<R>

/** An announced list that does not have all its items. They run in any order, and the client gets them in the order of the list. */
interface OpenList<R> {
  readonly id: string
  /** The first item that no task has. */
  next: number
  /** Where the list ends, which is before the first item that is known to have failed. */
  end: number
  /** How many items the list of the client has. */
  sent: number
  readonly tasks: Set<ItemsTask<R>>
  /** What came before the items in front of it, by its first item. */
  readonly ready: Map<number, ItemsResult<R>>
}

interface GroupsOptions {
  /** Counts the work of announcing a part, and says whether the request may still do it. */
  readonly canAnnounce: (label: string | undefined, path: Path) => boolean
  /** Does the same for fields that several groups share, or that are deeper than the place of their group. */
  readonly canShare: (subPath: Path, others: number) => boolean
}

/** Items that can get more of the same list, as long as nothing came after them. */
interface SentItems extends PartItems {
  readonly items: Array<ResponseValue>
  errors?: ReadonlyArray<ResponseError>
}

/** What the next result has, in the order in which the client reads it. */
export interface Update {
  readonly pending: Array<PendingPart>
  readonly incremental: Array<PartData | SentItems>
  readonly completed: Array<CompletedPart>
}

/** Whether an object or a list of this result is still there. A null can have replaced it, or a value around it. */
const isPresent = (data: ResponseValue, path: Path): boolean => {
  let value: ResponseValue | undefined = data
  for (const step of path) {
    if (typeof value !== "object" || value === null) return false
    value = (value as Readonly<Record<string | number, ResponseValue>>)[step]
  }
  return typeof value === "object" && value !== null
}

/** The place of the object that has this many fields around it. */
const cut = (path: Path, depth: number): Path => {
  let fields = 0
  const end = path.findIndex((step) => typeof step === "string" && ++fields > depth)
  return end === -1 ? path : path.slice(0, end)
}

export const makeGroups = <R>({ canAnnounce, canShare }: GroupsOptions) => {
  const known = new Map<string, Group<R>>()
  const open = new Set<Group<R>>()
  const openLists = new Map<LaterList<R>, OpenList<R>>()
  /** Tasks of announced groups that nothing has started. */
  const waiting = new Set<FieldsTask<R>>()
  /** Tasks that no group needs any more, although something may have started them. */
  const dropped: Array<Task<R>> = []
  let ids = 0
  let update: Update = { pending: [], incremental: [], completed: [] }

  /** Gives the group of a use for an object. A new one goes in the group around it, or in `inside`. */
  const groupOf = (use: DeferUse, path: Path, inside: Inside<R>): Group<R> => {
    const place = cut(path, use.depth)
    const key = `${use.number} ${JSON.stringify(place)}`
    const found = known.get(key)
    if (found !== undefined) return found
    const around = use.around && groupOf(use.around, path, inside)
    const group: Group<R> = {
      key,
      path: place,
      label: use.label,
      inside: [],
      tasks: new Set(),
      waitsFor: 0,
      id: undefined,
      failure: undefined,
      isFailed: around?.isFailed === true
    }
    known.set(key, group)
    if (around === undefined) inside.groups.push(group)
    else around.inside.push(group)
    return group
  }

  /** Adds what comes later, as far as it is in a result. That one brings what it puts `inside`. It stops when the request may not do more. */
  const add = ({ lists, objects }: Unfinished<R>, isThere: (path: Path) => boolean, inside: Inside<R>): boolean => {
    // One at a time, because there can be more than a call may have arguments.
    for (const list of lists) if (isThere(list.path)) inside.lists.push(list)
    for (const object of objects) {
      const { later, path } = object
      if (!isThere(path)) continue
      for (const { part: { uses }, selected } of later) {
        const groups = new Set(uses.map((use) => groupOf(use, path, inside)).filter(({ isFailed }) => !isFailed))
        if (groups.size === 0) continue
        const nearest = [...groups].reduce((most, group) => Math.max(most, group.path.length), 0)
        if ((groups.size > 1 || nearest < path.length) && !canShare(path.slice(nearest), groups.size - 1)) return false
        const task: FieldsTask<R> = { kind: "fields", object, selected, groups, inside: { groups: [], lists: [] }, isStarted: false, ready: undefined }
        for (const group of groups) {
          group.tasks.add(task)
          group.waitsFor++
          if (group.id !== undefined) waiting.add(task)
        }
      }
    }
    return true
  }

  /** Leaves out the groups that the client would get nothing for, and takes those inside them instead. */
  const withTasks = (groups: ReadonlyArray<Group<R>>): ReadonlyArray<Group<R>> =>
    groups.flatMap((group) => {
      if (group.tasks.size > 0) return [group]
      known.delete(group.key)
      return withTasks(group.inside)
    })

  const needNoMore = (group: Group<R>) => {
    for (const task of group.tasks) {
      task.groups.delete(group)
      if (task.groups.size > 0) continue
      waiting.delete(task)
      dropped.push(task)
    }
    group.tasks.clear()
    for (const inner of group.inside) {
      inner.isFailed = true
      needNoMore(inner)
    }
  }

  const close = (group: Group<R>, errors?: ReadonlyArray<ResponseError>) => {
    open.delete(group)
    if (group.id !== undefined) update.completed.push({ id: group.id, ...(errors === undefined ? {} : { errors }) })
  }

  const fail = (group: Group<R>, errors: ReadonlyArray<ResponseError>) => {
    group.isFailed = true
    close(group, errors)
    needNoMore(group)
  }

  /** Sends what a task has, for the open group whose place is nearest to it. */
  const send = ({ groups, object: { path }, ready }: FieldsTask<R>, arrived: Group<R>) => {
    if (ready === undefined) return
    let nearest = arrived
    for (const group of groups) if (open.has(group) && group.path.length > nearest.path.length) nearest = group
    const subPath = path.slice(nearest.path.length)
    update.incremental.push({
      id: nearest.id ?? "",
      ...(subPath.length === 0 ? {} : { subPath }),
      data: ready.data,
      ...(ready.errors.length === 0 ? {} : { errors: ready.errors })
    })
  }

  const failList = (list: LaterList<R>, errors: ReadonlyArray<ResponseError>) => {
    const found = openLists.get(list)
    if (found === undefined) return
    openLists.delete(list)
    update.completed.push({ id: found.id, errors })
  }

  /** What to announce when these arrive. Undefined when the request may not do that. */
  const toAnnounce = (all: ReadonlyArray<Inside<R>>): Inside<R> | undefined => {
    const groups = all.flatMap((inside) => withTasks(inside.groups))
    const lists = all.flatMap((inside) => inside.lists)
    return [...groups, ...lists].every(({ label, path }) => canAnnounce(label, path)) ? { groups, lists } : undefined
  }

  /** Announces these. Some groups have nothing left to wait for, because another one needed the same. */
  const announce = ({ groups, lists }: Inside<R>): boolean => {
    for (const group of groups) {
      group.id = String(ids++)
      open.add(group)
      update.pending.push({ id: group.id, path: group.path, ...(group.label === undefined ? {} : { label: group.label }) })
      for (const task of group.tasks) if (!task.isStarted) waiting.add(task)
    }
    for (const list of lists) {
      const id = String(ids++)
      openLists.set(list, { id, next: list.start, end: list.length, sent: list.start, tasks: new Set(), ready: new Map<number, ItemsResult<R>>() })
      update.pending.push({ id, path: list.path, ...(list.label === undefined ? {} : { label: list.label }) })
    }
    return groups.every(settle)
  }

  /** Completes a group that has nothing left to wait for. It stays open when the request may not announce what is inside it. */
  const settle = (group: Group<R>): boolean => {
    if (!open.has(group)) return true
    if (group.failure !== undefined) {
      fail(group, group.failure)
      return true
    }
    if (group.waitsFor > 0) return true
    // The client gets each of these once, also when other groups need it. The task still knows those, because `send` looks for the nearest.
    for (const task of group.tasks) for (const other of task.groups) if (other !== group) other.tasks.delete(task)
    const inside = toAnnounce([{ groups: group.inside, lists: [] }, ...[...group.tasks].map((task) => task.inside)])
    if (inside === undefined) return false
    for (const task of group.tasks) send(task, group)
    close(group)
    known.delete(group.key)
    return announce(inside)
  }

  /** Sends the items of a list that have no others in front of them. It keeps those that the request may not announce the insides of. */
  const sendItems = (list: LaterList<R>, found: OpenList<R>): boolean => {
    for (let result = found.ready.get(found.sent); result !== undefined; result = found.ready.get(found.sent)) {
      const { errors, failure, items, unfinished } = result
      const start = found.sent
      const added: Inside<R> = { groups: [], lists: [] }
      const isThere = (path: Path) => isPresent(items, [Number(path[list.path.length]) - start, ...path.slice(list.path.length + 1)])
      const inside = add(unfinished, isThere, added) ? toAnnounce([added]) : undefined
      if (inside === undefined) return false
      found.ready.delete(start)
      found.sent += items.length
      const last = update.incremental.at(-1)
      if (last !== undefined && "items" in last && last.id === found.id) {
        last.items.push(...items)
        if (errors.length > 0) last.errors = [...last.errors ?? [], ...errors]
      } else if (items.length > 0) update.incremental.push({ id: found.id, items: [...items], ...(errors.length === 0 ? {} : { errors }) })
      if (!announce(inside)) return false
      if (failure !== undefined) {
        failList(list, failure)
        return true
      }
    }
    if (found.sent < list.length) return true
    openLists.delete(list)
    update.completed.push({ id: found.id })
    return true
  }

  return {
    /** Adds what the first result leaves for later, and announces the parts that do not wait for another one. Gives false when the request may not do that. */
    begin: (unfinished: Unfinished<R>, data: ResponseMap): boolean => {
      const added: Inside<R> = { groups: [], lists: [] }
      const first = add(unfinished, (path) => isPresent(data, path), added) ? toAnnounce([added]) : undefined
      return first !== undefined && announce(first)
    },
    /** Whether something still waits for a task. */
    isNeeded: (task: Task<R>): boolean => task.kind === "items" ? openLists.get(task.list)?.tasks.has(task) === true : task.groups.size > 0,
    /** Takes the result of a task. Gives false when the request may not do what follows from it. What is open then did not arrive. */
    finish: (task: FieldsTask<R>, { data, errors, unfinished }: PartResult<R>): boolean => {
      if (task.groups.size === 0) return true
      if (data === null) {
        for (const group of task.groups) {
          if (group.id === undefined) group.failure ??= errors
          else if (open.has(group)) fail(group, errors)
        }
        return true
      }
      // What is found inside it belongs to the same groups, so it has to be there before these are complete.
      if (!add(unfinished, (path) => isPresent(data, path.slice(task.object.path.length)), task.inside)) return false
      task.ready = { data, errors }
      for (const group of task.groups) group.waitsFor--
      return [...task.groups].every(settle)
    },
    /** Does the same for items. */
    finishItems: (task: ItemsTask<R>, result: ItemsResult<R>): boolean => {
      const found = openLists.get(task.list)
      if (found?.tasks.delete(task) !== true) return true
      found.ready.set(task.group.start, result)
      if (result.failure !== undefined) {
        // The client learns of it after the items in front of it, and gets none of those behind it.
        found.end = task.group.start + result.items.length
        for (const other of found.tasks) {
          if (other.group.start < found.end) continue
          found.tasks.delete(other)
          dropped.push(other)
        }
      }
      return sendItems(task.list, found)
    },
    /** Completes every open part with these errors. */
    stop: (errors: ReadonlyArray<ResponseError>) => {
      for (const group of open) fail(group, errors)
      for (const list of openLists.keys()) failList(list, errors)
    },
    /** Takes a task that has to start now. */
    next: (): Task<R> | undefined => {
      for (const task of waiting) {
        waiting.delete(task)
        task.isStarted = true
        return task
      }
      for (const [list, found] of openLists) {
        if (found.next >= found.end) continue
        const length = Math.min(list.together, list.length - found.next)
        const task: ItemsTask<R> = { kind: "items", list, group: { start: found.next, length } }
        found.next += length
        found.tasks.add(task)
        // The others get a turn before it starts more.
        openLists.delete(list)
        openLists.set(list, found)
        return task
      }
      return undefined
    },
    takeDropped: () => dropped.splice(0),
    takeUpdate: (): Update => {
      const taken = update
      update = { pending: [], incremental: [], completed: [] }
      return taken
    },
    hasOpen: () => open.size > 0 || openLists.size > 0
  }
}
