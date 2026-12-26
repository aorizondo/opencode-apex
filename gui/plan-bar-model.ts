/**
 * Plan bar, the pure part (plan.bar, 2.4.12): what fits in a narrow column beside the conversation. The TUI
 * (client/tui-plan.tsx) draws it in the `sidebar.content` slot. This module imports only the text and language files next
 * to it (client/build.mjs transforms it alone; Desktop loads gui/ as-is), and the shapes are copies of rpc-ui.ts PlanView.
 * Every text takes the interface language (`locale`) and comes from gui/plan-text.ts.
 *
 * The bar is invisible without a plan (`barRows` answers nothing) and when every step is finished it shrinks to its
 * header, so a long conversation is not pushed down by a closed plan.
 */

import { formatDuration } from "./i18n"
import { say } from "./plan-text"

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

/** «3 min», «1 h 04 min», «42 s». */
export const barDuration = (ms: number, locale = ""): string => formatDuration(locale, ms)

const finished = (status: BarStatus): boolean => status === "delivered" || status === "skipped"

/** The words of a subagent's state (`generating`, `idle`, `needs`, `done`); another word stays as the server wrote it. */
export function stateWord(state: string, locale = ""): string {
  return state === "generating" || state === "idle" || state === "needs" || state === "done" ? say(locale, `state.${state}`) : state
}

/** The step's state in a few words of its own, only when it says something the mark does not (verified, needs an answer...). */
export function stepNote(step: BarStep, locale = ""): string {
  const who = step.specialist ?? say(locale, "subagent")
  if (step.ownerState === "needs") return say(locale, "needsNote", { who })
  if (step.owner === "person" && !finished(step.status)) return say(locale, "waitingOnYou")
  if (step.check === "pass") return say(locale, "verified")
  if (step.check === "fail" || step.check === "timeout") return say(locale, "checkFailed")
  if (step.check === "not-run") return say(locale, "checkNotRun")
  if (step.status === "in-progress" && step.owner === "subagent") return step.ownerState ? say(locale, "ownerStateDot", { who, state: stateWord(step.ownerState, locale) }) : who
  if (step.unverified) return say(locale, "unverified")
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
export function barRows(view: BarView | null | undefined, width: number, max = 8, locale = ""): BarRow[] | null {
  if (!view || view.steps.length === 0) return null
  const { done, total } = view.progress
  const time = barDuration((view.closedAt ?? view.now) - view.createdAt, locale)
  const rows: BarRow[] = [{ text: clip(say(locale, view.closedAt !== undefined ? "barHeaderClosed" : "barHeader", { done, total, time }), width), tone: "base" }]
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
    const note = stepNote(step, locale)
    rows.push({ text: clip(`${indent}${MARK[step.status]} ${step.id}. ${step.title}${note ? ` · ${note}` : ""}`, width), tone: toneOf(step) })
  }
  if (open.length > max) rows.push({ text: clip(say(locale, "barMore", { count: open.length - max }), width), tone: "muted" })
  return rows
}
