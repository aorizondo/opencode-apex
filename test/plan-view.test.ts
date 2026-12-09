/**
 * Vista del plan para la TUI (plan.ts: planView, onPlanCommitted, commitPlan) y el evento plan.updated.
 * Sin servidor ni OpenCode: el registro va a un directorio temporal y el oyente es falso.
 * Ejecutar: bun test/plan-view.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const plan = await import(`${APEX}/plan.ts`)
const registry = await import(`${APEX}/core/registry.ts`)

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

const NOW = Date.parse("2026-12-09T10:00:00Z")

// Árbol: 1 «Preparar» (raíz) con hijos 2 y 3; 4 «Publicar» espera a 1.
function treePlan() {
  return plan.createPlan(
    {
      goal: "Publicar la versión",
      steps: [
        { title: "Preparar" },
        { title: "Exportar", parent: 1 },
        { title: "Validar", parent: 1 },
        { title: "Publicar", dependsOn: [1] },
      ],
    },
    NOW,
  )
}

console.log("planView")

check("sin plan → null", plan.planView(undefined) === null)

{
  let p = treePlan()
  p = plan.patchStep(p, 2, { status: "delivered" }, NOW)
  p = plan.patchStep(p, 3, { status: "in-progress" }, NOW)
  const view = plan.planView(p)

  check("orden de vista: el hijo sigue a su padre", JSON.stringify(view.steps.map((s: { id: number }) => s.id)) === "[1,2,3,4]", view.steps.map((s: { id: number }) => s.id))
  check("profundidad: hijos a 1, raíces a 0", JSON.stringify(view.steps.map((s: { depth: number }) => s.depth)) === "[0,1,1,0]")
  check("waitingOn: el padre espera a su hijo abierto", JSON.stringify(view.steps[0].waitingOn) === "[3]", view.steps[0].waitingOn)
  check("waitingOn: un paso sin nada que esperar no lleva la clave", !("waitingOn" in view.steps[1]))
  check("waitingOn: la dependencia sin terminar aparece", JSON.stringify(view.steps[3].waitingOn) === "[1]", view.steps[3].waitingOn)
  check("progress.done cuenta solo los entregados", view.progress.done === 1, view.progress)
  check("progress.total son todos los pasos", view.progress.total === 4, view.progress)
  check("progress.current es el primer paso en curso", view.progress.current?.id === 3 && view.progress.current?.title === "Validar", view.progress.current)
  check("goal y version del plan", view.goal === "Publicar la versión" && view.version === p.version)
  check("markdown es renderPlanMarkdown", view.markdown === plan.renderPlanMarkdown(p))
  check("el paso lleva su estado tal cual", view.steps[1].status === "delivered" && view.steps[2].status === "in-progress")
}

{
  // Sin paso en curso: no hay `current`. Un paso con nota la lleva en la vista.
  let p = treePlan()
  p = plan.patchStep(p, 4, { status: "blocked", note: "user" }, NOW)
  const view = plan.planView(p)
  check("sin paso en curso → progress.current ausente", !("current" in view.progress) && view.progress.done === 0)
  check("nota del paso en la vista", view.steps[3].note === "user", view.steps[3])
}

{
  // Un paso saltado cuenta como terminado: el avance puede llegar a total/total.
  let p = treePlan()
  p = plan.patchStep(p, 2, { status: "delivered" }, NOW)
  p = plan.patchStep(p, 4, { status: "skipped" }, NOW)
  const view = plan.planView(p)
  check("progress.done cuenta entregados y saltados", view.progress.done === 2, view.progress)
}

console.log("\nplan.updated (commitPlan con emisor falso)")

{
  const dir = mkdtempSync(join(tmpdir(), "apex-plan-view-"))
  const seen: { rootID: string; version: number }[] = []
  const off = plan.onPlanCommitted((rootID: string, p: { version: number }) => seen.push({ rootID, version: p.version }))

  const first = plan.commitPlan("root-view-1", () => treePlan(), dir)
  check("un commit correcto emite una vez", seen.length === 1, seen)
  check("el evento lleva la raíz", seen[0]?.rootID === "root-view-1", seen[0])
  check("el evento lleva la versión escrita", seen[0]?.version === first.version, { seen: seen[0], first: first.version })

  const second = plan.commitPlan("root-view-1", (p: unknown) => plan.patchStep(p, 2, { status: "delivered" }, NOW), dir)
  check("cada commit vuelve a emitir", seen.length === 2 && seen[1]?.version === second.version, seen)

  const none = plan.commitPlan("root-view-2", (p: unknown) => p, dir)
  check("sin plan que escribir no hay emisión", none === undefined && seen.length === 2, seen)

  off()
  plan.commitPlan("root-view-1", (p: unknown) => plan.patchStep(p, 3, { status: "delivered" }, NOW), dir)
  check("tras darse de baja no llega nada", seen.length === 2, seen)

  const failing = plan.onPlanCommitted(() => {
    throw new Error("oyente roto (esperado en el test)")
  })
  const after = plan.commitPlan("root-view-1", (p: unknown) => plan.patchStep(p, 4, { status: "pending" }, NOW), dir)
  const stored = registry.readRecord("root-view-1", dir)
  check("un oyente que falla no deshace el commit", after !== undefined && plan.planFromRecord(stored)?.version === after.version, stored)
  failing()
}

console.log("\ntiempos, dependientes y resumen (now fijo)")

{
  // Pasos: 1 (entregado, con tiempo), 2 (en curso, espera a 1), 3 (sin empezar).
  let p = plan.createPlan({ goal: "Vista rica", steps: [{ title: "Uno" }, { title: "Dos", dependsOn: [1] }, { title: "Tres" }] }, NOW)
  p = plan.patchStep(p, 1, { status: "in-progress" }, NOW + 1000)
  p = plan.patchStep(p, 1, { status: "delivered" }, NOW + 4000)
  p = plan.patchStep(p, 2, { status: "in-progress" }, NOW + 5000)
  const view = plan.planView(p, NOW + 9000)

  check("tiempos: startedAt y finishedAt del paso entregado", view.steps[0].startedAt === NOW + 1000 && view.steps[0].finishedAt === NOW + 4000, view.steps[0])
  check("durationMs: finishedAt - startedAt", view.steps[0].durationMs === 3000, view.steps[0].durationMs)
  check("durationMs: en curso usa la hora del servidor", view.steps[1].durationMs === 4000 && !("finishedAt" in view.steps[1]), view.steps[1])
  check("sin startedAt no hay durationMs ni startedAt", !("durationMs" in view.steps[2]) && !("startedAt" in view.steps[2]), view.steps[2])
  check("dependsOn lleva todas las dependencias, también las terminadas", JSON.stringify(view.steps[1].dependsOn) === "[1]", view.steps[1].dependsOn)
  check("dependents: quién depende del paso", JSON.stringify(view.steps[0].dependents) === "[2]", view.steps[0].dependents)
  check("dependents ausente si nadie depende", !("dependents" in view.steps[2]))
  check("plan: createdAt, now y elapsedMs con plan abierto", view.createdAt === NOW && view.now === NOW + 9000 && view.elapsedMs === 9000, view)
  check("plan: sin closedAt no hay clave", !("closedAt" in view))
  const closed = plan.planView({ ...p, active: false, closedAt: NOW + 6000 }, NOW + 9000)
  check("plan cerrado: elapsedMs usa closedAt", closed.elapsedMs === 6000 && closed.closedAt === NOW + 6000, closed)
  check("sin detalle no hay clave detail", !("detail" in view))
  const withDetail = plan.planView(p, NOW + 9000, { path: "/tmp/x-detail.md", updatedAt: NOW + 8000 })
  check("con detalle, plan.view lleva path y updatedAt", JSON.stringify(withDetail.detail) === JSON.stringify({ path: "/tmp/x-detail.md", updatedAt: NOW + 8000 }), withDetail.detail)
  check("planView sin now usa la hora actual", typeof plan.planView(p).now === "number")
}

{
  // Árbol: dependientes = solo quien lo tiene en dependsOn; los hijos se ven en el árbol, no aquí.
  const view = plan.planView(treePlan())
  check("dependents: solo dependencias explícitas, sin los hijos", JSON.stringify(view.steps[0].dependents) === "[4]", view.steps[0].dependents)
  check("parent del hijo en la vista", view.steps[1].parent === 1, view.steps[1])
  check("sin dependientes no hay clave", !("dependents" in view.steps[1]) && !("dependents" in view.steps[3]))
}

{
  // Planes viejos (sin tiempos, sin detalle, sin cierre): la vista sigue saliendo.
  const legacy = { goal: "viejo", steps: [{ id: 1, title: "a", status: "pending", updatedAt: NOW }], version: 1, active: true, createdAt: NOW, updatedAt: NOW }
  const view = plan.planView(legacy, NOW + 10)
  check("plan viejo: se ve con elapsedMs y now", view.elapsedMs === 10 && view.now === NOW + 10 && view.steps.length === 1, view)
  check("plan viejo: el paso no lleva tiempos", !("startedAt" in view.steps[0]) && !("durationMs" in view.steps[0]))
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
