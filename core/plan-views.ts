/**
 * Plan views (WORKBENCH.md D5, W3): list, compact and Gantt. Pure: no I/O, no DOM.
 *
 * - Mode cycling and parsing: the view the person picked (GUI `Store`, TUI `storage`, MCP App toggle).
 * - `compactRows(view)`: one line per step, for the compact view.
 * - `ganttSvg(layout, opts)`: geometry of the Gantt from the layout of core/plan-gantt.ts. The MCP App draws it
 *   with DOM calls; it never computes geometry in the browser.
 *
 * gui/ and client/ cannot import core/ (Desktop loads gui/ as-is, client/build.mjs does not bundle core/): they
 * keep their own copy of the parts they draw. Keep them in step with this file.
 */
import type { PlanStepStatus, PlanView, PlanViewStep } from "../rpc-ui.js"
import type { GanttLayout } from "./plan-gantt.js"

export const PLAN_VIEW_MODES = ["list", "compact", "gantt"] as const
export type PlanViewMode = (typeof PLAN_VIEW_MODES)[number]

/** Unknown or missing values fall back to the list, the view people had before. */
export function parsePlanViewMode(value: unknown): PlanViewMode {
  return (PLAN_VIEW_MODES as readonly unknown[]).includes(value) ? (value as PlanViewMode) : "list"
}

/** The next view when the person cycles: list → compact → gantt → list. */
export function nextPlanViewMode(mode: PlanViewMode): PlanViewMode {
  return PLAN_VIEW_MODES[(PLAN_VIEW_MODES.indexOf(mode) + 1) % PLAN_VIEW_MODES.length] ?? "list"
}

const ICON: Record<PlanStepStatus, string> = {
  pending: "·",
  "in-progress": "▶",
  delivered: "✓",
  blocked: "⏸",
  failed: "✗",
  skipped: "–",
}

/** `1h 4m`, `3m 12s`, `9s`. Same rule as the TUI panel. */
export function formatDurationMs(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const seconds = total % 60
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3600)
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

export interface CompactRow {
  stepID: number
  depth: number
  status: PlanStepStatus
  /** Status icon, as in the list view. */
  icon: string
  /** `3. Title`. */
  text: string
  /** Owner, unverified flag and duration, joined with ` · `. Empty when there is nothing to say. */
  detail: string
}

function ownerOf(step: PlanViewStep): string {
  if (step.owner === "person") return "you"
  if (step.owner === "build") return "build"
  const who = step.specialist ?? "subagent"
  return step.ownerState ? `${who} (${step.ownerState})` : who
}

/** One line per step, in view order. The depth is kept so the client can indent, with no tree connectors. */
export function compactRows(view: PlanView): CompactRow[] {
  return view.steps.map((step) => {
    const parts = [ownerOf(step)]
    if (step.unverified) parts.push("unverified")
    if (step.durationMs !== undefined) parts.push(formatDurationMs(step.durationMs))
    return {
      stepID: step.id,
      depth: step.depth,
      status: step.status,
      icon: ICON[step.status],
      text: `${step.id}. ${step.title}`,
      detail: parts.filter(Boolean).join(" · "),
    }
  })
}

export interface GanttSvgOptions {
  /** Width of the drawing in its own units (the SVG scales it to the container). */
  width: number
  /** Height of one row. Default 24. */
  rowHeight?: number
  /** Width of the label column. Default 130. */
  labelWidth?: number
  /** Labels longer than this are cut with an ellipsis. Default 22. */
  labelChars?: number
}

export interface GanttSvgBar {
  kind: "run" | "blocked"
  x: number
  w: number
  /** The closed blocked total, drawn as one segment before the open wait. */
  approx?: boolean
}

export interface GanttSvgRow {
  stepID: number
  /** `#id title`, indented by depth, cut to labelChars. */
  label: string
  status: PlanStepStatus
  y: number
  /** Empty for a step that never started. */
  bars: GanttSvgBar[]
}

export interface GanttSvg {
  width: number
  height: number
  labelWidth: number
  rowHeight: number
  ticks: { x: number; label: string }[]
  rows: GanttSvgRow[]
  /** Set when a row has no bar and the person should know why (older plans, or an empty plan). */
  note?: string
}

/** The header band above the rows, for the tick labels. */
const HEADER = 18
/** The narrowest bar, so a short segment stays visible. */
const MIN_BAR = 2

const round = (value: number): number => Math.round(value * 10) / 10
const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`)

/** Geometry of the Gantt: x/y/w numbers and the text of each label. Pure: the same layout always gives the same drawing. */
export function ganttSvg(layout: GanttLayout, opts: GanttSvgOptions): GanttSvg {
  const rowHeight = opts.rowHeight ?? 24
  const labelWidth = opts.labelWidth ?? 130
  const labelChars = opts.labelChars ?? 22
  const chartX = labelWidth
  const chartW = Math.max(10, opts.width - labelWidth - 8)
  const span = Math.max(1, layout.t1 - layout.t0)
  const xAt = (t: number): number => chartX + Math.min(1, Math.max(0, (t - layout.t0) / span)) * chartW
  const bar = (kind: GanttSvgBar["kind"], from: number, to: number, approx?: boolean): GanttSvgBar => {
    const x = Math.min(xAt(from), chartX + chartW - MIN_BAR)
    const b: GanttSvgBar = { kind, x: round(x), w: round(Math.max(MIN_BAR, xAt(to) - x)) }
    if (approx) b.approx = true
    return b
  }

  const rows: GanttSvgRow[] = layout.rows.map((row, index) => {
    const bars: GanttSvgBar[] = []
    if (row.start !== undefined) {
      bars.push(bar("run", row.start, row.end ?? layout.t1))
      const approxAt = row.blockedApproxIndex ?? (row.blockedApprox ? 0 : -1)
      row.blocked.forEach(([from, to], index) => bars.push(bar("blocked", from, to, index === approxAt)))
    }
    const indent = "  ".repeat(Math.min(row.depth, 3))
    return {
      stepID: row.stepID,
      label: clip(`${indent}${row.label}`, labelChars),
      status: row.status,
      y: HEADER + index * rowHeight,
      bars,
    }
  })

  const ticks = layout.ticks.map((tick) => ({ x: round(xAt(tick.t)), label: tick.label }))
  const neverStarted = layout.rows.filter((row) => row.start === undefined).length
  let note: string | undefined
  if (layout.rows.length === 0) note = "The plan has no steps yet."
  else if (neverStarted > 0) note = `${neverStarted} of ${layout.rows.length} steps have no start time (older plan): no bar`

  return {
    width: opts.width,
    height: HEADER + Math.max(1, rows.length) * rowHeight + 4,
    labelWidth,
    rowHeight,
    ticks,
    rows,
    ...(note ? { note } : {}),
  }
}
