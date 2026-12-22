/**
 * Pure formatting for the workbench tabs (WORKBENCH.md §3 W9): sparklines, bars, k of n with intervals, fixed-width cells
 * and the stuck gate line. No Solid, no RPC: the tabs draw with these and test/wb-tui-workbench.test.ts covers them at
 * 80 and 160 columns. Every table fits 80 columns; wider terminals only leave room on the right.
 *
 * Risk 4 (WORKBENCH.md §4): never name a "best" model. A rate is shown as k of n with its interval.
 */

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
export function pct(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "–"
  return `${Math.round(value * 100)}%`
}

/** `k/n 72% (55–85%)`: the count, the rate and the Wilson interval. Never a ranking. */
export function kOfN(k: number, n: number, lo: number, hi: number): string {
  if (n <= 0) return "0/0"
  return `${k}/${n} ${pct(k / n)} (${pct(lo)}–${pct(hi)})`
}

/** Milliseconds as `850ms` or `1.2s`; `–` when missing. */
export function ms(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "–"
  if (value < 1000) return `${Math.round(value)}ms`
  return `${(value / 1000).toFixed(1)}s`
}

/** Dollars with two decimals, or `$0.00` for zero. */
export function usd(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "–"
  return `$${value.toFixed(2)}`
}

/** A count with thousands shortened: `950`, `12.4k`, `3.1M`. */
export function count(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "–"
  if (value < 1000) return String(Math.round(value))
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`
  return `${(value / 1_000_000).toFixed(1)}M`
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

/** The window label of a table: `7d` or `30d`. */
export function windowLabel(days: number): string {
  return `${days}d`
}

/** The failure rate change of an instruction hash: `rate 40% → 12%`, or `rate –` when a side has no calls. */
export function rateChange(before: number | null | undefined, after: number | null | undefined): string {
  return `rate ${pct(before)} → ${pct(after)}`
}

/** The shadow gate of the stuck watcher (core/stuck-rules.ts ShadowGate), in one line. */
export function gateLine(gate: { detections: number; reviewed: number; falsePositives: number; open: boolean } | undefined): string {
  if (!gate) return "gate: no history"
  const state = gate.open ? "open" : "closed"
  return `gate ${state}: ${gate.reviewed} of ${gate.detections} reviewed, ${gate.falsePositives} false positive`
}

/** The rung names of the stuck ladder, as shown in the Stuck tab. */
export function rungLabel(rung: number | string | undefined): string {
  if (typeof rung === "string") return rung
  if (rung === undefined) return "–"
  return `rung ${rung}`
}

/** How long a session has been stuck (`sinceMs` of maint.stuck is the elapsed time), in minutes or seconds. */
export function sinceLabel(sinceMs: number | undefined): string {
  if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs)) return "–"
  const elapsed = Math.max(0, sinceMs)
  const minutes = Math.floor(elapsed / 60_000)
  return minutes >= 1 ? `${minutes}m` : `${Math.floor(elapsed / 1000)}s`
}
