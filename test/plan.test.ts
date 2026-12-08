/**
 * Módulo plan: funciones puras y registro de la máquina.
 * Ejecutar: bun test/plan.test.ts
 */

import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const {
  parseStepMark,
  parseNeeds,
  createPlan,
  patchStep,
  applyUpdate,
  renderPlan,
  renderPlanMarkdown,
  summarizeUnfinished,
  planFingerprint,
} = await import(`${APEX}/plan.ts`)
const { readRecord, commitRecord, notePlace, listRecords } = await import(`${APEX}/core/registry.ts`)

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

// --- parseStepMark ----------------------------------------------------------

check("marca simple", parseStepMark("[step 2] migrar esquema") === 2)
check("marca con espacios y mayúsculas", parseStepMark("  [STEP 12]  lo que sea") === 12)
check("salta líneas vacías iniciales", parseStepMark("\n\n[step 3] algo") === 3)
check("sin marca → null", parseStepMark("haz esto [step 2]") === null)
check("marca en la segunda línea no vale", parseStepMark("hola\n[step 2] x") === null)
check("paso 0 no vale", parseStepMark("[step 0] x") === null)
check("vacío → null", parseStepMark("") === null)

// --- parseNeeds -------------------------------------------------------------

const needsReport = [
  "He revisado los ficheros.",
  "",
  "NEEDS",
  "kind: user",
  "question: ¿borro la tabla?",
  "unblocks: el paso 3",
  "done so far: migración preparada",
].join("\n")
check("NEEDS con kind user", parseNeeds(needsReport) === "user")
check("NEEDS kind research", parseNeeds("NEEDS\nkind: research\nquestion: x") === "research")
check("sin bloque → null", parseNeeds("todo bien, sin bloqueos") === null)
check("la palabra NEEDS suelta no vale", parseNeeds("the user NEEDS coffee") === null)

// --- createPlan / patchStep / applyUpdate ------------------------------------

const t0 = 1000
const plan = createPlan(
  {
    goal: "migrar la base sin cambiar la API",
    steps: [
      { title: "Leer la configuración", specialist: "explore" },
      { title: "Migrar el esquema", specialist: "fixer", files: ["db/schema.sql"] },
      { title: "Verificar", specialist: "explore", group: "verify" },
    ],
    source: "plan.md",
  },
  t0,
)
check("createPlan numera 1..n", plan.steps.map((s: { id: number }) => s.id).join(",") === "1,2,3")
check("createPlan estados pending", plan.steps.every((s: { status: string }) => s.status === "pending"))
check("createPlan versión 1 activa", plan.version === 1 && plan.active === true)

const p2 = patchStep(plan, 2, { status: "in-progress", childSessionID: "ses_abc" }, t0 + 1)
check("patchStep no muta el original", plan.steps[1].status === "pending" && p2.steps[1].status === "in-progress")
check("patchStep guarda la hija", p2.steps[1].childSessionID === "ses_abc")
check("patchStep con id desconocido no cambia nada", patchStep(plan, 99, { status: "failed" }) === plan)

const p3 = applyUpdate(p2, { set: [{ id: 1, status: "skipped" }], add: [{ title: "Desplegar", specialist: "build", after: 2 }], remove: [3] }, t0 + 2)
check("applyUpdate sube versión", p3.version === 2)
check("applyUpdate set", p3.steps.find((s: { id: number }) => s.id === 1)?.status === "skipped")
check("applyUpdate remove", !p3.steps.some((s: { id: number }) => s.id === 3))
check("applyUpdate add tras el 2 con id nuevo", (() => {
  const idx = p3.steps.findIndex((s: { title: string }) => s.title === "Desplegar")
  return idx === 2 && p3.steps[idx].id === 4
})())
check("applyUpdate goal", applyUpdate(plan, { goal: "otro objetivo" }, t0 + 3).goal === "otro objetivo")

// Un plan se cierra solo al entregarse todo (idle). Si un update deja pasos
// abiertos, la lista vuelve a estar activa: si no, /apex-plan y las
// delegaciones la darían por inexistente aunque el modelo acabe de añadir trabajo.
const closedPlan = {
  ...patchStep(patchStep(p3, 2, { status: "delivered" }, t0 + 3), 4, { status: "delivered" }, t0 + 3),
  active: false,
  closedAt: t0 + 3,
}
const reopenedByAdd = applyUpdate(closedPlan, { add: [{ title: "Revisar" }] }, t0 + 4)
check("plan cerrado + add con pasos pendientes: vuelve a activo", reopenedByAdd.active === true, reopenedByAdd)
check("plan cerrado + add: quita closedAt", !("closedAt" in reopenedByAdd), reopenedByAdd)
const reopenedBySet = applyUpdate(closedPlan, { set: [{ id: 2, status: "pending" }] }, t0 + 5)
check("plan cerrado + set a pending: vuelve a activo", reopenedBySet.active === true && !("closedAt" in reopenedBySet), reopenedBySet)
const stillClosed = applyUpdate(closedPlan, { goal: "otro objetivo" }, t0 + 6)
check("plan cerrado sin pasos abiertos tras el update: sigue cerrado", stillClosed.active === false && stillClosed.closedAt === t0 + 3, stillClosed)

// --- renderPlan / summarizeUnfinished / planFingerprint -----------------------

const p4 = patchStep(patchStep(p3, 2, { status: "blocked", note: "user" }, t0 + 4), 4, { status: "delivered" }, t0 + 5)
const rendered = renderPlan(p4)
check("render lleva objetivo y versión", rendered.startsWith("[apex · plan v2] Objetivo: migrar la base"))
check("render marca bloqueado", rendered.includes("⏸ 2 Migrar el esquema (fixer) · user"))
check("render marca entregado", rendered.includes("✓ 4 Desplegar (build)"))
check("render marca saltado", rendered.includes("– 1 Leer la configuración (explore)"))

check("summarize con bloqueado", summarizeUnfinished(p4) === "pasos sin terminar: 2 (bloqueado: user)")
const done = applyUpdate(p4, { set: [{ id: 2, status: "delivered" }] }, t0 + 6)
check("summarize sin pendientes → null", summarizeUnfinished(done) === null)
check("fingerprint cambia con el estado", planFingerprint(p4) !== planFingerprint(done))
check("fingerprint estable", planFingerprint(p4) === planFingerprint(p4))

// --- renderPlanMarkdown (fichero que ve la persona: apex_plan_show) ----------

const mdPlan = patchStep(patchStep(plan, 1, { status: "delivered" }, t0 + 7), 2, { status: "in-progress" }, t0 + 7)
const md = renderPlanMarkdown(mdPlan)
check("markdown: título con la primera línea del objetivo", md.startsWith("# Plan: migrar la base sin cambiar la API\n"), md)
check("markdown: paso entregado con [x] y especialista", md.includes("- [x] 1. Leer la configuración _(explore)_ <!-- step: 1 -->"), md)
check("markdown: paso en curso con [/]", md.includes("- [/] 2. Migrar el esquema _(fixer)_ <!-- step: 2 -->"), md)
check("markdown: paso pendiente con [ ] y ancla estable", md.includes("- [ ] 3. Verificar _(explore)_ <!-- step: 3 -->"), md)
check("markdown: sección de comentarios tras los pasos", md.includes("## Comentarios") && md.indexOf("## Comentarios") > md.indexOf("## Pasos"), md)
check("markdown: saltado con [~] y bloqueado con [!] + nota", (() => {
  const text = renderPlanMarkdown(p4)
  return text.includes("- [~] 1. Leer la configuración _(explore)_ <!-- step: 1 -->") &&
    text.includes("- [!] 2. Migrar el esquema _(fixer)_ — user <!-- step: 2 -->") &&
    text.includes("- [x] 4. Desplegar _(build)_ <!-- step: 4 -->")
})(), renderPlanMarkdown(p4))

// --- registro de la máquina ---------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "apex-registry-"))

check("readRecord inexistente → vacío", (() => {
  const r = readRecord("ses_nada", dir)
  return r.rootID === "ses_nada" && r.updatedAt === 0
})())

commitRecord("ses_raiz1", (r: Record<string, unknown>) => ({ ...r, plan }), dir, 111)
const back = readRecord("ses_raiz1", dir)
check("commitRecord escribe y relee", (back.plan as { goal: string })?.goal === plan.goal && back.updatedAt === 111)

commitRecord("ses_raiz1", (r: Record<string, unknown>) => ({ ...r, extra: 7 }), dir, 222)
const merged = readRecord("ses_raiz1", dir)
check("commitRecord releer-cambiar-escribir conserva lo demás", (merged.plan as { goal: string })?.goal === plan.goal && merged.extra === 7)

writeFileSync(join(dir, "ses_rota.json"), "{esto no es json")
check("fichero corrupto → vacío sin reventar", readRecord("ses_rota", dir).updatedAt === 0)

const withPlace = notePlace(notePlace({ rootID: "x", updatedAt: 0 }, { directory: "/a", projectID: "p1" }, 10), { directory: "/a" }, 20)
check("notePlace no duplica el último", withPlace.projects?.length === 1)
const moved = notePlace(withPlace, { directory: "/b" }, 30)
check("notePlace añade el nuevo", moved.projects?.length === 2 && moved.projects?.[1].directory === "/b")

commitRecord("ses_raiz2", (r: Record<string, unknown>) => r, dir, 999)
const list = listRecords(dir)
check("listRecords ordena por updatedAt desc", list[0]?.rootID === "ses_raiz2" && list.some((r: { rootID: string }) => r.rootID === "ses_raiz1"))

check("IDs raros no escapan del directorio", (() => {
  commitRecord("../fuera", (r: Record<string, unknown>) => r, dir, 5)
  return listRecords(dir).some((r: { rootID: string }) => r.rootID === "___fuera")
})())

// --- bloqueo entre procesos (fase 0: sin él se perdían 560 de 800 escrituras) ---

const lockDir = mkdtempSync(join(tmpdir(), "apex-registry-lock-"))
const writer = join(lockDir, "writer.ts")
writeFileSync(
  writer,
  `const { commitRecord } = await import("${APEX}/core/registry.ts")
const [dir, n, tag] = process.argv.slice(2)
for (let i = 0; i < Number(n); i++)
  commitRecord("ses_conc", (r) => ({ ...r, [tag]: (r[tag] ?? 0) + 1, total: (r.total ?? 0) + 1 }), dir)
`,
)
const tags = ["a", "b", "c", "d", "e", "f"]
const procs = tags.map((tag) =>
  Bun.spawn([process.execPath, writer, join(lockDir, "reg"), "200", tag], { stdout: "ignore", stderr: "inherit" }),
)
await Promise.all(procs.map((p) => p.exited))
const conc = readRecord("ses_conc", join(lockDir, "reg"))
check(
  "6 procesos × 200 escrituras concurrentes: ninguna se pierde",
  conc.total === 1200 && tags.every((g) => conc[g] === 200),
  conc,
)

// Un bloqueo de un proceso muerto (más viejo que la caducidad) se retira solo.
const staleDir = join(lockDir, "stale")
mkdirSync(staleDir, { recursive: true })
const staleLock = join(staleDir, "ses_x.json.lock")
mkdirSync(staleLock)
const old = new Date(Date.now() - 60_000)
utimesSync(staleLock, old, old)
commitRecord("ses_x", (r: Record<string, unknown>) => ({ ...r, ok: true }), staleDir)
check("bloqueo caducado: se retira y se escribe", readRecord("ses_x", staleDir).ok === true)

// -----------------------------------------------------------------------------

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
