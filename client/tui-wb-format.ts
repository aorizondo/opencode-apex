/**
 * Pure formatting for the workbench tabs (WORKBENCH.md §3 W9): sparklines, bars, k of n with intervals, fixed-width cells
 * and the stuck gate line. No Solid, no RPC: the tabs draw with these and test/wb-tui-workbench.test.ts covers them at
 * 80 and 160 columns. Every table fits 80 columns; wider terminals only leave room on the right.
 *
 * Risk 4 (WORKBENCH.md §4): never name a "best" model. A rate is shown as k of n with its interval.
 * Words and numbers follow the language: every function that writes a number or a word takes the interface `locale`
 * as its last argument (English when left out). The tabs pass `LOCALE` from client/tui-wb-text.ts.
 */
import { formatDuration, formatNumber, sayCount } from "../gui/i18n.js"
import { say } from "./tui-wb-text.js"

/** Eight levels, lowest to highest. `·` marks a missing value. */
const LEVELS = "▁▂▃▄▅▆▇█"

/** One character per value, scaled to the largest value. Missing values draw `·`. */
export function sparkline(values: ReadonlyArray<number | null | undefined>): string {
  const present = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
  const max = present.length === 0 ? 0 : Math.max(...present)
  return values
    .map((v) => {
      if (typeof v !== "number" || !Number.isFinite(v)) return "·"
      if (max <= 0) return LEVELS[0]
      const index = Math.min(LEVELS.length - 1, Math.floor((Math.max(v, 0) / max) * LEVELS.length))
      return LEVELS[index] ?? LEVELS[0]
    })
    .join("")
}

/** A bar of `width` cells: █ for the filled part, ░ for the rest. The fraction is clamped to 0..1. */
export function bar(fraction: number | null, width: number): string {
  const safe = typeof fraction === "number" && Number.isFinite(fraction) ? Math.min(Math.max(fraction, 0), 1) : 0
  const filled = Math.round(safe * width)
  return "█".repeat(filled) + "░".repeat(width - filled)
}

/** A share as a whole percentage, or `–` when there is no denominator. */
export function pct(value: number | null | undefined, locale?: string): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "–"
  return `${formatNumber(locale, Math.round(value * 100))}%`
}

/** `k/n 72% (55–85%)`: the count, the rate and the Wilson interval. Never a ranking. */
export function kOfN(k: number, n: number, lo: number, hi: number, locale?: string): string {
  if (n <= 0) return "0/0"
  return `${formatNumber(locale, k)}/${formatNumber(locale, n)} ${pct(k / n, locale)} (${pct(lo, locale)}–${pct(hi, locale)})`
}

/** Milliseconds as `850ms` or `1.2s`; `–` when missing. */
export function ms(value: number | null | undefined, locale?: string): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "–"
  if (value < 1000) return `${formatNumber(locale, Math.round(value))}ms`
  return `${formatNumber(locale, value / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}s`
}

/** Dollars with two decimals, or `$0.00` for zero. */
export function usd(value: number | null | undefined, locale?: string): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "–"
  return `$${formatNumber(locale, value, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** A count with thousands shortened: `950`, `12.4k`, `3.1M`. */
export function count(value: number | null | undefined, locale?: string): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "–"
  const one = { minimumFractionDigits: 1, maximumFractionDigits: 1 }
  if (value < 1000) return formatNumber(locale, Math.round(value))
  if (value < 1_000_000) return `${formatNumber(locale, value / 1000, one)}k`
  return `${formatNumber(locale, value / 1_000_000, one)}M`
}

/** Cuts `text` to `width` with a trailing `…`, then pads it to `width` (right-aligned when `right`). */
export function cell(text: string, width: number, right = false): string {
  const flat = text.replace(/\s+/g, " ").trim()
  const cut = flat.length > width ? (width <= 1 ? flat.slice(0, width) : `${flat.slice(0, width - 1)}…`) : flat
  return right ? cut.padStart(width) : cut.padEnd(width)
}

/** Joins cells with one space between them. */
export function row(cells: ReadonlyArray<string>): string {
  return cells.join(" ")
}

/** The window label of a table: `7 days`, `30 days` (`last day` for one). */
export function windowLabel(days: number, locale?: string): string {
  return sayCount(say, locale, "last", days)
}

/** The failure rate change of an instruction hash: `failure rate 40% → 12%`, or a dash when a side has no calls. */
export function rateChange(before: number | null | undefined, after: number | null | undefined, locale?: string): string {
  return say(locale, "rate.change", { before: pct(before, locale), after: pct(after, locale) })
}

/** The gate of the stuck watcher (core/stuck-rules.ts ShadowGate), in one line: may it act on its own yet? */
export function gateLine(gate: { detections: number; reviewed: number; falsePositives: number; open: boolean } | undefined, locale?: string): string {
  if (!gate) return say(locale, "stuck.gate.none")
  const key = gate.open ? "stuck.gate.open" : "stuck.gate.closed"
  return sayCount(say, locale, key, gate.falsePositives, { reviewed: formatNumber(locale, gate.reviewed), detections: formatNumber(locale, gate.detections) })
}

/** The rung of the stuck ladder, as shown in the Stuck tab. */
export function rungLabel(rung: number | string | undefined, locale?: string): string {
  if (typeof rung === "string") return rung
  if (rung === undefined) return "–"
  return say(locale, "level", { n: rung })
}

/** How long a session has been stuck (`sinceMs` of maint.stuck is the elapsed time): `42 s`, `12 min`, `1 h 05 min`. */
export function sinceLabel(sinceMs: number | undefined, locale?: string): string {
  if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs)) return "–"
  return formatDuration(locale, Math.max(0, sinceMs))
}

/** The text of a failed call: its message, never its code. */
export function errorText(out: Record<string, unknown>): string | undefined {
  return typeof out.error === "string" ? out.error : undefined
}
