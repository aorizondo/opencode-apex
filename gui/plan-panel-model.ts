/**
 * Pure logic of the Desktop plan panel (gui/plan-panel.ts): status buckets and counts, the strip's segments, the sections
 * of the list, the status filter, the duration scale of a card's bars, the dependency lookup, the row's marks and the
 * Stop action of a background process. No host calls, so a test can drive it (test/plan-panel-model.test.ts).
 */

import type { EN } from "./plan-text"

export type Status = "pending" | "in-progress" | "delivered" | "blocked" | "failed" | "skipped"
export type Section = "now" | "next" | "done"
export type Check = "pass" | "fail" | "timeout" | "not-run"

/** The fields of a step that the panel's logic reads. plan.view's steps have more; they pass through unchanged. */
export interface StepLike {
  id: number
  status: Status
  depth: number
  parent?: number
  dependsOn?: number[]
  dependents?: number[]
  durationMs?: number
  check?: Check
  unverified?: boolean
}

/** Statuses in the order the strip and its chips show them. */
export const STATUSES: readonly Status[] = ["delivered", "in-progress", "blocked", "failed", "pending", "skipped"]
export const SECTIONS: readonly Section[] = ["now", "next", "done"]
/** Indent per depth level, in points, capped like the list always was. */
export const INDENT = 12
export const MAX_INDENT_DEPTH = 6

/** Now: in progress, blocked, failed (always open). Next: pending. Done: delivered and skipped (folds). */
export function sectionOf(status: Status): Section {
  if (status === "pending") return "next"
  if (status === "delivered" || status === "skipped") return "done"
  return "now"
}

export function countByStatus(steps: readonly StepLike[]): Record<Status, number> {
  const counts: Record<Status, number> = { pending: 0, "in-progress": 0, delivered: 0, blocked: 0, failed: 0, skipped: 0 }
  for (const step of steps) counts[step.status] += 1
  return counts
}

/** The strip: one segment per status present, in STATUSES order, its share of all steps. */
export function stripSegments(steps: readonly StepLike[]): { status: Status; count: number; share: number }[] {
  const counts = countByStatus(steps)
  return STATUSES.filter((status) => counts[status] > 0).map((status) => ({ status, count: counts[status], share: counts[status] / steps.length }))
}

/** Steps with the filter's status; no filter keeps them all. */
export function applyFilter<T extends StepLike>(steps: readonly T[], filter: Status | null): T[] {
  return filter === null ? [...steps] : steps.filter((step) => step.status === filter)
}

/** A segment or chip pressed: the same status again clears the filter, another status sets it. */
export function nextFilter(current: Status | null, pressed: Status): Status | null {
  return current === pressed ? null : pressed
}

/** The list's sections, each in view order. */
export function sectionsOf<T extends StepLike>(steps: readonly T[]): Record<Section, T[]> {
  const out: Record<Section, T[]> = { now: [], next: [], done: [] }
  for (const step of steps) out[sectionOf(step.status)].push(step)
  return out
}

/** Whole percent of done over total; no steps is 0. */
export function percentOf(done: number, total: number): number {
  return total <= 0 ? 0 : Math.round((done * 100) / total)
}

/** The longest duration of the steps shown together: the bars of that card are drawn against it. At least 1 ms. */
export function durationScale(steps: readonly StepLike[]): number {
  return Math.max(1, ...steps.map((step) => step.durationMs ?? 0))
}

/** A bar's share of the scale, 0 to 1. A step without a duration has no bar. */
export function barShare(durationMs: number | undefined, scale: number): number {
  if (durationMs === undefined) return 0
  return Math.min(1, Math.max(0, durationMs / Math.max(1, scale)))
}

/** The steps a step depends on and the ones that need it, as ids of steps in the plan (a chip is shown only for those). */
export function dependencyLookup(steps: readonly StepLike[], step: StepLike): { dependsOn: number[]; neededBy: number[] } {
  const known = new Set(steps.map((item) => item.id))
  return {
    dependsOn: (step.dependsOn ?? []).filter((id) => known.has(id)),
    neededBy: (step.dependents ?? []).filter((id) => known.has(id)),
  }
}

/**
 * Where a row sits in its card. A parent in the same card indents its child; a parent elsewhere (another section, or
 * filtered out) shows a small "under N" hint instead.
 */
export function placementOf(step: StepLike, cardIDs: ReadonlySet<number>): { indent: number; under?: number } {
  if (step.parent === undefined) return { indent: 0 }
  if (cardIDs.has(step.parent)) return { indent: Math.min(step.depth, MAX_INDENT_DEPTH) * INDENT }
  return { indent: 0, under: step.parent }
}

/** The row's marks: the check result when there is one, and whether Build closed the step without a proof. */
export function rowMarks(step: StepLike): { check?: Check; unverified: boolean } {
  return { check: step.check, unverified: step.unverified === true }
}

/** Where a jump to a step lands: its section, and whether the filter must go (it would hide the step). */
export function jumpPlan(filter: Status | null, step: StepLike): { section: Section; clearFilter: boolean } {
  return { section: sectionOf(step.status), clearFilter: filter !== null && filter !== step.status }
}

/**
 * The Stop action of a background process, as one explicit state machine: idle, asking once, stopping, or failed
 * with the reason. The effect is the RPC the caller runs (`stop`); its answer comes back as `done` or `error`.
 */
export type StopState = { kind: "idle" } | { kind: "ask"; pid: number } | { kind: "busy"; pid: number } | { kind: "failed"; pid: number; error: string }
export type StopEvent = { type: "ask"; pid: number } | { type: "cancel" } | { type: "confirm" } | { type: "done" } | { type: "error"; error: string }

export function stopStep(state: StopState, event: StopEvent): { state: StopState; effect?: { kind: "stop"; pid: number } } {
  if (event.type === "ask") return state.kind === "busy" ? { state } : { state: { kind: "ask", pid: event.pid } }
  if (event.type === "cancel") return state.kind === "busy" ? { state } : { state: { kind: "idle" } }
  if (event.type === "confirm") {
    if (state.kind !== "ask") return { state }
    return { state: { kind: "busy", pid: state.pid }, effect: { kind: "stop", pid: state.pid } }
  }
  if (event.type === "done") return state.kind === "busy" ? { state: { kind: "idle" } } : { state }
  return state.kind === "busy" ? { state: { kind: "failed", pid: state.pid, error: event.error } } : { state }
}

/** The row grid in points: one fixed cell per column; the title is the only flexible one. */
export const ROW = { pad: 12, gap: 8, icon: 14, id: 22, owner: 84, bar: 44, duration: 52, mark: 14 } as const
/** Where the title column starts: an opened row's detail lines up with it. */
export const TITLE_OFFSET = ROW.pad + ROW.icon + ROW.gap + ROW.id + ROW.gap
/** Gantt: the time axis keeps this room on the left (after the labels) and on the right (the scrollbar and the last bar). */
export const GANTT_PAD_LEFT = 6
export const GANTT_PAD_RIGHT = 14

/** The x of time `t` on a chart `width` points wide: `t0` at the left pad, `t1` at the right pad, clamped to both. */
export function ganttX(t: number, t0: number, t1: number, width: number): number {
  const inner = Math.max(1, width - GANTT_PAD_LEFT - GANTT_PAD_RIGHT)
  const span = Math.max(1, t1 - t0)
  return GANTT_PAD_LEFT + Math.min(1, Math.max(0, (t - t0) / span)) * inner
}

/** The chart's width in a panel `panelWidth` wide: the body padding (24), the label column, and room for a scrollbar (12). */
export function ganttChartWidth(panelWidth: number, labelWidth: number): number {
  return Math.max(160, panelWidth - 24 - labelWidth - 12)
}

/** A long path in the middle: `head…tail`, at most `max` characters. */
export function middleEllipsis(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.ceil((max - 1) / 2)
  const tail = max - 1 - head
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`
}

/** A step of the waiting line: who owns it and its state, as plan.view sends them. */
export interface WaitStep extends StepLike {
  owner: "person" | "build" | "subagent"
  ownerState?: string
  specialist?: string
}

/** What the plan waits on, in the server's order: the person's steps as one count, then each open build or subagent step. */
export type WaitPart = { kind: "person"; count: number } | { kind: "build"; id: number } | { kind: "subagent"; id: number; specialist?: string }

export function waitingParts(steps: readonly WaitStep[]): WaitPart[] {
  const people = steps.filter((step) => step.owner === "person").length
  const parts: WaitPart[] = people > 0 ? [{ kind: "person", count: people }] : []
  for (const step of steps) {
    if (step.owner === "person") continue
    if (step.status !== "in-progress" && step.status !== "blocked") continue
    if (step.owner === "build") parts.push({ kind: "build", id: step.id })
    else if (step.ownerState !== "done") parts.push({ kind: "subagent", id: step.id, specialist: step.specialist })
  }
  return parts
}

/** The waiting line in the page language. Empty when the plan waits on nobody. */
export function formatWaiting(parts: readonly WaitPart[], t: Translate): string {
  if (parts.length === 0) return ""
  const items = parts.map((part) =>
    part.kind === "person"
      ? t("waitPeople", { who: t("owner.person"), n: part.count })
      : part.kind === "build"
        ? t("waitStep", { who: t("owner.agent"), id: part.id })
        : t("waitStep", { who: part.specialist ?? t("subagent"), id: part.id }),
  )
  return t("waitHeader", { items: items.join(" · ") })
}

/** A translator of the panel's texts: plan-text.ts `say` for a locale. */
export type Translate = (key: keyof typeof EN, vars?: Record<string, string | number>) => string

/** What the panel's rows lose around the title, in points: the body's 12 + 12 padding, the card's 1 + 1 border, and the row's 12 + 12. */
export const PANEL_CHROME = 24 + 2 + ROW.pad * 2
/** The title keeps at least this much before a column is dropped. */
export const TITLE_MIN = 220

/** The title's width in a panel `panelWidth` wide when the optional columns are `cols`: what the fixed cells and gaps leave. */
export function titleWidth(panelWidth: number, cols: { owner: boolean; bar: boolean }): number {
  const optional = (cols.owner ? ROW.owner : 0) + (cols.bar ? ROW.bar : 0)
  const cells = 5 + (cols.owner ? 1 : 0) + (cols.bar ? 1 : 0)
  const fixed = ROW.icon + ROW.id + ROW.duration + ROW.mark + optional + (cells - 1) * ROW.gap
  return panelWidth - PANEL_CHROME - fixed
}

/**
 * Which optional columns a panel `panelWidth` wide shows, from the title's budget: the owner goes first, then the bar,
 * each when the title would keep TITLE_MIN with it. The width is PanelProps.width (the pane's laid-out width).
 */
export function columnsFor(panelWidth: number): { owner: boolean; bar: boolean } {
  return {
    owner: titleWidth(panelWidth, { owner: true, bar: true }) >= TITLE_MIN,
    bar: titleWidth(panelWidth, { owner: false, bar: true }) >= TITLE_MIN,
  }
}

/**
 * The tick labels as cells of the chart's time axis: `lead` is the space before the first tick, then one cell per tick
 * starting on its gridline and as wide as the spacing to the next one (the last runs to the chart's end). Together they
 * fill `chartWidth` exactly.
 */
export function tickCells(ticks: readonly { t: number }[], t0: number, t1: number, chartWidth: number): { lead: number; cells: { index: number; x: number; width: number }[] } {
  if (ticks.length === 0) return { lead: chartWidth, cells: [] }
  const xs = ticks.map((tick) => ganttX(tick.t, t0, t1, chartWidth))
  const cells = xs.map((x, index) => {
    const next = xs[index + 1]
    return { index, x, width: next === undefined ? chartWidth - x : next - x }
  })
  return { lead: xs[0] ?? chartWidth, cells }
}

/** Closed steps: delivered and skipped. The header and the last card count these; the chips count each status. */
export function closedCounts(steps: readonly StepLike[]): { closed: number; done: number; skipped: number; total: number } {
  const counts = countByStatus(steps)
  return { closed: counts.delivered + counts.skipped, done: counts.delivered, skipped: counts.skipped, total: steps.length }
}

/** The split of the closed steps in words: "7 hechos, 1 saltado" (singular forms for 1). Empty when none is closed. */
export function closedSplitWords(done: number, skipped: number, t: Translate): string {
  const parts: string[] = []
  if (done > 0) parts.push(done === 1 ? t("splitDone1") : t("splitDoneN", { n: done }))
  if (skipped > 0) parts.push(skipped === 1 ? t("splitSkip1") : t("splitSkipN", { n: skipped }))
  return parts.join(", ")
}

/** A duration as a number and its unit, for the duration cell: the number is bold, the unit muted. */
export function durationParts(ms: number, locale: string): { value: string; unit: "h" | "min" | "s" } {
  const decimal = locale.startsWith("es") ? "," : "."
  if (ms >= 3_600_000) return { value: (Math.round((ms / 3_600_000) * 10) / 10).toFixed(1).replace(".", decimal), unit: "h" }
  if (ms >= 60_000) return { value: String(Math.round(ms / 60_000)), unit: "min" }
  return { value: String(Math.round(ms / 1000)), unit: "s" }
}

/** A status whose owner's state is worth a suffix: working or waiting. A closed row shows the owner's name only. */
export function showsState(status: Status): boolean {
  return status === "in-progress" || status === "blocked"
}

/** Markdown with its `#` and `##` headings drawn as `####`, outside fenced code: the kit's heading sizes are too big for the panel. */
export function shiftHeadings(markdown: string): string {
  let fenced = false
  return markdown
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced
        return line
      }
      if (fenced) return line
      return line.replace(/^#{1,2}(?=\s)/, "####")
    })
    .join("\n")
}

/** The width one chip needs: its text at the chip font, plus its padding. */
export const CHIP_CHAR_WIDTH = 6.2
export const CHIP_PAD = 18

/** Whether the labels fit in one row of `available` points with `gap` between them. */
export function chipsFit(labels: readonly string[], available: number, gap: number): boolean {
  const widths = labels.map((text) => Math.ceil(text.length * CHIP_CHAR_WIDTH) + CHIP_PAD)
  const total = widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, labels.length - 1)
  return total <= available
}

/** Gantt geometry in points, one place: the axis header, the label rows (each as tall as its line), the bars inside them. */
export const GANTT_HEADER = 18
export const GANTT_ROW = 24
export const GANTT_BAR_H = 12
/** The top of a label row and the bar of the same index, and the centre line both share. */
export function ganttLineTop(index: number): number {
  return GANTT_HEADER + index * GANTT_ROW
}
export function ganttLineCentre(index: number): number {
  return ganttLineTop(index) + GANTT_ROW / 2
}
export function ganttBarBox(index: number): { y: number; h: number } {
  return { y: ganttLineTop(index) + (GANTT_ROW - GANTT_BAR_H) / 2, h: GANTT_BAR_H }
}
/** A tick label starts this far right of its gridline. */
export const TICK_INSET = 4

/** A row's name: its id and title. The row is pressed by its title; the parent or step chips are beside it. */
export function rowName(id: number, title: string): string {
  return `${id}. ${title}`
}

/** A chip's name says what it does: a parent chip goes to the parent, a step chip goes to that step. */
export function chipName(kind: "parent" | "step", id: number, title: string, t: Translate): string {
  return kind === "parent" ? t("partOfChip", { id, title }) : t("goToStep", { id, title })
}

/** The dot of a status in the strip's chips: pending is solid grey, skipped a hollow ring, the rest solid in their colour. */
export function chipDotOf(status: Status): "solid" | "ring" {
  return status === "skipped" ? "ring" : "solid"
}

/** Whether a line of header text fits `available` points at the header's font (estimated by its length). */
export function textFits(text: string, available: number): boolean {
  return Math.ceil(text.length * CHIP_CHAR_WIDTH) <= available
}

/** The room the header's text has in a pane `panelWidth` wide: the body padding, the ring, the gaps, and the view toggles' own width. */
export function headerRoom(panelWidth: number, modeLabels: readonly string[]): number {
  const toggles = modeLabels.reduce((sum, label) => sum + Math.ceil(label.length * CHIP_CHAR_WIDTH) + 8 + 2, 0)
  return panelWidth - 24 - 30 - 10 - 10 - toggles
}