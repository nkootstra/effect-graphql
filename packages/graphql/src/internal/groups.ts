/**
 * Follows which parts of a response are announced, what they still wait for,
 * and what the client gets next. It runs nothing itself.
 *
 * A `@defer` of one object is a group. What it selects is divided into tasks,
 * which run once, also when several groups need them. A group arrives when all
 * its tasks are ready, and fails when one of them does.
 */
import type { CompletedPart, LaterObject, Path, PartData, PartResult, PendingPart } from "./delivery.ts"
import type { ResponseError, ResponseMap, ResponseValue } from "./execution.ts"
import type { DeferUse, Selection } from "./operation.ts"

interface Group {
  readonly key: string
  readonly path: Path
  readonly label: string | undefined
  /** The groups that are announced when this one has arrived. */
  readonly inside: Array<Group>
  /** What it needs that the client does not have yet. */
  readonly tasks: Set<Task>
  /** How many of these are not ready. */
  waitsFor: number
  /** Present once it is announced. */
  id: string | undefined
  /** Why it has to fail as soon as it is announced, when a task of it failed before that. */
  failure: ReadonlyArray<ResponseError> | undefined
  /** Whether it, or one around it, has failed. Nothing is added to it then. */
  isFailed: boolean
}

/** Fields of one object that run together. */
export interface Task {
  readonly object: LaterObject
  readonly selected: ReadonlyArray<Selection>
  /** Those that still need it. Without any, nothing has to run it. */
  readonly groups: Set<Group>
  isStarted: boolean
  ready: { readonly data: ResponseMap; readonly errors: ReadonlyArray<ResponseError> } | undefined
}

interface GroupsOptions {
  /** Counts the work of announcing a part, and says whether the request may still do it. */
  readonly canAnnounce: (label: string | undefined, path: Path) => boolean
  /** Does the same for fields that several groups share, or that are deeper than the place of their group. */
  readonly canShare: (subPath: Path, others: number) => boolean
}

/** What the next result has, in the order in which the client reads it. */
export interface Update {
  readonly pending: Array<PendingPart>
  readonly incremental: Array<PartData>
  readonly completed: Array<CompletedPart>
}

/** Whether an object of this result is still there. A null can have replaced it, or a value around it. */
const isPresent = (data: ResponseMap, path: Path): boolean => {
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

export const makeGroups = ({ canAnnounce, canShare }: GroupsOptions) => {
  const known = new Map<string, Group>()
  const open = new Set<Group>()
  /** Tasks of announced groups that nothing has started. */
  const waiting = new Set<Task>()
  /** Tasks that no group needs any more, although something may have started them. */
  const dropped: Array<Task> = []
  const roots: Array<Group> = []
  let ids = 0
  let update: Update = { pending: [], incremental: [], completed: [] }

  const groupOf = (use: DeferUse, path: Path): Group => {
    const place = cut(path, use.depth)
    const key = `${use.number} ${JSON.stringify(place)}`
    const found = known.get(key)
    if (found !== undefined) return found
    const around = use.around && groupOf(use.around, path)
    const group: Group = {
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
    if (around === undefined) roots.push(group)
    else around.inside.push(group)
    return group
  }

  /** Adds what comes later for these objects, as far as they are in `data`, which is at `base`. It stops when the request may not do more. */
  const add = (objects: ReadonlyArray<LaterObject>, data: ResponseMap, base: Path): boolean => {
    for (const object of objects) {
      const { later, path } = object
      if (!isPresent(data, path.slice(base.length))) continue
      for (const { part: { uses }, selected } of later) {
        const groups = new Set(uses.map((use) => groupOf(use, path)).filter(({ isFailed }) => !isFailed))
        if (groups.size === 0) continue
        const nearest = [...groups].reduce((most, group) => Math.max(most, group.path.length), 0)
        if ((groups.size > 1 || nearest < path.length) && !canShare(path.slice(nearest), groups.size - 1)) return false
        const task: Task = { object, selected, groups, isStarted: false, ready: undefined }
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
  const withTasks = (groups: ReadonlyArray<Group>): ReadonlyArray<Group> =>
    groups.flatMap((group) => {
      if (group.tasks.size > 0) return [group]
      known.delete(group.key)
      return withTasks(group.inside)
    })

  const needNoMore = (group: Group) => {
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

  const close = (group: Group, errors?: ReadonlyArray<ResponseError>) => {
    open.delete(group)
    if (group.id !== undefined) update.completed.push({ id: group.id, ...(errors === undefined ? {} : { errors }) })
  }

  const fail = (group: Group, errors: ReadonlyArray<ResponseError>) => {
    group.isFailed = true
    close(group, errors)
    needNoMore(group)
  }

  /** Sends what a task has, for the open group whose place is nearest to it. */
  const send = ({ groups, object: { path }, ready }: Task, arrived: Group) => {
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

  /** Announces these groups. Some have nothing left to wait for, because another group needed the same. */
  const announce = (groups: ReadonlyArray<Group>): boolean => {
    for (const group of groups) {
      group.id = String(ids++)
      open.add(group)
      update.pending.push({ id: group.id, path: group.path, ...(group.label === undefined ? {} : { label: group.label }) })
      for (const task of group.tasks) if (!task.isStarted) waiting.add(task)
    }
    return groups.every(settle)
  }

  /** Completes a group that has nothing left to wait for. It stays open when the request may not announce what is inside it. */
  const settle = (group: Group): boolean => {
    if (!open.has(group)) return true
    if (group.failure !== undefined) {
      fail(group, group.failure)
      return true
    }
    if (group.waitsFor > 0) return true
    // The client gets each of these once, also when other groups need it. The task still knows those, because `send` looks for the nearest.
    for (const task of group.tasks) for (const other of task.groups) if (other !== group) other.tasks.delete(task)
    const inside = withTasks(group.inside)
    if (!inside.every(({ label, path }) => canAnnounce(label, path))) return false
    for (const task of group.tasks) send(task, group)
    close(group)
    known.delete(group.key)
    return announce(inside)
  }

  return {
    /** Adds the objects of the first result, and announces the parts that do not wait for another one. Gives false when the request may not do that. */
    begin: (objects: ReadonlyArray<LaterObject>, data: ResponseMap): boolean => {
      if (!add(objects, data, [])) return false
      const first = withTasks(roots)
      return first.every(({ label, path }) => canAnnounce(label, path)) && announce(first)
    },
    /** Takes the result of a task. Gives false when the request may not do what follows from it. What is open then did not arrive. */
    finish: (task: Task, { data, errors, unfinished }: PartResult): boolean => {
      if (task.groups.size === 0) return true
      if (data === null) {
        for (const group of task.groups) {
          if (group.id === undefined) group.failure ??= errors
          else if (open.has(group)) fail(group, errors)
        }
        return true
      }
      // What is found inside it belongs to the same groups, so it has to be there before these are complete.
      if (!add(unfinished, data, task.object.path)) return false
      task.ready = { data, errors }
      for (const group of task.groups) group.waitsFor--
      return [...task.groups].every(settle)
    },
    /** Completes every open part with these errors. */
    stop: (errors: ReadonlyArray<ResponseError>) => {
      for (const group of open) fail(group, errors)
    },
    /** Takes a task that has to start now. */
    next: (): Task | undefined => {
      for (const task of waiting) {
        waiting.delete(task)
        task.isStarted = true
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
    hasOpen: () => open.size > 0
  }
}
