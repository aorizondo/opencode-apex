/**
 * Gantt of the plan (WORKBENCH.md §1 D5): the layout is computed once here; GUI, TUI and MCP App only draw it.
 *
 * - `planGantt(view, now, opts)`: pure. Turns a `PlanView` (rpc-ui.ts) into a time axis, ticks and one row per
 *   step with its run segment (`start`..`end`) and blocked segments.
 * - `ganttText(layout, width)`: plain-text renderer for the TUI (`█` run, `░` blocked, `·` idle).
 *
 * Data limits (see plan.ts `timed`):
 * - plan.ts keeps the closed blocked total (`blockedMs`) and the open wait (`blockedAt`). The open wait is drawn
 *   as a real segment from `blockedAt` to the bar's end. The closed total is drawn as one approximated segment
 *   right before `blockedAt` (or, with no open wait, ending at the step's end, or the plan's end while open),
 *   and the row gets `blockedApprox`. Without a total in `opts.blockedMs` there is no closed segment.
 * - Reopening a step keeps `startedAt` and clears `finishedAt`: the gap between close and reopen is lost; the
 *   bar runs from the first start to now (open).
 * - Steps that never started have no `startedAt`: their row is kept, without a bar.
 */
import type { PlanView, PlanViewStep } from "../rpc-ui.js"

/** Blocked or run segment, [start, end] in epoch ms. */
export type GanttSpan = [number, number]

export interface GanttTick {
  /** Epoch ms of the tick. */
  t: number
  /** Offset from t0 in the tick unit, e.g. "+0s", "+15m", "+2h", "+3d". */
  label: string
}

export interface GanttRow {
  stepID: number
  /** `#id title`. The renderer truncates it to fit. */
  label: string
  status: PlanViewStep["status"]
  /** startedAt. Absent if the step never started: no bar. */
  start?: number
  /** finishedAt. Absent while the bar is open (running, or started and not closed): it runs to layout.t1. */
  end?: number
  /** Blocked segments inside the bar. */
  blocked: GanttSpan[]
  depth: number
  /** True when a blocked segment is approximated from the total only (no real intervals). */
  blockedApprox?: boolean
  /** Index in `blocked` of the approximated segment. Only with `blockedApprox`. */
  blockedApproxIndex?: number
}

export interface GanttLayout {
  /** Root session of the plan. Not in PlanView: passed by the caller, "" by default. */
  rootID: string
  /** Plan creation (or the earliest start, if earlier). */
  t0: number
  /** closedAt if the plan is closed, else now. Always > t0. */
  t1: number
  ticks: GanttTick[]
  rows: GanttRow[]
}

export interface GanttOptions {
  /** Root session of the plan. */
  rootID?: string
  /** Closed blocked time per step, in ms, by step id. Only the total is known: see the header. */
  blockedMs?: Record<number, number>
}

/** Tick units, smallest first. The label letter is the unit. */
const UNITS: Array<[number, string]> = [
  [1_000, "s"], [2_000, "s"], [5_000, "s"], [10_000, "s"], [15_000, "s"], [30_000, "s"],
  [60_000, "m"], [120_000, "m"], [300_000, "m"], [600_000, "m"], [900_000, "m"], [1_800_000, "m"],
  [3_600_000, "h"], [7_200_000, "h"], [10_800_000, "h"], [21_600_000, "h"], [43_200_000, "h"],
  [86_400_000, "d"], [172_800_000, "d"], [604_800_000, "d"], [1_209_600_000, "d"], [2_592_000_000, "d"],
  [7_776_000_000, "d"], [31_536_000_000, "d"],
]
/** Milliseconds per label letter, for the offset in the tick label. */
const LETTER_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }
/** At most this many tick intervals across the axis. */
const MAX_TICK_INTERVALS = 8

/** Smallest unit that keeps the axis within MAX_TICK_INTERVALS intervals. */
function ticksFor(t0: number, t1: number): GanttTick[] {
  const span = t1 - t0
  const [unit, letter] = UNITS.find(([ms]) => span / ms <= MAX_TICK_INTERVALS) ?? UNITS[UNITS.length - 1]!
  const perLetter = LETTER_MS[letter]!
  const ticks: GanttTick[] = []
  for (let t = t0; t <= t1; t += unit) ticks.push({ t, label: `+${Math.round((t - t0) / perLetter)}${letter}` })
  return ticks
}

function rowOf(step: PlanViewStep, t1: number, blockedMs: number | undefined): GanttRow {
  const row: GanttRow = {
    stepID: step.id,
    label: `#${step.id} ${step.title}`,
    status: step.status,
    blocked: [],
    depth: step.depth,
  }
  // Never started: no bar. Kept in the rows so the list matches the plan.
  if (step.startedAt === undefined) return row
  row.start = step.startedAt
  if (step.finishedAt !== undefined) row.end = step.finishedAt
  const end = row.end ?? t1
  const waitAt = step.blockedAt
  if (waitAt !== undefined && waitAt >= row.start && waitAt < end) {
    // Open wait: a real segment up to the bar's end. The closed total before it is approximated right before it.
    const before = Math.min(blockedMs ?? 0, waitAt - row.start)
    if (before > 0) {
      row.blocked.push([waitAt - before, waitAt])
      row.blockedApprox = true
      row.blockedApproxIndex = 0
    }
    row.blocked.push([waitAt, end])
    return row
  }
  if (blockedMs !== undefined && blockedMs > 0) {
    // One approximated segment, ending at the step's end (or the plan's end while open), clipped to the bar.
    const length = Math.min(blockedMs, end - row.start)
    if (length > 0) {
      row.blocked.push([end - length, end])
      row.blockedApprox = true
      row.blockedApproxIndex = 0
    }
  }
  return row
}

/** Layout of the plan's Gantt. Pure: `now` is passed in. */
export function planGantt(view: PlanView, now: number, opts: GanttOptions = {}): GanttLayout {
  const starts = view.steps.map((step) => step.startedAt).filter((t): t is number => t !== undefined)
  const t0 = Math.min(view.createdAt, ...starts)
  const t1 = Math.max(view.closedAt ?? now, t0 + 1)
  const rows = view.steps.map((step) => rowOf(step, t1, opts.blockedMs?.[step.id] ?? step.blockedMs))
  return { rootID: opts.rootID ?? "", t0, t1, ticks: ticksFor(t0, t1), rows }
}

/** One character per status, in the label column. */
const MARK: Record<PlanViewStep["status"], string> = {
  pending: " ",
  "in-progress": ">",
  delivered: "✓",
  blocked: "!",
  failed: "✗",
  skipped: "-",
}

const clip = (text: string, width: number): string =>
  text.length <= width ? text.padEnd(width) : `${text.slice(0, Math.max(0, width - 1))}…`

/**
 * Plain-text Gantt, `width` columns wide: a label column (about 30% of width, 8..40) and a chart. Two header lines
 * (tick labels and tick marks), then one line per row. `█` run, `░` blocked, `·` idle.
 */
export function ganttText(layout: GanttLayout, width: number): string[] {
  const labelW = Math.max(8, Math.min(40, Math.floor(width * 0.3)))
  const cols = Math.max(10, width - labelW - 1)
  const span = layout.t1 - layout.t0
  const col = (t: number): number => Math.min(cols, Math.max(0, Math.floor(((t - layout.t0) / span) * cols)))
  const fill = (cells: string[], a: number, b: number, ch: string): void => {
    // At least one cell, so short segments stay visible.
    const c0 = Math.min(cols - 1, col(a))
    const c1 = Math.min(cols, Math.max(c0 + 1, col(b)))
    for (let c = c0; c < c1; c++) cells[c] = ch
  }

  const pad = " ".repeat(labelW + 1)
  const labels = Array<string>(cols).fill(" ")
  const marks = Array<string>(cols).fill(" ")
  let nextFree = 0
  for (const tick of layout.ticks) {
    const at = Math.min(col(tick.t), cols - 1)
    const pos = Math.min(at, cols - tick.label.length)
    marks[at] = "|"
    if (pos < nextFree) continue
    for (let i = 0; i < tick.label.length; i++) labels[pos + i] = tick.label[i]!
    nextFree = pos + tick.label.length + 1
  }
  const lines = [pad + labels.join(""), pad + marks.join("")]

  for (const row of layout.rows) {
    const cells = Array<string>(cols).fill("·")
    if (row.start !== undefined) {
      fill(cells, row.start, row.end ?? layout.t1, "█")
      for (const [s, e] of row.blocked) fill(cells, s, e, "░")
    }
    const indent = "  ".repeat(Math.min(row.depth, Math.floor(labelW / 4)))
    lines.push(clip(`${MARK[row.status]} ${indent}${row.label}`, labelW) + " " + cells.join(""))
  }
  return lines
}
