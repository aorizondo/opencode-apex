/**
 * Gantt del plan (core/plan-gantt.ts): capa de datos (planGantt) y texto (ganttText).
 * Ejecutar: bun test/wb-plan-gantt.test.ts
 */

import type { PlanView, PlanViewStep } from "../rpc-ui.js"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { planGantt, ganttText } = await import(`${APEX}/core/plan-gantt.ts`)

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

// Fixtures: a view with the given steps. Ids follow the order given, unless `id` is set.
const step = (over: Record<string, unknown>): PlanViewStep =>
  ({ id: 0, title: "Paso", status: "pending", depth: 0, owner: "build", ...over }) as PlanViewStep
const view = (steps: PlanViewStep[], over: Record<string, unknown> = {}): PlanView =>
  ({ version: 1, goal: "Plan", header: "", processes: [], markdown: "", progress: { done: 0, total: steps.length }, steps, createdAt: T0, elapsedMs: 0, now: T0, ...over }) as PlanView

// Live plan, now = T0 + 60 min. Covers every rule in the spec.
const live = view([
  step({ id: 1, status: "delivered", startedAt: T0 + 1 * MIN, finishedAt: T0 + 11 * MIN }), // closed
  step({ id: 2, status: "in-progress", depth: 1, startedAt: T0 + 11 * MIN }), // running, nested
  step({ id: 3, status: "blocked", startedAt: T0 + 12 * MIN }), // blocked, total known
  step({ id: 4, status: "pending" }), // never started
  step({ id: 5, status: "skipped", finishedAt: T0 + 20 * MIN }), // skipped without start
  step({ id: 6, status: "failed", startedAt: T0 + 30 * MIN, finishedAt: T0 + 35 * MIN }), // failed
  step({ id: 7, status: "pending", startedAt: T0 + 2 * MIN }), // reopened: start kept, finish cleared
  step({ id: 8, status: "blocked", startedAt: T0 + 40 * MIN }), // blocked, no total in opts
])
const liveOpts = { blockedMs: { 3: 5 * MIN } }
const L = planGantt(live, T0 + 60 * MIN, liveOpts)
const row = (id: number) => L.rows.find((r: { stepID: number }) => r.stepID === id)

// --- planGantt: rows and bars ----------------------------------------------

console.log("planGantt: filas y barras")
check("todas las filas se conservan, en orden de vista", L.rows.map((r: { stepID: number }) => r.stepID).join(",") === "1,2,3,4,5,6,7,8")
check("t0 = createdAt, t1 = now (plan abierto)", L.t0 === T0 && L.t1 === T0 + 60 * MIN, { t0: L.t0, t1: L.t1 })
check("paso entregado: inicio y fin", row(1).start === T0 + 1 * MIN && row(1).end === T0 + 11 * MIN)
check("en curso: barra abierta (sin fin) y profundidad", row(2).start === T0 + 11 * MIN && row(2).end === undefined && row(2).depth === 1)
check("nunca empezó: sin barra, la fila queda", row(4).start === undefined && row(4).end === undefined && row(4).blocked.length === 0)
check("saltado sin inicio: sin barra", row(5).start === undefined && row(5).blocked.length === 0 && row(5).status === "skipped")
check("fallido: cierra la barra y conserva el estado", row(6).end === T0 + 35 * MIN && row(6).status === "failed")
check("reabierto: inicio original, sin fin (se pierde el hueco)", row(7).start === T0 + 2 * MIN && row(7).end === undefined && row(7).status === "pending")
check("label: #id título", row(1).label === "#1 Paso")

// --- planGantt: blocked -----------------------------------------------------

console.log("planGantt: bloqueos")
check("bloqueo con total: un tramo que acaba en now", row(3).blocked.length === 1 && row(3).blocked[0][0] === T0 + 55 * MIN && row(3).blocked[0][1] === T0 + 60 * MIN, row(3).blocked)
check("bloqueo aproximado: flag blockedApprox", row(3).blockedApprox === true)
check("bloqueo sin total: sin tramo y sin flag", row(8).blocked.length === 0 && row(8).blockedApprox === undefined)
check("bloqueo mayor que la barra: se recorta al inicio", (() => {
  const r = planGantt(live, T0 + 60 * MIN, { blockedMs: { 3: 999 * MIN } }).rows[2]
  return r.blocked.length === 1 && r.blocked[0][0] === T0 + 12 * MIN && r.blocked[0][1] === T0 + 60 * MIN
})())
check("bloqueo en paso sin inicio: ignorado", (() => {
  const r = planGantt(live, T0 + 60 * MIN, { blockedMs: { 4: 5 * MIN } }).rows[3]
  return r.blocked.length === 0 && r.blockedApprox === undefined
})())
check("blockedMs de un paso terminado: tramo acaba en su fin", (() => {
  const r = planGantt(view([step({ id: 1, status: "delivered", startedAt: T0 + 10 * MIN, finishedAt: T0 + 30 * MIN })]), T0 + 60 * MIN, { blockedMs: { 1: 5 * MIN } }).rows[0]
  return r.blocked.length === 1 && r.blocked[0][0] === T0 + 25 * MIN && r.blocked[0][1] === T0 + 30 * MIN
})())

// --- planGantt: plan cerrado, rootID, ticks ---------------------------------

console.log("planGantt: plan cerrado, rootID y ticks")
const closed = view([
  step({ id: 1, status: "in-progress", startedAt: T0 + 5 * MIN }),
  step({ id: 2, status: "blocked", startedAt: T0 + 10 * MIN }),
], { closedAt: T0 + 30 * MIN })
const C = planGantt(closed, T0 + 60 * MIN, { rootID: "ses_root", blockedMs: { 2: 3 * MIN } })
check("plan cerrado: t1 = closedAt, no now", C.t1 === T0 + 30 * MIN, C.t1)
check("plan cerrado: barra abierta llega a t1", C.rows[0].end === undefined && C.rows[0].start === T0 + 5 * MIN)
check("plan cerrado: bloqueo acaba en t1", C.rows[1].blocked[0]?.[1] === T0 + 30 * MIN)
check("rootID se pasa tal cual", C.rootID === "ses_root")
check("rootID por defecto vacío", planGantt(live, T0 + 60 * MIN).rootID === "")

const tickLabels = (span: number) => planGantt(view([]), T0 + span).ticks.map((t: { label: string }) => t.label)
check("ticks en segundos (45 s)", tickLabels(45_000).join(" ") === "+0s +10s +20s +30s +40s", tickLabels(45_000))
check("ticks en minutos (40 min)", tickLabels(40 * MIN).join(" ") === "+0m +5m +10m +15m +20m +25m +30m +35m +40m", tickLabels(40 * MIN))
check("ticks en horas (6 h)", tickLabels(6 * 60 * MIN)[1] === "+1h" && tickLabels(6 * 60 * MIN).length === 7, tickLabels(6 * 60 * MIN))
check("ticks en horas (3 días)", tickLabels(3 * 24 * 60 * MIN)[1] === "+12h", tickLabels(3 * 24 * 60 * MIN))
check("ticks en días (20 días)", tickLabels(20 * 24 * 60 * MIN).join(" ") === "+0d +7d +14d", tickLabels(20 * 24 * 60 * MIN))
check("plan de 0 ms: un solo tick", tickLabels(0).length === 1, tickLabels(0))
check("ticks: como mucho 9 por eje", [1, 45_000, 40 * MIN, 6 * 3600_000, 3 * 86_400_000, 20 * 86_400_000, 120 * 86_400_000, 700 * 86_400_000]
  .every((span) => tickLabels(span).length <= 9), [1, 45_000, 40 * MIN].map((s) => tickLabels(s).length))

// --- ganttText --------------------------------------------------------------

const count = (s: string, ch: string) => s.split(ch).length - 1

for (const width of [80, 160]) {
  console.log(`ganttText: ancho ${width}`)
  const lines: string[] = ganttText(L, width)
  const labelW = Math.min(40, Math.floor(width * 0.3))
  const cols = width - labelW - 1
  check("una cabecera de dos líneas y una por fila", lines.length === 2 + L.rows.length, lines.length)
  check("todas las líneas miden el ancho pedido", lines.every((l) => l.length === width), lines.map((l) => l.length))
  check("cabecera: etiquetas de tick al inicio del eje", lines[0]!.slice(labelW + 1).startsWith("+0"), lines[0])
  check("cabecera: una marca | por tick", count(lines[1]!, "|") === L.ticks.length, { marks: count(lines[1]!, "|"), ticks: L.ticks.length })

  const chart = (id: number) => lines[2 + L.rows.findIndex((r: { stepID: number }) => r.stepID === id)]!.slice(labelW + 1)
  const label = (id: number) => lines[2 + L.rows.findIndex((r: { stepID: number }) => r.stepID === id)]!.slice(0, labelW)
  check("nunca empezó: solo · (sin barra)", chart(4) === "·".repeat(cols), chart(4))
  check("entregado: 10 de 60 min en █", Math.abs(count(chart(1), "█") - (10 / 60) * cols) <= 1, chart(1))
  check("bloqueo: ░ ocupa 5 de 60 min del tramo", Math.abs(count(chart(3), "░") - (5 / 60) * cols) <= 1, chart(3))
  check("bloqueo: ░ dentro de la barra █", chart(3).indexOf("░") > chart(3).indexOf("█") && count(chart(3), "█") > 0, chart(3))
  check("en curso en plan abierto: la barra llega al final", chart(2).endsWith("█"), chart(2))
  check("reabierto: barra abierta desde su inicio original", chart(7).startsWith("·") && chart(7).includes("█") && chart(7).endsWith("█"), chart(7))
  check("etiqueta: marca de estado y #id", label(6).startsWith("✗ ") && label(3).startsWith("! ") && label(2).startsWith("> "), [label(6), label(3), label(2)])
  check("etiqueta: sangría para subpasos", label(2).startsWith("> ") && label(2).includes("  #2"), label(2))
  check("etiqueta: sin cortar si cabe", label(1).trimEnd() === "✓ #1 Paso", label(1))
}

console.log("ganttText: etiquetas largas y segmentos cortos")
{
  const long = view([step({ id: 1, title: "x".repeat(120), status: "delivered", startedAt: T0, finishedAt: T0 + 1000 })], { createdAt: T0 })
  const lay = planGantt(long, T0 + 2 * 3600_000)
  const [, , r1] = ganttText(lay, 80)
  check("etiqueta truncada con … al ancho de la columna", r1!.slice(0, 24).endsWith("…") && r1!.slice(0, 24).length === 24, r1)
  const tiny = view([step({ id: 1, status: "delivered", startedAt: T0 + 60 * MIN, finishedAt: T0 + 60 * MIN + 1000 })])
  const [, , t1Row] = ganttText(planGantt(tiny, T0 + 2 * 3600_000), 80)
  check("tramo de 1 s en un plan de 2 h: al menos una celda █", count(t1Row!, "█") >= 1, t1Row)
}

console.log("ganttText: plan vacío")
check("sin pasos: solo la cabecera", ganttText(planGantt(view([]), T0 + MIN), 80).length === 2)

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
