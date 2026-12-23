/**
 * `todowrite` over the plan (plan.todoAlias, 2.4.12). Pure: no I/O.
 *
 * OpenCode's own `todowrite` takes a flat list of `{ content, status }` and shows the input of the last completed call
 * in its sidebar. apex registers a tool with the same name and input shape that keeps that list as the session's plan, so
 * a model that knows `todowrite` uses the plan, and the sidebar (which reads the call's input) shows what the model sent.
 *
 * A flat list cannot say what a plan says (parents, dependencies, files, checks, child sessions, NEEDS, verified), so
 * mapping it onto an existing plan never replaces the plan. The rules (docs/design/PLAN.md, «todowrite»):
 *   1. Items match steps by title (case, spacing and end punctuation ignored), each step once, in order.
 *   2. A matched step takes the item's status, except that a flat `pending` or `in_progress` never overrides what apex
 *      itself set and a list cannot express: `blocked` (NEEDS), `failed`, or `in-progress` with a child session working.
 *   3. An unmatched item becomes a new root step, placed after the step of the item before it.
 *   4. A step missing from the list is kept, unless it is plain: pending, no parent or children, no dependencies either
 *      way, no files, check or child session. Plain pending steps are what "remove it from the list" means; everything
 *      else leaves only by `cancelled` (skipped).
 *   5. Nothing else on a step changes: its place in the tree, links, files, check, result and notes stay.
 * No plan, or a finished one, starts a new plan whose goal is the first item.
 */
import { createPlan, isFinished, orderedSteps, patchStep, type PlanState, type PlanStep, type StepStatus } from "./plan-tree.js"

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled"
export interface Todo {
  content: string
  status: TodoStatus
}

const TODO_STATUSES: readonly TodoStatus[] = ["pending", "in_progress", "completed", "cancelled"]

export const TODO_TO_STEP: Record<TodoStatus, StepStatus> = {
  pending: "pending",
  in_progress: "in-progress",
  completed: "delivered",
  cancelled: "skipped",
}

/** What the list shows for a step. `blocked` and `failed` are open work the list calls pending. */
export const STEP_TO_TODO: Record<StepStatus, TodoStatus> = {
  pending: "pending",
  "in-progress": "in_progress",
  delivered: "completed",
  blocked: "pending",
  failed: "pending",
  skipped: "cancelled",
}

const normal = (text: string): string =>
  text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s.:;,!]+$/g, "")
    .trim()

/** The input as the native tool takes it; anything malformed is dropped item by item. */
export function parseTodos(value: unknown): Todo[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const content = typeof (item as { content?: unknown })?.content === "string" ? (item as { content: string }).content.trim() : ""
    if (!content) return []
    const status = (item as { status?: unknown }).status
    return [{ content, status: TODO_STATUSES.includes(status as TodoStatus) ? (status as TodoStatus) : "pending" }]
  })
}

/** The plan as a flat list, in view order (a child right after its parent). */
export function todosOf(plan: PlanState): Todo[] {
  return orderedSteps(plan).map(({ step }) => ({ content: step.title, status: STEP_TO_TODO[step.status] }))
}

/** Same wording as the native tool's result, so a model sees what it expects. */
export function summarizeTodos(todos: readonly Todo[]): string {
  if (todos.length === 0) return "Todos cleared"
  const count = (status: TodoStatus) => todos.filter((todo) => todo.status === status).length
  const counts = [
    `${count("completed")}/${todos.length} completed`,
    ...(["in_progress", "pending", "cancelled"] as const).flatMap((status) => (count(status) ? [`${count(status)} ${status.replace("_", " ")}`] : [])),
  ].join(", ")
  const active = todos.filter((todo) => todo.status === "in_progress").map((todo) => JSON.stringify(todo.content))
  return `Todos updated: ${counts}${active.length ? `. In progress: ${active.join(", ")}` : ""}`
}

/** A step a flat list can fully express and drop: nothing hangs on it. */
function plain(plan: PlanState, step: PlanStep): boolean {
  return (
    step.status === "pending" &&
    step.parent === undefined &&
    !step.dependsOn?.length &&
    !step.files?.length &&
    !step.check &&
    !step.childSessionID &&
    !step.attemptID &&
    !step.verifiedNote &&
    !step.checked &&
    !plan.steps.some((other) => other.parent === step.id || other.dependsOn?.includes(step.id))
  )
}

/** Whether a flat `status` may overwrite the step's: apex-owned states the list cannot express are kept. */
function mayOverride(step: PlanStep, status: TodoStatus): boolean {
  if (status === "completed" || status === "cancelled") return true
  if (step.status === "blocked" || step.status === "failed") return false
  if (status === "pending" && step.status === "in-progress" && step.childSessionID) return false
  return true
}

const goalOf = (todos: readonly Todo[]): string => {
  const first = (todos.find((todo) => todo.status === "in_progress") ?? todos[0])?.content ?? "Todo list"
  return first.length > 100 ? `${first.slice(0, 99)}…` : first
}

/**
 * The plan after a `todowrite` call. `undefined` means the list is empty and nothing of the plan has to stay.
 * `existing` that is missing or finished is replaced by a new plan (like `apex_plan_set` does).
 */
export function applyTodos(existing: PlanState | undefined, todos: readonly Todo[], now: number = Date.now()): PlanState | undefined {
  if (!existing || (existing.steps.every((step) => isFinished(step.status)) && todos.length > 0)) {
    if (todos.length === 0) return undefined
    let plan = createPlan({ goal: goalOf(todos), steps: todos.map((todo) => ({ title: todo.content })) }, now)
    for (const [index, todo] of todos.entries()) {
      if (todo.status !== "pending") plan = patchStep(plan, index + 1, { status: TODO_TO_STEP[todo.status] }, now)
    }
    return plan
  }

  let plan = existing
  const used = new Set<number>()
  const byTitle = new Map<string, number[]>()
  for (const step of plan.steps) byTitle.set(normal(step.title), [...(byTitle.get(normal(step.title)) ?? []), step.id])
  // Rule 1: each item takes the first unused step with the same title.
  const matched: (number | undefined)[] = todos.map((todo) => {
    const id = (byTitle.get(normal(todo.content)) ?? []).find((candidate) => !used.has(candidate))
    if (id !== undefined) used.add(id)
    return id
  })

  // Rule 2: statuses of matched steps.
  for (const [index, todo] of todos.entries()) {
    const id = matched[index]
    if (id === undefined) continue
    const step = plan.steps.find((s) => s.id === id)!
    const status = TODO_TO_STEP[todo.status]
    if (step.status !== status && mayOverride(step, todo.status)) plan = patchStep(plan, id, { status }, now)
  }

  // Rule 4: plain pending steps missing from the list are what removal means.
  const drop = new Set(plan.steps.filter((step) => !used.has(step.id) && plain(plan, step)).map((step) => step.id))
  if (drop.size > 0) plan = { ...plan, steps: plan.steps.filter((step) => !drop.has(step.id)) }

  // Rule 3: new items, each after the step of the item before it (or last).
  let lastID = Math.max(plan.lastID ?? 0, ...plan.steps.map((step) => step.id), ...existing.steps.map((step) => step.id))
  let anchor: number | undefined
  for (const [index, todo] of todos.entries()) {
    const id = matched[index]
    if (id !== undefined) {
      anchor = id
      continue
    }
    lastID += 1
    const step: PlanStep = { id: lastID, title: todo.content, status: "pending", updatedAt: now }
    const at = anchor !== undefined ? plan.steps.findIndex((s) => s.id === anchor) + 1 : plan.steps.length
    const steps = [...plan.steps]
    steps.splice(at <= 0 ? steps.length : at, 0, step)
    plan = { ...plan, steps, lastID }
    if (todo.status !== "pending") plan = patchStep(plan, lastID, { status: TODO_TO_STEP[todo.status] }, now)
    anchor = lastID
  }

  if (plan.steps.length === 0) return undefined
  // Open work reopens a plan that had closed itself.
  const open = plan.steps.some((step) => step.status === "pending" || step.status === "in-progress")
  if (!plan.active && open) {
    const { closedAt: _closedAt, ...rest } = plan
    plan = { ...rest, active: true }
  }
  return { ...plan, lastID: Math.max(lastID, plan.lastID ?? 0), version: existing.version + 1, updatedAt: now }
}
