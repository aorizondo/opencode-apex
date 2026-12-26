/**
 * Pure layout and text of the workbench charts (WORKBENCH.md D5, W7): bar rows, scatter dots, sparkline points, and the
 * number text next to them. No `@opencode/ui`, no canvas: every function is a pure function of its numbers. The shape
 * builders that turn these layouts into `ui.canvas` shapes stay in gui/charts.ts. Desktop loads gui/ as-is
 * (gui/README.md), so this file imports only gui/i18n.ts and the catalogue. Test: test/wb-gui-charts.test.ts.
 *
 * Risk 4: a rate is always shown as `k of n` with its interval; nothing here ranks models as "best".
 */

import { formatNumber } from "./i18n"
import { say } from "./workbench-text"

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface Point {
  x: number
  y: number
}

/** Space between a bar and its row's edges, in points. */
export const BAR_PAD = 3
const MIN_DOT = 3
const DOT_MAX_FRACTION = 8

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

/** Largest finite value, or 1 when none is above zero: a bar chart's scale starts at 0 and is never 0 wide. */
export function scaleMax(values: readonly (number | null | undefined)[]): number {
  let max = 0
  for (const value of values) if (finite(value) && value > max) max = value
  return max > 0 ? max : 1
}

/**
 * Horizontal bars, one row of `rowHeight` points per value, bar length = value / max of `width`. A null or negative
 * value gets no bar (null in the result), so the index of a row is the index of its value.
 */
export function hBarRects(values: readonly (number | null)[], width: number, rowHeight: number, max = scaleMax(values)): (Rect | null)[] {
  const usable = Math.max(1, width)
  const h = Math.max(2, rowHeight - 2 * BAR_PAD)
  return values.map((value, index) => {
    if (!finite(value) || value < 0) return null
    return { x: 0, y: index * rowHeight + BAR_PAD, w: (Math.min(value, max) / max) * usable, h }
  })
}

/** Height of a bar chart of `rows` rows. */
export function hBarHeight(rows: number, rowHeight: number): number {
  return Math.max(1, rows) * rowHeight
}

export interface DotInput {
  /** Horizontal value (a speed, in ms). Scale starts at 0. */
  x: number
  /** Rate in 0..1 (first try). */
  y: number
  /** Interval of the rate, 0..1. Drawn as a vertical line from `lo` to `hi`. */
  lo: number
  hi: number
  /** Bubble size, e.g. tokens. Area grows with it; the largest bubble gets the largest radius. */
  size: number
}

export interface Dot {
  cx: number
  cy: number
  r: number
  /** Pixel y of the interval's ends. */
  yLo: number
  yHi: number
}

/**
 * Scatter layout of a `width` x `height` canvas. x runs from 0 to the largest x; y runs from 0 (bottom) to 1 (top).
 * A point with a non-finite value gets null, so the result keeps the input's order.
 */
export function scatterDots(points: readonly DotInput[], width: number, height: number, pad = 8): (Dot | null)[] {
  const xMax = scaleMax(points.map((p) => p.x))
  const sizeMax = scaleMax(points.map((p) => p.size))
  const rMax = Math.max(MIN_DOT, Math.min(width, height) / DOT_MAX_FRACTION)
  // The edge dots (the largest, at the far right or top) must fit whole: the margin is at least the largest radius.
  pad = Math.max(pad, rMax + 1)
  const innerW = Math.max(1, width - 2 * pad)
  const innerH = Math.max(1, height - 2 * pad)
  const yAt = (y: number) => pad + (1 - Math.min(1, Math.max(0, y))) * innerH
  return points.map((p) => {
    if (!finite(p.x) || !finite(p.y) || !finite(p.lo) || !finite(p.hi) || !finite(p.size) || p.x < 0 || p.size < 0) return null
    const size = Math.min(p.size, sizeMax)
    return {
      cx: pad + (Math.min(p.x, xMax) / xMax) * innerW,
      cy: yAt(p.y),
      r: MIN_DOT + (rMax - MIN_DOT) * Math.sqrt(size / sizeMax),
      yLo: yAt(p.lo),
      yHi: yAt(p.hi),
    }
  })
}

/** Sparkline points of `values` on a `width` x `height` canvas: x evenly spaced, y from 0 to the largest value. */
export function sparkPoints(values: readonly (number | null | undefined)[], width: number, height: number, pad = 2): Point[] {
  const max = scaleMax(values)
  const innerW = Math.max(1, width - 2 * pad)
  const innerH = Math.max(1, height - 2 * pad)
  const out: Point[] = []
  values.forEach((value, index) => {
    if (!finite(value)) return
    const x = values.length === 1 ? pad + innerW / 2 : pad + (index / (values.length - 1)) * innerW
    out.push({ x, y: pad + (1 - Math.min(value, max) / max) * innerH })
  })
  return out
}

/** `k of n` with the Wilson interval, as text: never a bare rate (risk 4). `n` 0 reads as no data. */
export function kOfN(locale: string | undefined | null, k: number, n: number, lo: number, hi: number): string {
  if (!finite(n) || n <= 0) return say(locale, "chart.noAttempts")
  return say(locale, "chart.kOfN", { k: formatNumber(locale, k), n: formatNumber(locale, n), lo: pct(locale, lo), hi: pct(locale, hi) })
}

/** A 0..1 rate as a whole percent. */
export function pct(locale: string | undefined | null, value: number): string {
  // No `style: "percent"`: the window's Intl ignores it. The sign's spacing is the language's (catalogue).
  return finite(value) ? say(locale, "chart.percent", { value: formatNumber(locale, Math.round(value * 100)) }) : "–"
}

/** Milliseconds as seconds with one decimal, or a dash. */
export function secs(locale: string | undefined | null, ms: number | null | undefined): string {
  return finite(ms) ? `${formatNumber(locale, ms / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} s` : "–"
}

/** Compact count: 1234 as 1.2k (1,2k in Spanish). Done by hand: the window's Intl ignores `notation: "compact"`. */
export function count(locale: string | undefined | null, value: number | null | undefined): string {
  if (!finite(value)) return "–"
  const one = { maximumFractionDigits: 1 }
  if (value >= 1_000_000) return `${formatNumber(locale, value / 1_000_000, one)}M`
  if (value >= 1_000) return `${formatNumber(locale, value / 1_000, one)}k`
  return formatNumber(locale, Math.round(value))
}
