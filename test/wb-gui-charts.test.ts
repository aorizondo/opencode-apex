/**
 * Workbench chart layout (gui/charts-model.ts, WORKBENCH.md W7): bar lengths scale to the largest value, null rows get no
 * bar, scatter dots keep their order and bubble area grows with size, intervals map to pixel ends, sparklines stay
 * inside the canvas, and rate text is always `k of n` with its interval. Pure math only: no canvas, no host. The
 * canvas shape builders in gui/charts.ts map these layouts one to one and are checked by the Desktop type check.
 * Run: bun test/wb-gui-charts.test.ts
 */
import { count, hBarHeight, hBarRects, kOfN, pct, scaleMax, scatterDots, secs, sparkPoints } from "../gui/charts-model.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

console.log("scale")
{
  check("scaleMax takes the largest finite value", scaleMax([3, 9, null, 4]) === 9)
  check("scaleMax is 1 when nothing is above zero", scaleMax([]) === 1 && scaleMax([0, null, 0]) === 1)
  check("scaleMax ignores NaN and Infinity", scaleMax([Number.NaN, Number.POSITIVE_INFINITY, 5]) === 5)
}

console.log("horizontal bars")
{
  const rects = hBarRects([50, 100, 25], 200, 22)
  check("one entry per value, same order", rects.length === 3)
  check("longest bar fills the width", rects[1]?.w === 200)
  check("bars are proportional to the maximum", rects[0]?.w === 100 && rects[2]?.w === 50)
  check("row y follows the index", rects[0]?.y !== undefined && rects[2]?.y !== undefined && rects[2].y > rects[0].y)
  const gaps = hBarRects([null, -4, 10], 100, 20)
  check("null and negative values get no bar", gaps[0] === null && gaps[1] === null && gaps[2] !== null)
  const tiny = hBarRects([0], 0, 20)[0]
  check("zero width canvas never yields a negative or NaN bar", tiny !== undefined && tiny !== null && Number.isFinite(tiny.w) && tiny.w >= 0)
  check("bar height is the row height minus padding and never below 2", (hBarRects([1], 10, 4)[0]?.h ?? 0) >= 2)
  check("bar chart height is rows times row height", hBarHeight(4, 22) === 88 && hBarHeight(0, 22) === 22)
  check("one bar per usable value", rects.filter((r) => r !== null).length === 3)
  check("null rows have no bar", gaps.filter((r) => r !== null).length === 1)
}

console.log("scatter")
{
  const dots = scatterDots(
    [
      { x: 1000, y: 0.5, lo: 0.4, hi: 0.6, size: 100 },
      { x: 4000, y: 0.9, lo: 0.8, hi: 0.95, size: 400 },
      { x: Number.NaN, y: 0.2, lo: 0.1, hi: 0.3, size: 10 },
    ],
    400,
    200,
  )
  check("non-finite point gets null and keeps its slot", dots.length === 3 && dots[2] === null)
  const a = dots[0]
  const b = dots[1]
  check("x runs left to right, from 0 to the largest value", a !== undefined && b !== undefined && a !== null && b !== null && a.cx < b.cx)
  // The margin is the largest bubble radius (height / 8 = 25) plus 1, so the edge bubble is drawn whole.
  check("the largest x sits at the right edge, a whole bubble inside", b !== null && b !== undefined && Math.abs(b.cx - (400 - 26)) < 1e-9 && b.cx + b.r <= 400)
  check("higher rate sits higher (smaller y)", a !== null && b !== null && a !== undefined && b !== undefined && b.cy < a.cy)
  check("interval ends map above and below the point", a !== null && a !== undefined && a.yLo > a.cy && a.yHi < a.cy)
  check("bubble radius grows with size", a !== null && b !== null && a !== undefined && b !== undefined && b.r > a.r)
  check("largest bubble is at most a height fraction", b !== null && b !== undefined && b.r <= 200 / 8 + 1e-9)
  const zero = scatterDots([{ x: 0, y: 0, lo: 0, hi: 0, size: 0 }], 100, 100)[0]
  check("all-zero input lays out without NaN", zero !== null && zero !== undefined && Number.isFinite(zero.cx) && Number.isFinite(zero.r))
  check("each finite point has one dot, the bad one none", dots.filter((d) => d !== null).length === 2)
}

console.log("sparkline")
{
  const pts = sparkPoints([0, 5, 10], 100, 50)
  check("one point per value", pts.length === 3)
  check("points stay inside the canvas", pts.every((p) => p.x >= 0 && p.x <= 100 && p.y >= 0 && p.y <= 50))
  check("x is evenly spaced and increasing", pts[0] !== undefined && pts[1] !== undefined && pts[2] !== undefined && pts[0].x < pts[1].x && pts[1].x < pts[2].x)
  check("largest value is the top", pts[2] !== undefined && pts[0] !== undefined && pts[2].y < pts[0].y)
  check("missing values are left out", sparkPoints([1, null, 2], 50, 20).length === 2)
  check("one value sits in the middle", sparkPoints([7], 100, 50)[0]?.x === 50)
  check("a polyline needs two points", sparkPoints([1], 100, 50).length < 2 && pts.length >= 2)
}

console.log("text")
{
  check("kOfN shows k of n with the interval", kOfN("en", 7, 9, 0.45, 0.93) === "7 of 9 (45%–93%)")
  check("kOfN reads Spanish", kOfN("es", 7, 9, 0.45, 0.93).startsWith("7 de 9 ("))
  check("kOfN with no attempts says so", kOfN("en", 0, 0, 0, 1) === "no attempts" && kOfN("es", 0, 0, 0, 1) === "sin intentos")
  check("pct rounds to whole percent", pct("en", 0.456) === "46%")
  check("pct of NaN is a dash", pct("en", Number.NaN) === "–")
  check("secs shows one decimal, with the language's separator", secs("en", 2500) === "2.5 s" && secs("es", 2500) === "2,5 s" && secs("en", null) === "–")
  check("count abbreviates thousands", count("en", 1234) === "1.2k" && count("en", 12) === "12" && count("en", undefined) === "–" && count("es", 1234) === "1,2k" && count("en", 2_500_000) === "2.5M")
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
