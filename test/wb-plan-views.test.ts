/**
 * Vistas del plan (core/plan-views.ts): ciclo de vistas, filas de la vista compacta, geometría del Gantt desde
 * el layout (core/plan-gantt.ts), y el tramo abierto de bloqueo que planGantt ahora dibuja.
 * Ejecutar: bun test/wb-plan-views.test.ts
 */

import type { PlanView, PlanViewStep } from "../rpc-ui.js"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { planGantt } = await import(`${APEX}/core/plan-gantt.ts`)
const { PLAN_VIEW_MODES, parsePlanViewMode, nextPlanViewMode, formatDurationMs, compactRows, ganttSvg } = await import(
  `${APEX}/core/plan-views.ts`
)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

const MIN = 60_000
const T0 = 1_750_000_000_000

const step = (over: Record<string, unknown>): PlanViewStep =>
  ({ id: 0, title: "Paso", status: "pending", depth: 0, owner: "build", ...over }) as PlanViewStep
const view = (steps: PlanViewStep[], over: Record<string, unknown> = {}): PlanView =>
  ({ version: 1, goal: "Plan", header: "", processes: [], markdown: "", progress: { done: 0, total: steps.length }, steps, createdAt: T0, elapsedMs: 0, now: T0, ...over }) as PlanView

// --- Ciclo de vistas ----------------------------------------------------------

console.log("Vistas: ciclo y lectura")
check("tres vistas, la lista primero", PLAN_VIEW_MODES.join(",") === "list,compact,gantt", PLAN_VIEW_MODES)
check("ciclo: list → compact → gantt → list", nextPlanViewMode("list") === "compact" && nextPlanViewMode("compact") === "gantt" && nextPlanViewMode("gantt") === "list")
check("valor guardado válido se respeta", parsePlanViewMode("gantt") === "gantt" && parsePlanViewMode("compact") === "compact")
check("valor desconocido o ausente cae en la lista", parsePlanViewMode("bogus") === "list" && parsePlanViewMode(undefined) === "list" && parsePlanViewMode(3) === "list")

// --- Duración ------------------------------------------------------------------

console.log("Duraciones")
check("0 s", formatDurationMs(0) === "0s", formatDurationMs(0))
check("3m 12s", formatDurationMs(192_000) === "3m 12s", formatDurationMs(192_000))
check("1h 4m", formatDurationMs(3_840_000) === "1h 4m", formatDurationMs(3_840_000))

// --- Vista compacta -------------------------------------------------------------

console.log("Vista compacta: filas")
{
  const v = view([
    step({ id: 1, title: "Write the spec", status: "delivered", owner: "build", durationMs: 192_000 }),
    step({ id: 2, title: "Build the view", status: "in-progress", depth: 1, owner: "subagent", specialist: "fixer", ownerState: "generating" }),
    step({ id: 3, title: "Ask", status: "blocked", owner: "person" }),
    step({ id: 4, title: "Verify", status: "delivered", owner: "build", unverified: true }),
  ])
  const rows = compactRows(v)
  check("una fila por paso, en orden", rows.map((r: { stepID: number }) => r.stepID).join(",") === "1,2,3,4", rows)
  check("texto: id y título", rows[0].text === "1. Write the spec", rows[0].text)
  check("icono por estado", rows[0].icon === "✓" && rows[1].icon === "▶" && rows[2].icon === "⏸", rows.map((r: { icon: string }) => r.icon))
  check("detalle: dueño y duración", rows[0].detail === "build · 3m 12s", rows[0].detail)
  check("detalle: subagente con su estado", rows[1].detail === "fixer (generating)", rows[1].detail)
  check("detalle: la persona", rows[2].detail === "you", rows[2].detail)
  check("detalle: sin verificar", rows[3].detail === "build · unverified", rows[3].detail)
  check("sangría: la profundidad se conserva", rows[1].depth === 1 && rows[0].depth === 0)
}

// --- Geometría del Gantt ------------------------------------------------------------

const W = 300
const CHART_X = 130
const CHART_W = W - CHART_X - 8
const near = (a: number, b: number, eps = 0.6) => Math.abs(a - b) <= eps

console.log("Geometría: barras, ticks y tramos")
{
  // Plan de 60 min abierto. Paso 1 entregado (10..30), paso 2 en curso desde el minuto 40, con bloqueo abierto desde 50.
  const v = view([
    step({ id: 1, status: "delivered", startedAt: T0, finishedAt: T0 + 30 * MIN }),
    step({ id: 2, status: "blocked", startedAt: T0 + 40 * MIN, blockedAt: T0 + 50 * MIN, blockedMs: 5 * MIN }),
    step({ id: 3, status: "pending" }),
  ], { createdAt: T0 })
  const layout = planGantt(v, T0 + 60 * MIN)
  const g = ganttSvg(layout, { width: W })

  check("altura: cabecera + filas + margen", g.height === 18 + 3 * 24 + 4, g.height)
  check("filas en y crecientes, de la cabecera", g.rows.map((r: { y: number }) => r.y).join(",") === "18,42,66", g.rows.map((r: { y: number }) => r.y))
  check("paso sin inicio: sin barras", g.rows[2].bars.length === 0)
  const run1 = g.rows[0].bars[0]
  check("entregado: barra de run desde el eje", run1.kind === "run" && near(run1.x, CHART_X) && near(run1.w, CHART_W * 30 / 60), run1)
  check("ticks: el primero en el inicio y el último en el fin del eje", near(g.ticks[0].x, CHART_X) && near(g.ticks[g.ticks.length - 1].x, CHART_X + CHART_W), g.ticks)
  const bars2 = g.rows[1].bars
  const run2 = bars2.find((b: { kind: string }) => b.kind === "run")
  check("en curso: la barra llega al fin del eje", run2 !== undefined && near(run2.x + run2.w, CHART_X + CHART_W), run2)
  const open = bars2.find((b: { kind: string; approx?: boolean }) => b.kind === "blocked" && !b.approx)
  check("espera abierta: tramo real desde blockedAt hasta el fin", open !== undefined && near(open.x, CHART_X + CHART_W * 50 / 60) && near(open.x + open.w, CHART_X + CHART_W), open)
  const closed = bars2.find((b: { kind: string; approx?: boolean }) => b.kind === "blocked" && b.approx === true)
  check("total cerrado: tramo aproximado justo antes de la espera", closed !== undefined && near(closed.x + closed.w, open!.x, 1) && near(closed.w, CHART_W * 5 / 60), closed)
  check("ninguna barra sale del eje", g.rows.every((r: { bars: { x: number; w: number }[] }) => r.bars.every((b) => b.x >= CHART_X - 0.6 && b.x + b.w <= CHART_X + CHART_W + 0.6)))
  check("nota: hay pasos sin inicio", typeof g.note === "string" && g.note.includes("no bar"), g.note)
}

console.log("Geometría: sin nota si todos empezaron, minimo de 2 px, etiquetas")
{
  const v = view([
    step({ id: 1, status: "delivered", startedAt: T0 + 1 * MIN, finishedAt: T0 + 1 * MIN + 500 }),
    step({ id: 2, title: "x".repeat(80), depth: 2, status: "delivered", startedAt: T0 + 2 * MIN, finishedAt: T0 + 50 * MIN }),
  ], { createdAt: T0 })
  const g = ganttSvg(planGantt(v, T0 + 60 * MIN), { width: W })
  check("todos empezaron: sin nota", g.note === undefined, g.note)
  check("tramo muy corto: al menos 2 px", g.rows[0].bars[0].w >= 2, g.rows[0].bars[0])
  check("etiqueta cortada con … al tamaño pedido", g.rows[1].label.length === 22 && g.rows[1].label.endsWith("…"), g.rows[1].label)
  check("sangría por profundidad (2 niveles = 4 espacios)", g.rows[1].label.startsWith("    #2"), g.rows[1].label)
}

console.log("Geometría: plan vacío y tramo de bloqueo sin total")
{
  const empty = ganttSvg(planGantt(view([]), T0 + MIN), { width: W })
  check("plan vacío: nota y sin filas", empty.note === "The plan has no steps yet." && empty.rows.length === 0, empty)
  check("plan vacío: altura de una fila", empty.height === 18 + 24 + 4, empty.height)
  const v = view([step({ id: 1, status: "blocked", startedAt: T0, blockedAt: T0 + 20 * MIN })])
  const r = planGantt(v, T0 + 60 * MIN).rows[0]
  check("espera abierta sin total: tramo real, sin aproximado", r.blocked.length === 1 && r.blocked[0][0] === T0 + 20 * MIN && r.blockedApprox === undefined, r)
}

console.log("planGantt: espera abierta más total cerrado")
{
  const v = view([step({ id: 1, status: "blocked", startedAt: T0 + 10 * MIN, blockedAt: T0 + 40 * MIN })])
  const r = planGantt(v, T0 + 60 * MIN, { blockedMs: { 1: 5 * MIN } }).rows[0]
  check("dos tramos: aproximado [35,40] y real [40,60]", r.blocked.length === 2 && r.blocked[0][0] === T0 + 35 * MIN && r.blocked[0][1] === T0 + 40 * MIN && r.blocked[1][0] === T0 + 40 * MIN && r.blocked[1][1] === T0 + 60 * MIN, r.blocked)
  check("el tramo aproximado lo marca blockedApprox", r.blockedApprox === true)
  const short = planGantt(view([step({ id: 1, status: "blocked", startedAt: T0 + 38 * MIN, blockedAt: T0 + 40 * MIN })]), T0 + 60 * MIN, { blockedMs: { 1: 999 * MIN } }).rows[0]
  check("total mayor que lo que cabe: se recorta al inicio de la barra", short.blocked[0][0] === T0 + 38 * MIN && short.blocked[0][1] === T0 + 40 * MIN, short.blocked)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
