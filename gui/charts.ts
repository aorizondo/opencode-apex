/**
 * Chart drawing for the workbench panel (WORKBENCH.md D5, W7): horizontal bars, a speed-vs-first-try scatter with
 * bubbles and intervals, and sparklines, drawn with `ui.canvas` shapes. Desktop loads gui/ as-is (gui/README.md),
 * so this file imports types from `@opencode/ui` only. The layouts and the number text are pure and live in
 * gui/charts-model.ts (re-exported here for gui/workbench.ts); the shape builders below only turn those layouts into
 * canvas primitives. Test: test/wb-gui-charts.test.ts (layouts, through the model).
 */
import type ui from "@opencode/ui"
import type { Dot, Point, Rect } from "./charts-model"

export { BAR_PAD, count, hBarHeight, hBarRects, kOfN, pct, scaleMax, scatterDots, secs, sparkPoints } from "./charts-model"
export type { Dot, DotInput, Point, Rect } from "./charts-model"

export type CanvasShapes = NonNullable<Parameters<typeof ui.canvas>[0]["shapes"]>
type Shape = CanvasShapes[number]
type Fill = NonNullable<Shape["fill"]>
type Stroke = NonNullable<Shape["color"]>

/** Bars as rects of one fill (rows with no bar are left out). */
export function barShapes(rects: readonly (Rect | null)[], fill: Fill, dx = 0, dy = 0): CanvasShapes {
  const out: CanvasShapes = []
  for (const rect of rects) {
    if (rect) out.push({ kind: "rect", rect: [rect.x + dx, rect.y + dy, rect.w, rect.h], fill, radius: 2 })
  }
  return out
}

/** Dots: the interval as a line, then the bubble on top. `dots` keeps its order; null entries are skipped. */
export function dotShapes(dots: readonly (Dot | null)[], fill: Fill, stroke: Stroke): CanvasShapes {
  const out: CanvasShapes = []
  for (const dot of dots) {
    if (!dot) continue
    out.push({ kind: "line", from: [dot.cx, dot.yLo], to: [dot.cx, dot.yHi], color: stroke, width: 1 })
  }
  for (const dot of dots) {
    if (!dot) continue
    out.push({ kind: "circle", center: [dot.cx, dot.cy], radius: dot.r, fill, stroke, strokeWidth: 1 })
  }
  return out
}

/** A sparkline as one polyline, or nothing with fewer than two points. */
export function sparkShapes(points: readonly Point[], color: Stroke): CanvasShapes {
  if (points.length < 2) return []
  return [{ kind: "polyline", points: points.map((p) => [p.x, p.y]), color, width: 1.5 }]
}
