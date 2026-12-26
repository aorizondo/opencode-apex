/**
 * Pure helpers of the TUI memory tab (client/tui-wb-memory.tsx, WORKBENCH.md §3 W11): the shapes of the memory RPC
 * replies, cycles, "no data yet" for null metrics, the interval text, the project-scope notice, label text, restore
 * choices, the line diff shown before an edit, and the row mark. No Solid, no RPC, no `@opentui/*`: the tab draws them,
 * and test/wb-memory-ui.test.ts reads them.
 *
 * Shapes are declared here, not imported from core/, because client/build.mjs does not bundle core/.
 */

import { formatNumber, sayCount } from "../gui/i18n.js"
import { say } from "./tui-wb-text.js"

export type MemoryScope = "global" | "project"
export type MemoryState = "all" | "active" | "superseded" | "stale"
export type MemorySort = "recent" | "deliveries" | "title"
export const MEMORY_STATES: readonly MemoryState[] = ["all", "active", "superseded", "stale"]
export const MEMORY_SORTS: readonly MemorySort[] = ["recent", "deliveries", "title"]
export const EFFECT_DAYS: readonly number[] = [7, 30, 90]

export interface MemoryRow {
  readonly id: string
  readonly title: string
  readonly source: string
  readonly kind: string
  readonly deliveries: number
  readonly lastDelivered: number | null
  readonly superseded?: string
  readonly stale: boolean
  readonly chars: number
  readonly at: number
}

export interface MemoryDelivery {
  readonly deliveryAt: number
  readonly sessionID: string
  readonly label: boolean | null
  readonly labelSource: "person" | "judge" | null
}

export interface MemoryDetail extends Omit<MemoryRow, "deliveries"> {
  readonly body: string
  readonly versions: number
  readonly deliveries: MemoryDelivery[]
}

export interface ArmSummary {
  readonly n: number
  readonly withStats: number
  readonly stepsToIdle: number | null
  readonly tokensPerStep: number | null
  readonly toolErrRate: number | null
  readonly corrections: number | null
}

export interface MemoryEffect {
  readonly arms: { readonly deliver: ArmSummary; readonly holdout: ArmSummary }
  readonly ci: { readonly tokensPerStep: { readonly diff: number; readonly lo: number; readonly hi: number } | null }
  readonly perEntry: readonly { readonly id: string; readonly deliveries: number; readonly roots: number }[]
}

export type DiffLine = { readonly op: "-" | "+" | " "; readonly text: string }

/** The next value of a cycle (wraps around). */
export function nextOf<T>(list: readonly T[], current: T): T {
  const index = list.indexOf(current)
  return list[(index + 1) % list.length] ?? list[0]!
}

/** A metric as text: "no data yet" for null (the backend sends null until the stats are wired), else fixed digits. */
export function metricText(value: number | null | undefined, digits = 1, locale?: string): string {
  return value === null || value === undefined ? say(locale, "noData") : formatNumber(locale, value, { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

/** The tokens-per-step difference with its 95% interval, or "no data yet". */
export function intervalText(ci: { diff: number; lo: number; hi: number } | null | undefined, locale?: string): string {
  if (!ci) return say(locale, "noData")
  return say(locale, "memory.interval", { diff: metricText(ci.diff, 1, locale), lo: metricText(ci.lo, 1, locale), hi: metricText(ci.hi, 1, locale) })
}

/** Shown when the person asks for the project scope but the backend answers the global one. */
export function scopeNotice(requested: MemoryScope, applied: string, locale?: string): string | undefined {
  return requested === "project" && applied !== "project" ? say(locale, "memory.scopeNotice") : undefined
}

/** A delivery's label as text. */
export function labelText(label: boolean | null, source: "person" | "judge" | null, locale?: string): string {
  if (label === null) return say(locale, "memory.label.none")
  return say(locale, label ? "memory.label.yes" : "memory.label.no", { source: say(locale, source === "judge" ? "memory.source.judge" : "memory.source.person") })
}

/** The versions a restore can go back to: 0 .. versions-1 (the latest write is `versions`). */
export function restoreChoices(versions: number): number[] {
  return Array.from({ length: Math.max(0, versions) }, (_, index) => index)
}

/** A line diff by longest common subsequence: removed (-), added (+) and kept ( ) lines, in order. */
export function diffLines(before: readonly string[], after: readonly string[]): DiffLine[] {
  const n = before.length
  const m = after.length
  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i]![j] = before[i] === after[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      out.push({ op: " ", text: before[i]! })
      i++
      j++
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      out.push({ op: "-", text: before[i]! })
      i++
    } else {
      out.push({ op: "+", text: after[j]! })
      j++
    }
  }
  while (i < n) out.push({ op: "-", text: before[i++]! })
  while (j < m) out.push({ op: "+", text: after[j++]! })
  return out
}

/** The text of a diff for a dialog: one line per row, prefixed by its op. */
export function diffText(lines: readonly DiffLine[]): string {
  return lines.map((line) => `${line.op} ${line.text}`).join("\n")
}

/** Longest title a list row shows: some titles are a whole log line, and 100 wrapped rows made the tab slow. */
export const ROW_TITLE_MAX = 100

/** A list row: a mark for superseded (⊘) or stale (◌) entries, the title (cut), and how often it was recalled. */
export function rowLine(row: MemoryRow, locale?: string): string {
  const mark = row.superseded !== undefined ? "⊘ " : row.stale ? "◌ " : "  "
  const title = row.title.length > ROW_TITLE_MAX ? `${row.title.slice(0, ROW_TITLE_MAX - 1)}…` : row.title
  return `${mark}${title} · ${sayCount(say, locale, "memory.row", row.deliveries)}`
}
