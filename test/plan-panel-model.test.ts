/**
 * Pure logic of the Desktop plan panel (gui/plan-panel-model.ts): buckets, strip, filter, sections, scales, the title
 * budget, the chart's tick cells, closed counts, waiting line, markdown headings, chips and the Stop state machine.
 * Ejecutar: bun test/plan-panel-model.test.ts
 */

import {
  headerRoom,
  textFits,
  chipDotOf,
  chipName,
  ganttBarBox,
  ganttLineCentre,
  ganttLineTop,
  GANTT_HEADER,
  GANTT_ROW,
  rowName,
  applyFilter,
  barShare,
  chipsFit,
  closedCounts,
  closedSplitWords,
  columnsFor,
  countByStatus,
  dependencyLookup,
  durationParts,
  durationScale,
  formatWaiting,
  ganttChartWidth,
  ganttX,
  GANTT_PAD_LEFT,
  GANTT_PAD_RIGHT,
  jumpPlan,
  middleEllipsis,
  nextFilter,
  PANEL_CHROME,
  percentOf,
  placementOf,
  ROW,
  rowMarks,
  sectionOf,
  sectionsOf,
  shiftHeadings,
  showsState,
  stopStep,
  stripSegments,
  TITLE_MIN,
  TITLE_OFFSET,
  tickCells,
  titleWidth,
  waitingParts,
  type StepLike,
  type StopState,
  type WaitStep,
} from "../gui/plan-panel-model.js"
import type { EN } from "../gui/plan-text.js"
import { say as sayText } from "../gui/plan-text.js"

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

const steps: StepLike[] = [
  { id: 1, status: "delivered", depth: 0, durationMs: 4000 },
  { id: 2, status: "in-progress", depth: 0, durationMs: 1000, parent: 1, check: "pass" },
  { id: 3, status: "pending", depth: 1, parent: 2, dependsOn: [2, 9], dependents: [4] },
  { id: 4, status: "blocked", depth: 0, check: "fail", unverified: true },
  { id: 5, status: "skipped", depth: 0 },
  { id: 6, status: "failed", depth: 0, check: "timeout" },
]

console.log("1. buckets")
{
  check("delivered is done", sectionOf("delivered") === "done")
  check("skipped is done", sectionOf("skipped") === "done")
  check("pending is next", sectionOf("pending") === "next")
  check("in-progress, blocked and failed are now", ["in-progress", "blocked", "failed"].every((s) => sectionOf(s as StepLike["status"]) === "now"))
  const sections = sectionsOf(steps)
  check("sections keep view order", sections.now.map((s) => s.id).join() === "2,4,6" && sections.next.map((s) => s.id).join() === "3" && sections.done.map((s) => s.id).join() === "1,5")
  check("counts", countByStatus(steps)["in-progress"] === 1 && countByStatus(steps).pending === 1 && countByStatus(steps).skipped === 1)
}

console.log("2. strip")
{
  const segments = stripSegments(steps)
  check("one segment per status present, in order", segments.map((s) => s.status).join() === "delivered,in-progress,blocked,failed,pending,skipped")
  check("shares add up to 1", Math.abs(segments.reduce((sum, s) => sum + s.share, 0) - 1) < 1e-9)
  check("no steps, no segments", stripSegments([]).length === 0)
}

console.log("3. filter")
{
  check("pressing a status sets it", nextFilter(null, "blocked") === "blocked")
  check("pressing the same status clears it", nextFilter("blocked", "blocked") === null)
  check("pressing another status switches", nextFilter("blocked", "failed") === "failed")
  check("no filter keeps all", applyFilter(steps, null).length === steps.length)
  check("filter keeps one status", applyFilter(steps, "blocked").map((s) => s.id).join() === "4")
  check("jump clears a filter that hides the step", jumpPlan("blocked", (steps[0] as StepLike)).clearFilter === true)
  check("jump keeps a filter that shows it", jumpPlan("delivered", (steps[0] as StepLike)).clearFilter === false)
  check("jump says the section", jumpPlan(null, (steps[0] as StepLike)).section === "done")
}

console.log("4. percent, durations, bars")
{
  check("percent rounds", percentOf(1, 3) === 33 && percentOf(2, 3) === 67)
  check("no steps is 0", percentOf(0, 0) === 0)
  check("scale is the longest", durationScale(steps) === 4000)
  check("scale is at least 1", durationScale([]) === 1)
  check("bar share is proportional", barShare(1000, 4000) === 0.25)
  check("bar share has no bar without a duration", barShare(undefined, 4000) === 0)
  check("bar share is capped", barShare(9000, 4000) === 1)
}

console.log("5. dependencies and placement")
{
  const lookup = dependencyLookup(steps, (steps[2] as StepLike))
  check("depends on keeps the steps of the plan", lookup.dependsOn.join() === "2")
  check("needed by lists the dependents", lookup.neededBy.join() === "4")
  const cardIDs = new Set([2, 3])
  check("a parent in the card indents", placementOf((steps[2] as StepLike), cardIDs).indent === 12)
  check("a parent elsewhere gives an under hint", placementOf((steps[2] as StepLike), new Set([3])).under === 2)
  check("no parent, no indent", placementOf((steps[0] as StepLike), cardIDs).indent === 0 && placementOf((steps[0] as StepLike), cardIDs).under === undefined)
}

console.log("6. marks")
{
  check("pass mark", rowMarks((steps[1] as StepLike)).check === "pass" && rowMarks((steps[1] as StepLike)).unverified === false)
  check("unverified mark", rowMarks((steps[3] as StepLike)).unverified === true && rowMarks((steps[3] as StepLike)).check === "fail")
  check("no check, no mark", rowMarks((steps[0] as StepLike)).check === undefined)
}

console.log("7. stop process")
{
  let state: StopState = { kind: "idle" }
  let out = stopStep(state, { type: "ask", pid: 42 })
  check("ask moves to ask", out.state.kind === "ask" && out.effect === undefined)
  out = stopStep(out.state, { type: "confirm" })
  check("confirm moves to busy and asks for the stop", out.state.kind === "busy" && out.effect?.kind === "stop" && out.effect.pid === 42)
  check("confirm again while busy does nothing", stopStep(out.state, { type: "confirm" }).effect === undefined)
  check("a cancel while busy is ignored", stopStep(out.state, { type: "cancel" }).state.kind === "busy")
  const failedOut = stopStep(out.state, { type: "error", error: "not a process of this task" })
  check("an error keeps the reason", failedOut.state.kind === "failed" && failedOut.state.error === "not a process of this task")
  check("a failed stop can ask again", stopStep(failedOut.state, { type: "ask", pid: 42 }).state.kind === "ask")
  check("done while busy goes idle", stopStep(out.state, { type: "done" }).state.kind === "idle")
  check("confirm without an ask does nothing", stopStep({ kind: "idle" }, { type: "confirm" }).effect === undefined)
}

console.log("9. Gantt scale fits its width")
{
  const width = 400
  check("start sits on the left pad", ganttX(1000, 1000, 9000, width) === GANTT_PAD_LEFT)
  check("end sits on the right pad", ganttX(9000, 1000, 9000, width) === width - GANTT_PAD_RIGHT)
  check("a time past the end is clamped inside", ganttX(20000, 1000, 9000, width) === width - GANTT_PAD_RIGHT)
  check("a time before the start is clamped inside", ganttX(0, 1000, 9000, width) === GANTT_PAD_LEFT)
  check("the middle is proportional", Math.abs(ganttX(5000, 1000, 9000, width) - (GANTT_PAD_LEFT + 0.5 * (width - GANTT_PAD_LEFT - GANTT_PAD_RIGHT))) < 1e-9)
  check("chart width leaves room for the body, labels and scrollbar", ganttChartWidth(600, 130) === 600 - 24 - 130 - 12)
  check("chart width has a floor", ganttChartWidth(200, 130) === 160)
}

console.log("10. the waiting line, in the page language")
{
  const steps: WaitStep[] = [
    { id: 1, status: "delivered", depth: 0, owner: "build" },
    { id: 9, status: "in-progress", depth: 0, owner: "subagent", ownerState: "generating", specialist: "fixer" },
    { id: 12, status: "blocked", depth: 0, owner: "person" },
    { id: 13, status: "blocked", depth: 0, owner: "subagent", ownerState: "needs", specialist: "oracle" },
    { id: 14, status: "in-progress", depth: 0, owner: "subagent", ownerState: "done", specialist: "researcher" },
    { id: 15, status: "in-progress", depth: 0, owner: "build" },
    { id: 16, status: "pending", depth: 0, owner: "build" },
  ]
  const parts = waitingParts(steps)
  check("one count for the person, then each open step in order", JSON.stringify(parts) === JSON.stringify([
    { kind: "person", count: 1 },
    { kind: "subagent", id: 9, specialist: "fixer" },
    { kind: "subagent", id: 13, specialist: "oracle" },
    { kind: "build", id: 15 },
  ]))
  check("a finished subagent does not wait", !parts.some((part) => part.kind === "subagent" && part.id === 14))
  check("Spanish line", formatWaiting(parts, (key, vars) => sayText("es", key, vars)) === "esperando: tú (1) · fixer (paso 9) · oracle (paso 13) · agente (paso 15)")
  check("English line", formatWaiting(parts, (key, vars) => sayText("en", key, vars)) === "waiting: you (1) · fixer (step 9) · oracle (step 13) · agent (step 15)")
  check("nobody waited on, no line", formatWaiting([], (key, vars) => sayText("es", key, vars)) === "")
}

console.log("11. middle ellipsis")
{
  check("short text is kept", middleEllipsis("abc", 10) === "abc")
  const cut = middleEllipsis("/home/u/very/long/path/to/plan-detail.md", 20)
  check("cut to the length asked", cut.length === 20 && cut.includes("…"))
  check("keeps the start and the end", cut.startsWith("/home/u") && cut.endsWith("detail.md"))
}
console.log("8. columns from the title's budget")
{
  check("chrome is 50 points", PANEL_CHROME === 50)
  check("pane 504 (rows 454) drops the owner, keeps the bar", JSON.stringify(columnsFor(504)) === JSON.stringify({ owner: false, bar: true }))
  check("pane 900 keeps owner and bar", JSON.stringify(columnsFor(900)) === JSON.stringify({ owner: true, bar: true }))
  check("pane 400 drops the bar too", JSON.stringify(columnsFor(400)) === JSON.stringify({ owner: false, bar: false }))
  check("the title keeps TITLE_MIN at each breakpoint", [548, 456].every((w) => titleWidth(w, { owner: w === 548, bar: true }) >= TITLE_MIN - 0.5))
  check("320 px keeps a title of at least 120 points", titleWidth(320, { owner: false, bar: false }) >= 120)
  check("title offset is icon + id + gaps past the padding", TITLE_OFFSET === ROW.pad + ROW.icon + ROW.gap + ROW.id + ROW.gap)
}

console.log("9. Gantt scale fits its width")
{
  const width = 400
  check("start sits on the left pad", ganttX(1000, 1000, 9000, width) === GANTT_PAD_LEFT)
  check("end sits on the right pad", ganttX(9000, 1000, 9000, width) === width - GANTT_PAD_RIGHT)
  check("a time past the end is clamped inside", ganttX(20000, 1000, 9000, width) === width - GANTT_PAD_RIGHT)
  check("a time before the start is clamped inside", ganttX(0, 1000, 9000, width) === GANTT_PAD_LEFT)
  check("the middle is proportional", Math.abs(ganttX(5000, 1000, 9000, width) - (GANTT_PAD_LEFT + 0.5 * (width - GANTT_PAD_LEFT - GANTT_PAD_RIGHT))) < 1e-9)
  check("chart width leaves room for the body, labels and scrollbar", ganttChartWidth(600, 130) === 600 - 24 - 130 - 12)
  check("chart width has a floor", ganttChartWidth(200, 130) === 160)
}

console.log("10. the tick labels as cells on the time axis")
{
  const chartWidth = 600
  const ticks = [{ t: 0 }, { t: 30 * 60_000 }, { t: 60 * 60_000 }, { t: 90 * 60_000 }, { t: 120 * 60_000 }]
  const t0 = 0
  const t1 = 120 * 60_000
  const axis = tickCells(ticks, t0, t1, chartWidth)
  const total = axis.lead + axis.cells.reduce((sum, cell) => sum + cell.width, 0)
  check("lead and cell widths sum to the chart width", Math.abs(total - chartWidth) < 1e-9, total)
  check("each label starts on its gridline", axis.cells.every((cell) => Math.abs(axis.lead + cell.x - axis.lead - ganttX(ticks[cell.index]!.t, t0, t1, chartWidth)) < 1e-9 && Math.abs(cell.x - ganttX(ticks[cell.index]!.t, t0, t1, chartWidth)) < 1e-9))
  check("the spacing is the same between ticks", axis.cells.slice(0, -1).every((cell) => Math.abs(cell.width - axis.cells[1]!.width) < 1e-9 || cell.index === 0))
  check("no ticks: the axis is all lead", JSON.stringify(tickCells([], t0, t1, chartWidth)) === JSON.stringify({ lead: chartWidth, cells: [] }))
}

console.log("11. one definition of closed")
{
  const steps: StepLike[] = [
    { id: 1, status: "delivered", depth: 0 },
    { id: 2, status: "delivered", depth: 0 },
    { id: 3, status: "skipped", depth: 0 },
    { id: 4, status: "in-progress", depth: 0 },
  ]
  const counts = closedCounts(steps)
  check("closed is delivered plus skipped", counts.closed === 3 && counts.done === 2 && counts.skipped === 1 && counts.total === 4)
  const es = (key: keyof typeof EN, vars?: Record<string, string | number>) => sayText("es", key, vars)
  const en = (key: keyof typeof EN, vars?: Record<string, string | number>) => sayText("en", key, vars)
  check("Spanish split with plural and singular", closedSplitWords(7, 1, es) === "7 hechos, 1 saltado" && closedSplitWords(1, 1, es) === "1 hecho, 1 saltado")
  check("English split", closedSplitWords(7, 1, en) === "7 done, 1 skipped" && closedSplitWords(1, 3, en) === "1 done, 3 skipped")
  check("nothing closed, no split", closedSplitWords(0, 0, en) === "")
  check("the closed header in Spanish", sayText("es", "closedOf", { closed: 8, total: 16 }) === "8 de 16 pasos cerrados")
  check("the closed header in English", sayText("en", "closedOf", { closed: 8, total: 16 }) === "8 of 16 steps closed")
}

console.log("12. duration parts")
{
  check("seconds", JSON.stringify(durationParts(42_000, "en")) === JSON.stringify({ value: "42", unit: "s" }))
  check("minutes", JSON.stringify(durationParts(12 * 60_000, "es")) === JSON.stringify({ value: "12", unit: "min" }))
  check("hours in Spanish use a comma", JSON.stringify(durationParts(90 * 60_000, "es")) === JSON.stringify({ value: "1,5", unit: "h" }))
  check("hours in English use a point", JSON.stringify(durationParts(90 * 60_000, "en")) === JSON.stringify({ value: "1.5", unit: "h" }))
}

console.log("13. the bar scale is the whole plan's")
{
  const all: StepLike[] = [
    { id: 13, status: "failed", depth: 0, durationMs: 9000 },
    { id: 1, status: "delivered", depth: 0, durationMs: 3000 },
  ]
  const filtered = applyFilter(all, "failed")
  check("the longest step fills its bar with the plan's scale", barShare(9000, durationScale(all)) === 1)
  check("the filter does not change the scale", durationScale(all) === 9000)
  check("the filtered-only scale would have been wrong", durationScale(filtered) === 9000 && barShare(3000, durationScale(all)) === 1 / 3)
}

console.log("14. owner state only while working or waiting")
{
  check("working shows its state", showsState("in-progress") && showsState("blocked"))
  check("closed and pending do not", !showsState("delivered") && !showsState("skipped") && !showsState("pending") && !showsState("failed"))
}

console.log("15. headings in the Markdown")
{
  const md = "# Title\n\ntext\n## Two\n### Three\n```\n# not a heading\n```\n## After"
  const out = shiftHeadings(md)
  check("# and ## become ####", out.startsWith("#### Title") && out.includes("\n#### Two") && out.endsWith("#### After"))
  check("### stays", out.includes("\n### Three"))
  check("fenced code stays", out.includes("\n# not a heading\n"))
  check("text stays", out.includes("\ntext\n"))
}

console.log("16. chips that fit one row")
{
  const labels = ["Hecho 7", "En curso 1", "Esperando 1", "Fallido 1", "Pendiente 6", "Saltado 1"]
  check("six chips do not fit 480 points", chipsFit(labels, 480, 6) === false)
  check("six chips fit 876 points", chipsFit(labels, 876, 6) === true)
  check("no chips always fit", chipsFit([], 10, 6) === true)
}
console.log("17. Gantt: each bar centred on its label's line")
{
  for (const index of [0, 1, 5]) {
    const bar = ganttBarBox(index)
    check(`bar ${index} centre equals its label centre`, bar.y + bar.h / 2 === ganttLineCentre(index))
    check(`label ${index} sits under the axis header`, ganttLineTop(index) >= GANTT_HEADER)
  }
  check("rows are one label line apart", ganttLineTop(2) - ganttLineTop(1) === GANTT_ROW)
}

console.log("18. row and chip names")
{
  const en = (key: keyof typeof EN, vars?: Record<string, string | number>) => sayText("en", key, vars)
  const es = (key: keyof typeof EN, vars?: Record<string, string | number>) => sayText("es", key, vars)
  check("row name", rowName(10, "Cap the detail file") === "10. Cap the detail file")
  check("parent chip says what it does, Spanish", chipName("parent", 9, "Wire the card", es) === "Parte de 9: Wire the card")
  check("parent chip says what it does, English", chipName("parent", 9, "Wire the card", en) === "Part of 9: Wire the card")
  check("step chip says where it goes, English", chipName("step", 12, "Cap", en) === "Go to step 12: Cap")
  check("step chip says where it goes, Spanish", chipName("step", 12, "Cap", es) === "Ir al paso 12: Cap")
}

console.log("19. chip dots")
{
  check("pending is solid", chipDotOf("pending") === "solid")
  check("skipped is a hollow ring", chipDotOf("skipped") === "ring")
  check("the others are solid", (["delivered", "in-progress", "blocked", "failed"] as const).every((s) => chipDotOf(s) === "solid"))
}
console.log("20. header text: the short form when the full line does not fit")
{
  const modes = ["Lista", "Compacta", "Gantt"]
  const full = "8 de 16 pasos cerrados · 4 min"
  const short = "8 de 16 · 4 min"
  check("a narrow pane (368) has less room than the full line", !textFits(full, headerRoom(368, modes)))
  check("the short line fits a narrow pane", textFits(short, headerRoom(368, modes)))
  check("a wide pane (900) keeps the full line", textFits(full, headerRoom(900, modes)))
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)