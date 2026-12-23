/**
 * Plan bar, the pure part (plan.bar, 2.4.12): what fits in a narrow column beside the conversation. The TUI
 * (client/tui-plan.tsx) draws it in the `sidebar.content` slot. This module imports nothing (client/build.mjs
 * transforms it alone; Desktop loads gui/ as-is), and the shapes are copies of rpc-ui.ts PlanView.
 *
 * The bar is invisible without a plan (`barRows` answers nothing) and when every step is finished it shrinks to its
 * header, so a long conversation is not pushed down by a closed plan.
 */

export type BarStatus = "pending" | "in-progress" | "delivered" | "blocked" | "failed" | "skipped"

export interface BarStep {
  id: number
  title: string
  status: BarStatus
  depth: number
  owner?: "person" | "build" | "subagent"
  ownerState?: string
  specialist?: string
  unverified?: boolean
  check?: "pass" | "fail" | "timeout" | "not-run"
  waitingOn?: number[]
}

export interface BarView {
  goal: string
  steps: BarStep[]
  progress: { done: number; total: number }
  createdAt: number
  closedAt?: number
  elapsedMs: number
  now: number
}

/** One line of the bar: a mark, text and what to tell it apart by (the colour is the client's choice of `tone`). */
export interface BarRow {
  text: string
  tone: "muted" | "base" | "active" | "good" | "warn" | "bad"
}

const MARK: Record<BarStatus, string> = { pending: "·", "in-progress": "▶", delivered: "✓", blocked: "⏸", failed: "✗", skipped: "–" }

export const clip = (text: string, width: number): string => (text.length <= width ? text : `${text.slice(0, Math.max(1, width - 1))}…`)

/** «3m 12s», «1h 4m». */
export function barDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${total % 60}s`
  return `${total % 60}s`
}

const finished = (status: BarStatus): boolean => status === "delivered" || status === "skipped"

/** The step's state in one word of its own, only when it says something the mark does not (verified, NEEDS...). */
export function stepNote(step: BarStep): string {
  if (step.ownerState === "needs") return `${step.specialist ?? "subagent"} NEEDS`
  if (step.owner === "person" && !finished(step.status)) return "waiting on you"
  if (step.check === "pass") return "verified"
  if (step.check === "fail" || step.check === "timeout") return "check failed"
  if (step.check === "not-run") return "check not run"
  if (step.status === "in-progress" && step.owner === "subagent") return `${step.specialist ?? "subagent"}${step.ownerState ? ` · ${step.ownerState}` : ""}`
  if (step.unverified) return "unverified"
  return ""
}

const toneOf = (step: BarStep): BarRow["tone"] => {
  if (step.status === "failed" || step.check === "fail" || step.check === "timeout") return "bad"
  if (step.ownerState === "needs" || step.status === "blocked" || step.check === "not-run") return "warn"
  if (step.status === "in-progress") return "active"
  if (finished(step.status)) return "good"
  return "base"
}

/**
 * The rows of the bar, `width` columns, at most `max` step rows. Order of interest: the active step, the steps that
 * need someone, the ready steps (open, waiting on nothing), then the rest of the open ones; with room left, the last
 * finished steps (up to 3). All finished: the header only. Children are shown with the depth of the tree, capped. Null: no plan (nothing is drawn).
 */
export function barRows(view: BarView | null | undefined, width: number, max = 8): BarRow[] | null {
  if (!view || view.steps.length === 0) return null
  const { done, total } = view.progress
  const time = barDuration((view.closedAt ?? view.now) - view.createdAt)
  const rows: BarRow[] = [{ text: clip(`Plan ${done}/${total} · ${time}${view.closedAt !== undefined ? " · closed" : ""}`, width), tone: "base" }]
  if (view.goal) rows.push({ text: clip(view.goal, width), tone: "muted" })
  const open = view.steps.filter((step) => !finished(step.status))
  // Everything finished: the header says it. A closed plan must not take room from the conversation.
  if (open.length === 0) return rows
  const rank = (step: BarStep): number =>
    step.status === "in-progress" ? 0 : step.ownerState === "needs" || step.status === "blocked" || step.status === "failed" ? 1 : (step.waitingOn?.length ?? 0) === 0 ? 2 : 3
  const picked = [...open].sort((a, b) => rank(a) - rank(b) || a.id - b.id).slice(0, max)
  // Spare room: the latest finished steps, so «verified» and what just closed stay visible.
  const done_ = view.steps.filter((step) => finished(step.status)).sort((a, b) => b.id - a.id)
  picked.push(...done_.slice(0, Math.max(0, Math.min(3, max - picked.length))))
  // Back to plan order, so the tree reads as the plan does.
  for (const step of picked.sort((a, b) => a.id - b.id)) {
    const indent = "  ".repeat(Math.min(step.depth, 3))
    const note = stepNote(step)
    rows.push({ text: clip(`${indent}${MARK[step.status]} ${step.id}. ${step.title}${note ? ` · ${note}` : ""}`, width), tone: toneOf(step) })
  }
  if (open.length > max) rows.push({ text: clip(`+${open.length - max} more open`, width), tone: "muted" })
  return rows
}
