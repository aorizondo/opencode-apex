/**
 * Módulo plan: funciones puras y registro de la máquina.
 * Ejecutar: bun test/plan.test.ts
 */

import { mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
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
  renderPlanForModel,
  renderPlanMarkdown,
  summarizeUnfinished,
  planFingerprint,
  listPlans,
  renderPlanList,
  matchPlan,
  planCommandArgument,
  otherPlansLine,
  planCommandText,
  appendPanelLine,
  panelRootFor,
  renderPlanHtml,
  checkTree,
  stepWaitingOn,
  readySteps,
  orderedSteps,
  delegationVerdict,
  openStepIDs,
  noticedOpenIDs,
  freshOpenIDs,
  keepNotice,
} = await import(`${APEX}/plan.ts`)
const { readRecord, commitRecord, notePlace, listRecords } = await import(`${APEX}/core/registry.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)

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
check("render lleva objetivo y versión", rendered.startsWith("[apex · plan v2] Goal: migrar la base"))
check("render marca bloqueado", rendered.includes("⏸ 2 Migrar el esquema (fixer) · user"))
check("render marca entregado", rendered.includes("✓ 4 Desplegar (build)"))
check("render marca saltado", rendered.includes("– 1 Leer la configuración (explore)"))

check("summarize con bloqueado", summarizeUnfinished(p4) === "unfinished steps: 2 (blocked: user)")
const done = applyUpdate(p4, { set: [{ id: 2, status: "delivered" }] }, t0 + 6)
check("summarize sin pendientes → null", summarizeUnfinished(done) === null)
check("fingerprint cambia con el estado", planFingerprint(p4) !== planFingerprint(done))
check("fingerprint estable", planFingerprint(p4) === planFingerprint(p4))

// --- avisos al quedar idle: uno por paso abierto, no uno por huella ----------

const sameIDs = (a: number[], b: number[]) => JSON.stringify(a) === JSON.stringify(b)
const noticePlan = {
  goal: "avisos",
  version: 1,
  active: true,
  createdAt: t0,
  updatedAt: t0,
  steps: [
    { id: 1, title: "a", status: "pending", updatedAt: t0 },
    { id: 2, title: "b", status: "delivered", updatedAt: t0 },
    { id: 3, title: "c", status: "blocked", note: "user", updatedAt: t0 },
  ],
}
check("abiertos: pendientes, en curso y bloqueados", sameIDs(openStepIDs(noticePlan), [1, 3]))
check("sin avisos previos: todos los abiertos son nuevos", sameIDs(freshOpenIDs(noticePlan), [1, 3]))
check("keepNotice sin avisos: mismo plan", keepNotice(noticePlan) === noticePlan)

const ntNoticed = keepNotice({ ...noticePlan, noticedOpen: openStepIDs(noticePlan) })
const ntMoved = keepNotice(patchStep(ntNoticed, 1, { status: "in-progress" }, t0 + 1))
check("mismo conjunto de abiertos tras marcar uno: no avisa", freshOpenIDs(ntMoved).length === 0, freshOpenIDs(ntMoved))
const ntAdded = applyUpdate(ntMoved, { add: [{ title: "d" }] }, t0 + 2)
const newID = ntAdded.steps[ntAdded.steps.length - 1].id
check("paso nuevo: avisa solo de ese", sameIDs(freshOpenIDs(keepNotice(ntAdded)), [newID]), freshOpenIDs(keepNotice(ntAdded)))
const ntDone = keepNotice(patchStep(ntNoticed, 1, { status: "delivered" }, t0 + 3))
check("paso cerrado: sale de los avisados", !noticedOpenIDs(ntDone).includes(1), noticedOpenIDs(ntDone))
const ntReopened = keepNotice(patchStep(ntDone, 1, { status: "pending" }, t0 + 4))
check("paso reabierto: vuelve a avisar", sameIDs(freshOpenIDs(ntReopened), [1]), freshOpenIDs(ntReopened))
const blockedNow = keepNotice(patchStep(ntNoticed, 3, { status: "blocked", note: "tool" }, t0 + 5))
check("abierto que cambia de bloqueo: no avisa de nuevo", freshOpenIDs(blockedNow).length === 0)

const legacy = { ...noticePlan, closeNoticeHash: planFingerprint(noticePlan) }
check("migración: lee los abiertos de closeNoticeHash", sameIDs(noticedOpenIDs(legacy), [1, 3]), noticedOpenIDs(legacy))
check("migración: plan ya avisado no vuelve a avisar", freshOpenIDs(legacy).length === 0)
const migrated = keepNotice(legacy)
check("migración: escribe noticedOpen y quita closeNoticeHash", sameIDs(migrated.noticedOpen ?? [], [1, 3]) && migrated.closeNoticeHash === undefined, migrated)
const legacyNew = applyUpdate(legacy, { add: [{ title: "e" }] }, t0 + 6)
check("migración + paso nuevo: avisa solo del nuevo", sameIDs(freshOpenIDs(legacyNew), [legacyNew.steps[legacyNew.steps.length - 1].id]))
const legacyClosed = keepNotice(patchStep(legacy, 1, { status: "delivered" }, t0 + 7))
const legacyReopen = keepNotice(patchStep(legacyClosed, 1, { status: "pending" }, t0 + 8))
check("migración + cerrado y reabierto: avisa del reabierto", sameIDs(freshOpenIDs(legacyReopen), [1]), freshOpenIDs(legacyReopen))

// --- renderPlanMarkdown (fichero que ve la persona: apex_plan_show) ----------

const mdPlan = patchStep(patchStep(plan, 1, { status: "delivered" }, t0 + 7), 2, { status: "in-progress" }, t0 + 7)
const md = renderPlanMarkdown(mdPlan)
check("markdown: título con la primera línea del objetivo", md.startsWith("# Plan: migrar la base sin cambiar la API\n"), md)
check("markdown: paso entregado con [x] y especialista", md.includes("- [x] 1. Leer la configuración _(explore)_ <!-- step: 1 -->"), md)
check("markdown: paso en curso con [/]", md.includes("- [/] 2. Migrar el esquema _(fixer)_ <!-- step: 2 -->"), md)
check("markdown: paso pendiente con [ ] y ancla estable", md.includes("- [ ] 3. Verificar _(explore)_ <!-- step: 3 -->"), md)
check("markdown: sección de comentarios tras los pasos", md.includes("## Comments") && md.indexOf("## Comments") > md.indexOf("## Steps"), md)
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

// --- enumeración de planes (/apex-plan list, apex_plan_show por ID) -----------

const plansDir = mkdtempSync(join(tmpdir(), "apex-plans-"))
const sumPlan = createPlan({ goal: "Primera línea del objetivo\nDetalle que no sale", steps: [{ title: "a" }, { title: "b" }, { title: "c" }] }, t0)
const doneOne = patchStep(sumPlan, 1, { status: "delivered" }, t0 + 1) // patchStep no sube la versión: sigue en v1
commitRecord("ses_plana0001111aaaa", (r: Record<string, unknown>) => ({ ...r, plan: doneOne }), plansDir, 300)
const closedSum = { ...patchStep(createPlan({ goal: "Cerrado", steps: [{ title: "x" }] }, t0), 1, { status: "delivered" }, t0), active: false, closedAt: t0 }
commitRecord("ses_planb0002222bbbb", (r: Record<string, unknown>) => ({ ...r, plan: closedSum }), plansDir, 200)
commitRecord("ses_sinplan333cccc", (r: Record<string, unknown>) => ({ ...r, extra: 1 }), plansDir, 400)
commitRecord("ses_movido4444dddd", (r: Record<string, unknown>) => ({ ...r, plan: closedSum }), plansDir, 100)
commitRecord("ses_movido4444dddd", (r: Record<string, unknown>) => notePlace(r, { directory: "/proyectos/apex" }), plansDir, 101)

const listed = listPlans(plansDir)
check("listPlans: solo las fichas con plan, la más reciente primero", listed.map((p: { rootID: string }) => p.rootID).join(",") === "ses_plana0001111aaaa,ses_planb0002222bbbb,ses_movido4444dddd", listed)
check("listPlans: progreso y estado", listed[0].entregados === 1 && listed[0].total === 3 && listed[0].active === true, listed[0])
check("listPlans: plan cerrado", listed[1].active === false && listed[1].entregados === 1 && listed[1].total === 1, listed[1])
check("listPlans: sin proyecto conocido no hay directory; con session.moved, el último", !("directory" in listed[0]) && listed[2].directory === "/proyectos/apex", listed)
check("listPlans: directorio vacío → []", listPlans(join(plansDir, "no-existe")).length === 0)

const summary = listed[0]
check("resumen: goal completo (renderPlanList lo recorta)", summary.goal === "Primera línea del objetivo\nDetalle que no sale", summary)

const listText = renderPlanList(listed, "ses_planb0002222bbbb")
check("lista: cabecera con el total", listText.startsWith("[apex · plans] 3 plans"), listText)
check("lista: línea numerada con últimos 8, progreso y estado", listText.includes("1. 1111aaaa · active · 1/3 delivered · v1 · Primera línea del objetivo"), listText)
check("lista: marca la sesión actual", listText.includes("2. 2222bbbb · closed · 1/1 delivered · v1 · Cerrado · this session"), listText)
check("lista: nombre de proyecto si lo hay", listText.includes("3. 4444dddd · closed · 1/1 delivered · v1 · Cerrado · apex"), listText)
check("lista: objetivo largo se recorta con …", renderPlanList([{ ...summary, goal: "x".repeat(80) }]).includes("x".repeat(59) + "…"))
check("lista vacía", renderPlanList([]).includes("No plan registered"))
check("lista: ruta del detalle en línea propia", renderPlanList([{ ...summary, detailPath: "/p/.opencode/apex/plans/plan-1-detail.md" }]).includes("\n   Detail: /p/.opencode/apex/plans/plan-1-detail.md"))
check("lista: sin detalle, sin línea Detail", !renderPlanList([summary]).includes("Detail:"))

check("matchPlan por últimos 8", matchPlan(listed, "1111aaaa") === listed[0])
check("matchPlan por ID completo", matchPlan(listed, "ses_planb0002222bbbb") === listed[1])
check("matchPlan: menos de 8 caracteres no sirve como sufijo", matchPlan(listed, "bbbb") === undefined)
check("matchPlan: inexistente → undefined", matchPlan(listed, "zzzzzzzzzz") === undefined)
const twins = [{ ...summary, rootID: "ses_one_SAMEEND" }, { ...summary, rootID: "ses_two_SAMEEND" }]
check("matchPlan: sufijo ambiguo → 'ambiguous'", matchPlan(twins, "_SAMEEND") === "ambiguous")
check("matchPlan: sufijo único entre varios → ese plan", matchPlan(twins, "one_SAMEEND") === twins[0])

check("argumento de /apex-plan: tras el nombre del comando", planCommandArgument({ text: "/apex-plan list" }) === "list")
check("argumento de /apex-plan: vacío", planCommandArgument({ text: "/apex-plan" }) === "")
check("argumento de /apex-plan: sin texto → vacío", planCommandArgument(undefined) === "" && planCommandArgument({}) === "")

check("otros planes: cuenta los que no son el actual", otherPlansLine(listed, "ses_planb0002222bbbb") === "Other plans: 2 (use /apex-plan list)")
check("otros planes: ninguno → null", otherPlansLine([listed[0]], listed[0].rootID) === null)

const loadFrom = (table: Record<string, unknown>) => (id: string) => table[id]
const table = { ses_plana0001111aaaa: doneOne, ses_planb0002222bbbb: closedSum }
check("comando sin argumento: plan de la sesión + aviso de otros", (() => {
  const text = planCommandText({ rootID: "ses_plana0001111aaaa", argument: "", plans: listed, load: loadFrom(table) })
  return text.startsWith("[apex · plan v1] Goal: Primera línea") && text.endsWith("Other plans: 2 (use /apex-plan list)")
})())
check("comando sin argumento y sin plan: mensaje propio + aviso", (() => {
  const text = planCommandText({ rootID: "ses_nadie", argument: "", plans: listed, load: loadFrom({}) })
  return text.startsWith("[apex · plan] No plan registered in this task.") && text.includes("Other plans: 3")
})())
check("comando 'list' → lista de la máquina", planCommandText({ rootID: "ses_nadie", argument: "LIST", plans: listed, load: loadFrom({}) }) === renderPlanList(listed, "ses_nadie"))
check("comando con ID → renderPlan de ese plan", planCommandText({ rootID: "ses_nadie", argument: "2222bbbb", plans: listed, load: loadFrom(table) }).startsWith("[apex · plan v1] Goal: Cerrado"))
check("comando con ID inexistente → aviso", planCommandText({ rootID: "ses_nadie", argument: "nopeNOPE", plans: listed, load: loadFrom(table) }).includes("No plan with ID"))
{
  // /apex-plan: la línea «Detail: <ruta>» solo si el plan tiene un fichero de detalle que existe
  const tm = await import(`${APEX}/plan.ts`)
  const detailDir = mkdtempSync(join(tmpdir(), "apex-cmd-detail-"))
  const detailPath = tm.writePlanDetail(detailDir, "ses_planz0009999zzzz", "# d")
  const withFile = { ...doneOne, detailPath }
  const text = planCommandText({ rootID: "ses_plana0001111aaaa", argument: "", plans: listed, load: () => withFile })
  check("comando: línea Detail con la ruta completa", text.includes(`\nDetail: ${detailPath}`), text)
  check("comando por ID: línea Detail con la ruta completa", planCommandText({ rootID: "ses_nadie", argument: "1111aaaa", plans: listed, load: () => withFile }).endsWith(`\nDetail: ${detailPath}`))
  check("comando sin detalle: sin línea Detail", !planCommandText({ rootID: "ses_plana0001111aaaa", argument: "", plans: listed, load: loadFrom(table) }).includes("Detail:"))
}

// --- enlace al panel (/apex-plan, /apex-plan-approve) -------------------------

check("línea del panel con URL", appendPanelLine("[apex · plan v1] Objetivo: X", "https://panel.test/t") === "[apex · plan v1] Objetivo: X\nPanel: https://panel.test/t")
check("sin URL el texto sale intacto", appendPanelLine("[apex · plan v1] Objetivo: X", null) === "[apex · plan v1] Objetivo: X")
check("URL vacía no añade línea", appendPanelLine("texto", "") === "texto")
const panelList = [{ rootID: "ses_aaaa1111bbbb2222", goal: "G", active: true, entregados: 0, total: 1, version: 1, updatedAt: 0 }]
check("panel sin argumento → plan de esta sesión", panelRootFor("", "ses_root", panelList) === "ses_root")
check("panel con list → plan de esta sesión", panelRootFor("list", "ses_root", panelList) === "ses_root")
check("panel con ID → ese plan", panelRootFor("1111bbbb2222", "ses_root", panelList) === "ses_aaaa1111bbbb2222")
check("panel con ID inexistente → sin plan", panelRootFor("nopeNOPE", "ses_root", panelList) === undefined)
const htmlPlan = createPlan({ goal: "Probar <b>&\"", steps: [{ title: "Paso <script>" }] })
const html = renderPlanHtml(htmlPlan)
check("HTML del plan escapa el objetivo y los títulos", html.includes("Probar &lt;b&gt;&amp;&quot;") && html.includes("Paso &lt;script&gt;") && !html.includes("<script>"))
check("HTML del plan sin botones (solo lectura)", !html.includes("<button") && !html.includes("<script"))

// --- árbol de pasos: subpasos y dependencias (fase 5) -------------------------

const bad = (steps: unknown[]) => checkTree(createPlan({ goal: "g", steps: steps as never }, t0).steps)
check("árbol válido: sin error", bad([{ title: "a" }, { title: "b", parent: 1 }, { title: "c", dependsOn: [1] }]) === null)
check("ciclo de padres rechazado", /cycle/.test(bad([{ title: "a", parent: 2 }, { title: "b", parent: 1 }]) ?? ""))
check("ciclo de dependencias rechazado", /cycle/.test(bad([{ title: "a", dependsOn: [2] }, { title: "b", dependsOn: [1] }]) ?? ""))
check("hijo que depende de su padre rechazado (deadlock)", /cycle/.test(bad([{ title: "a" }, { title: "b", parent: 1, dependsOn: [1] }]) ?? ""))
check("paso que depende de sí mismo rechazado", /itself/.test(bad([{ title: "a", dependsOn: [1] }]) ?? ""))
check("paso que es su propio padre rechazado", /its own parent/.test(bad([{ title: "a", parent: 1 }]) ?? ""))
check("dependencia a id inexistente rechazada", /depends on step 9, which does not exist/.test(bad([{ title: "a", dependsOn: [9] }]) ?? ""))
check("padre inexistente rechazado", /does not exist/.test(bad([{ title: "a", parent: 4 }]) ?? ""))

const tree = createPlan({
  goal: "árbol",
  steps: [{ title: "Raíz" }, { title: "Hijo", parent: 1 }, { title: "Nieto", parent: 2 }, { title: "Suelto", dependsOn: [2] }],
}, t0)
check("espera: el padre espera a sus hijos abiertos", JSON.stringify(stepWaitingOn(tree, 1)) === "[2]")
check("espera: el hijo espera a su dependencia; el dependiente, a su paso", JSON.stringify(stepWaitingOn(tree, 4)) === "[2]")
check("listos: solo la hoja sin esperas", JSON.stringify(readySteps(tree)) === "[3]", readySteps(tree))

const nested = patchStep(tree, 3, { status: "delivered" }, t0 + 1)
check("cierre del padre: al entregar el nieto, el hijo queda entregado", nested.steps.find((s: { id: number }) => s.id === 2)?.status === "delivered")
check("cierre en cadena: el abuelo también", nested.steps.find((s: { id: number }) => s.id === 1)?.status === "delivered")
check("tras cerrar, el dependiente queda listo", JSON.stringify(readySteps(nested)) === "[4]", readySteps(nested))
const reopened = patchStep(nested, 3, { status: "in-progress" }, t0 + 2)
check("reabrir un hijo reabre al padre", reopened.steps.find((s: { id: number }) => s.id === 1)?.status === "pending")
const skipped = patchStep(tree, 2, { status: "skipped" }, t0 + 3)
check("saltado cuenta como terminado para la espera", JSON.stringify(stepWaitingOn(skipped, 4)) === "[]")
const fail = patchStep(tree, 3, { status: "failed" }, t0 + 4)
check("fallido no cuenta como terminado: su padre sigue esperando", JSON.stringify(stepWaitingOn(fail, 2)) === "[3]" && fail.steps[0].status === "pending", stepWaitingOn(fail, 2))

const orderTree = orderedSteps(tree).map((x: { step: { id: number }; depth: number }) => `${x.step.id}:${x.depth}`).join(",")
check("orden de vista: hijos tras su padre, con profundidad", orderTree === "1:0,2:1,3:2,4:0", orderTree)

const treeLines = renderPlan(tree).split("\n")
check("render: hijos con sangría por nivel", treeLines[2] === "  · 2 Hijo · waits on: 3" && treeLines[3] === "    · 3 Nieto", treeLines)
check("render: 'espera a' en pasos que esperan", treeLines[1] === "· 1 Raíz · waits on: 2" && treeLines[4] === "· 4 Suelto · waits on: 2", treeLines)
check("render: línea 'Listos' al final", treeLines[treeLines.length - 1] === "Ready: 3", treeLines)
const treeMd = renderPlanMarkdown(tree).split("\n")
check("markdown: hijos con sangría y 'espera a'", treeMd.includes("  - [ ] 2. Hijo — waits on: 3 <!-- step: 2 -->") && treeMd.includes("    - [ ] 3. Nieto <!-- step: 3 -->"), treeMd)
check("markdown: línea 'Listos'", treeMd.includes("Ready: 3"))
const treeHtml = renderPlanHtml(tree)
check("HTML: sangría y 'espera a'", treeHtml.includes("&nbsp;&nbsp;&nbsp;&nbsp;Hijo") && treeHtml.includes("waits on: 3"))

// Regresión: un plan plano (sin parent ni dependsOn) se ve exactamente igual que antes.
const flat = createPlan({ goal: "g", steps: [{ title: "a" }, { title: "b" }] }, t0)
check("regresión: render plano exacto", renderPlan(flat) === "[apex · plan v1] Goal: g\n· 1 a\n· 2 b", renderPlan(flat))
const modelTree = renderPlanForModel(tree).split("\n")
check("render del modelo: en inglés, con sangría y 'waits on'", modelTree[0] === "[apex · plan v" + tree.version + "] Goal: " + tree.goal && modelTree[2] === "  · 2 Hijo · waits on: 3" && modelTree[3] === "    · 3 Nieto", modelTree)
check("render del modelo: 'Ready' al final, sin texto en español", modelTree[modelTree.length - 1] === "Ready: 3" && !renderPlanForModel(tree).includes("Objetivo"), modelTree)
check("render del modelo plano: igual que el de persona salvo idioma", renderPlanForModel(flat) === "[apex · plan v1] Goal: g\n· 1 a\n· 2 b", renderPlanForModel(flat))
check("regresión: markdown plano sin sangría ni 'Listos'", renderPlanMarkdown(flat).includes("- [ ] 1. a <!-- step: 1 -->") && !renderPlanMarkdown(flat).includes("Ready"))
check("regresión: sin dependencias, todos los pendientes están listos", JSON.stringify(readySteps(flat)) === "[1,2]")
check("regresión: sin 'parent' ni 'dependsOn' en los pasos", flat.steps.every((s: object) => !("parent" in s) && !("dependsOn" in s)))

// Cambios del árbol con apex_plan_update (applyUpdate)
const grown = applyUpdate(flat, { add: [{ title: "x" }, { title: "y", dependsOn: [3] }] }, t0 + 5)
check("add: los pasos nuevos reciben IDs consecutivos desde lastID + 1", grown.steps.map((s: { id: number }) => s.id).join(",") === "1,2,3,4" && grown.lastID === 4, grown.steps)
check("add: dependsOn puede apuntar a un paso nuevo del mismo add", JSON.stringify(grown.steps[3].dependsOn) === "[3]" && checkTree(grown.steps) === null)
const cyclic = applyUpdate(grown, { set: [{ id: 3, dependsOn: [4] }] }, t0 + 6)
check("update que crea un ciclo: se detecta en checkTree", /cycle/.test(checkTree(cyclic.steps) ?? ""))
const unparented = applyUpdate(tree, { set: [{ id: 2, parent: null }] }, t0 + 7)
check("set parent null: el paso pasa a raíz", unparented.steps[1].parent === undefined && checkTree(unparented.steps) === null)
check("set parent 0 (como lo manda la tool): el paso pasa a raíz", applyUpdate(tree, { set: [{ id: 2, parent: 0 }] }, t0 + 7).steps[1].parent === undefined)
const removedParent = applyUpdate(tree, { remove: [1] }, t0 + 8)
check("quitar un padre suelta a sus hijos", removedParent.steps.find((s: { id: number }) => s.id === 2)?.parent === undefined)
const removedDep = applyUpdate(tree, { remove: [2] }, t0 + 9)
check("quitar un paso borra las dependencias que lo nombraban", removedDep.steps.find((s: { id: number }) => s.id === 4)?.dependsOn === undefined && checkTree(removedDep.steps) === null)

// Freno de dependencias (función pura; el gancho execute.before la usa)
check("freno off: deja pasar aunque espere", delegationVerdict("off", 4, [3, 5]).action === "pass")
check("freno sin esperas: deja pasar", delegationVerdict("block", 4, []).action === "pass")
const block = delegationVerdict("block", 4, [3, 5])
check("freno block: texto del bloqueo", block.action === "block" && block.text === "[apex · plan] step 4 waits on: 3, 5 (unfinished)", block)
const warn = delegationVerdict("warn", 4, [3])
check("freno warn: avisa y no bloquea", warn.action === "warn" && warn.text.startsWith("[apex · plan] step 4 waits on: 3 (unfinished)"), warn)

// Config: por defecto avisa
const defaults = apexConfigSchema.parse({})
check("config plan.dependencies por defecto: warn", defaults.plan.dependencies === "warn", defaults.plan)

// -----------------------------------------------------------------------------

{
  const { planSetBlocked, createPlan: mk, patchStep: ps } = await import(`${APEX}/plan.ts`)
  const open = mk({ goal: "g", steps: [{ title: "a" }, { title: "b" }] })
  check("plan_set: activo con pasos abiertos se rechaza", planSetBlocked(open) === true)
  const done = ps(ps(open, 1, { status: "delivered" }), 2, { status: "skipped" })
  check("plan_set: activo pero terminado se reemplaza", planSetBlocked({ ...done, active: true }) === false)
  check("plan_set: sin plan, se registra", planSetBlocked(undefined) === false)
}

// -----------------------------------------------------------------------------
// Tiempos por paso (startedAt / finishedAt) y sellado de transiciones

{
  const tm = await import(`${APEX}/plan.ts`)
  const T = 1_000_000
  const base = tm.createPlan({ goal: "tiempos", steps: [{ title: "a" }, { title: "b" }, { title: "c" }] }, T)
  const started = tm.patchStep(base, 1, { status: "in-progress" }, T + 10)
  check("tiempos: en curso fija startedAt", started.steps[0].startedAt === T + 10 && started.steps[0].finishedAt === undefined, started.steps[0])
  const delivered = tm.patchStep(started, 1, { status: "delivered" }, T + 30)
  check("tiempos: entregado fija finishedAt y conserva startedAt", delivered.steps[0].startedAt === T + 10 && delivered.steps[0].finishedAt === T + 30, delivered.steps[0])
  const reopened = tm.patchStep(delivered, 1, { status: "pending" }, T + 40)
  check("tiempos: reabrir borra finishedAt y conserva startedAt", reopened.steps[0].finishedAt === undefined && reopened.steps[0].startedAt === T + 10, reopened.steps[0])
  const again = tm.patchStep(reopened, 1, { status: "in-progress" }, T + 50)
  check("tiempos: volver a en curso no pisa startedAt", again.steps[0].startedAt === T + 10, again.steps[0])
  const direct = tm.patchStep(base, 2, { status: "delivered" }, T + 60)
  check("tiempos: entregado directo: sin startedAt y con finishedAt", direct.steps[1].startedAt === undefined && direct.steps[1].finishedAt === T + 60, direct.steps[1])
  const failed = tm.patchStep(started, 1, { status: "failed", note: "boom" }, T + 70)
  check("tiempos: fallido cierra el paso", failed.steps[0].finishedAt === T + 70, failed.steps[0])
  const blocked = tm.patchStep(started, 1, { status: "blocked", note: "user" }, T + 75)
  check("tiempos: bloqueado no cierra el paso", blocked.steps[0].finishedAt === undefined && blocked.steps[0].startedAt === T + 10, blocked.steps[0])
  const skipped = tm.applyUpdate(started, { set: [{ id: 1, status: "skipped" }] }, T + 80)
  check("tiempos: applyUpdate sella el cierre", skipped.steps[0].finishedAt === T + 80 && skipped.steps[0].startedAt === T + 10, skipped.steps[0])
  const titled = tm.patchStep(started, 1, { title: "a2" }, T + 90)
  check("tiempos: cambiar solo el título no toca los tiempos", titled.steps[0].startedAt === T + 10 && titled.steps[0].finishedAt === undefined, titled.steps[0])

  // Padre con hijos: sella al cerrar el último hijo y borra al reabrir uno.
  const tree = tm.createPlan({ goal: "árbol", steps: [{ title: "p" }, { title: "h1", parent: 1 }, { title: "h2", parent: 1 }] }, T)
  const kids = tm.patchStep(tm.patchStep(tree, 2, { status: "delivered" }, T + 100), 3, { status: "delivered" }, T + 110)
  check("tiempos: el padre sella finishedAt al cerrar los hijos", kids.steps[0].status === "delivered" && kids.steps[0].finishedAt === T + 110 && kids.steps[0].startedAt === undefined, kids.steps[0])
  const kidBack = tm.patchStep(kids, 2, { status: "pending" }, T + 120)
  check("tiempos: el padre vuelve a pendiente y borra finishedAt", kidBack.steps[0].status === "pending" && kidBack.steps[0].finishedAt === undefined, kidBack.steps[0])

  // Cambio que no pasa por patchStep (como applyApproval, que marca skipped directamente): commitPlan lo sella.
  const direct2 = { ...base, steps: base.steps.map((s: { id: number }) => (s.id === 3 ? { ...s, status: "skipped" } : s)) }
  const sealed = tm.stampTransitions(base, direct2, T + 200)
  check("tiempos: stampTransitions sella un skipped directo", sealed.steps[2].finishedAt === T + 200 && sealed.steps[2].startedAt === undefined, sealed.steps[2])
  const kept = tm.stampTransitions(base, tm.patchStep(base, 1, { status: "delivered" }, T + 210), T + 220)
  check("tiempos: stampTransitions respeta lo que selló patchStep", kept.steps[0].finishedAt === T + 210, kept.steps[0])
  check("tiempos: sin cambios de estado, el mismo plan", tm.stampTransitions(base, base, T + 230) === base)

  // Plan viejo (sin tiempos): sigue funcionando y sella al cerrar.
  const legacy = { goal: "viejo", steps: [{ id: 1, title: "a", status: "pending", updatedAt: T }], version: 1, active: true, createdAt: T, updatedAt: T }
  const legacyDone = tm.patchStep(legacy, 1, { status: "delivered" }, T + 5)
  check("planes viejos: se cierran y sellan sin fallar", legacyDone.steps[0].finishedAt === T + 5 && legacyDone.steps[0].startedAt === undefined, legacyDone.steps[0])
}

// -----------------------------------------------------------------------------
// Detalle del plan: escritura atómica, lectura, tope y errores claros

{
  const tm = await import(`${APEX}/plan.ts`)
  const dir = mkdtempSync(join(tmpdir(), "apex-detail-"))
  const rootID = "ses_abcdefgh12345678"
  const base = tm.createPlan({ goal: "detalle", steps: [{ title: "a" }] }, 1)
  const md = "# Diseño\n\nPorqué: ñandú ✓\n\n- paso 1: nota"

  const path = tm.writePlanDetail(dir, rootID, md)
  check("detalle: ruta en .opencode/apex/plans con la raíz corta", path === join(dir, ".opencode", "apex", "plans", "plan-12345678-detail.md"), path)
  check("detalle: no quedan temporales tras escribir", readdirSync(join(dir, ".opencode", "apex", "plans")).every((f: string) => !f.endsWith(".tmp")))
  const withDetail = { ...base, detailPath: path }
  const read = tm.readPlanDetail(withDetail)
  check("detalle: se lee lo escrito", read.markdown === md && read.path === path && typeof read.updatedAt === "number", read)
  check("detalle: la hora viene de planDetailInfo", tm.planDetailInfo(withDetail)?.path === path && typeof tm.planDetailInfo(withDetail)?.updatedAt === "number")

  tm.writePlanDetail(dir, rootID, "# Segunda versión")
  check("detalle: reescribir sustituye el contenido", tm.readPlanDetail(withDetail).markdown === "# Segunda versión")

  let tooBig = false
  try {
    tm.writePlanDetail(dir, rootID, "x".repeat(tm.DETAIL_MAX_BYTES + 1))
  } catch {
    tooBig = true
  }
  check("detalle: más de 200 KB se rechaza al escribir", tooBig)

  const noPlan = tm.readPlanDetail(undefined)
  check("plan.detail sin plan: error claro", typeof noPlan.error === "string" && noPlan.error.includes("no plan in this task"), noPlan)
  const noDetail = tm.readPlanDetail(base)
  check("plan.detail sin detalle: error claro", typeof noDetail.error === "string" && noDetail.error.includes("has no detail"), noDetail)
  const missing = tm.readPlanDetail({ ...base, detailPath: join(dir, "nope.md") })
  check("plan.detail con fichero que falta: error", typeof missing.error === "string", missing)
  const bigPath = join(dir, "big.md")
  writeFileSync(bigPath, "x".repeat(tm.DETAIL_MAX_BYTES + 1))
  const bigRead = tm.readPlanDetail({ ...base, detailPath: bigPath })
  check("plan.detail con más de 200 KB en disco: error", typeof bigRead.error === "string" && bigRead.error.includes("limit"), bigRead)
  check("planDetailInfo sin fichero: undefined", tm.planDetailInfo(base) === undefined && tm.planDetailInfo({ ...base, detailPath: join(dir, "nope.md") }) === undefined)

  // `source` legible: sirve de detalle sin copiarlo; uno que no es fichero no cuenta.
  const srcPath = join(dir, "plan.md")
  writeFileSync(srcPath, "# plan fuente")
  check("source: fichero legible relativo al proyecto", tm.readableSource(dir, "plan.md") === srcPath)
  check("source: referencia que no es fichero → undefined", tm.readableSource(dir, "msg_123") === undefined && tm.readableSource(dir, undefined) === undefined)
  check("source legible: el detalle es el propio fichero", tm.readPlanDetail({ ...base, detailPath: srcPath }).markdown === "# plan fuente")
}

// --- Cambio 5 de 2.1: añadir en orden, dueño de cada paso, deriva, no verificado ---

console.log("cambio 5 (plan vivo)")
{
  const L = await import(`${APEX}/plan.ts`)
  const { mapUnmarked, countDelegation, countTurn, planUpdatedDrift, freshDrift, stepOwner, waitingHeader, staleSteps, stepsNamedIn, questionSummary, RECITE_DEFAULT, liveView } = L

  // add: varios con el mismo `after` conservan su orden
  const base = createPlan({ goal: "Orden", steps: [{ title: "Uno" }, { title: "Dos" }, { title: "Tres" }] }, 1000)
  const ordered = applyUpdate(base, { add: [{ title: "X", after: 1 }, { title: "Y", after: 1 }, { title: "Z", after: 1 }] }, 1100)
  check("add: mismo after conserva el orden (X, Y, Z tras el paso 1)", ordered.steps.map((s: { title: string }) => s.title).join(",") === "Uno,X,Y,Z,Dos,Tres", ordered.steps.map((s: { title: string }) => s.title))
  const mixed = applyUpdate(base, { add: [{ title: "A", after: 2 }, { title: "B" }, { title: "C", after: 2 }] }, 1100)
  check("add: after distinto y sin after (al final) siguen su sitio", mixed.steps.map((s: { title: string }) => s.title).join(",") === "Uno,Dos,A,C,Tres,B", mixed.steps.map((s: { title: string }) => s.title))

  // Build cierra sin prueba: no verificado; con verifiedNote, verificado
  const built = patchStep(createPlan({ goal: "Build", steps: [{ title: "Hecho a mano", specialist: "build" }] }, 1000), 1, { status: "delivered" }, 1100)
  check("build sin verifiedNote: se ve como no verificado", L.planView(built, 1200).steps[0].unverified === true)
  const verified = applyUpdate(createPlan({ goal: "Build", steps: [{ title: "Hecho a mano" }] }, 1000), { set: [{ id: 1, status: "delivered", verifiedNote: "npm test → 0" }] }, 1100)
  check("build con verifiedNote: verificado", L.planView(verified, 1200).steps[0].unverified === undefined && verified.steps[0].verifiedNote === "npm test → 0")

  // Dueño de cada paso y cabecera
  const owners = createPlan({ goal: "Dueños", steps: [{ title: "Leer config", specialist: "explore" }, { title: "Migrar esquema", specialist: "fixer" }, { title: "Propio" }] }, 1000)
  const sub = patchStep(owners, 1, { status: "in-progress", childSessionID: "ses_c1" }, 1100)
  check("dueño: sin hija → build", stepOwner(owners.steps[2]).owner === "build")
  check("dueño: hija generando (estado real del mapa)", JSON.stringify(stepOwner(sub.steps[0], new Map([["ses_c1", "generating"]]))) === JSON.stringify({ owner: "subagent", ownerState: "generating" }))
  check("dueño: hija ociosa (estado real del mapa)", stepOwner(sub.steps[0], new Map([["ses_c1", "idle"]])).ownerState === "idle")
  const needs = patchStep(sub, 1, { status: "blocked", note: "user" }, 1200)
  check("dueño: hija con NEEDS", stepOwner(needs.steps[0]).ownerState === "needs")
  const asked = patchStep(sub, 3, { status: "blocked", question: "¿desplegar?" }, 1200)
  check("dueño: pregunta a la persona → person", stepOwner(asked.steps[2]).owner === "person")
  const view = L.planView(asked, 1300)
  check("cabecera: lo que espera (persona, subagente, build)", view.header === "waiting: you (1) · explore (step 1)" || view.header === "waiting: you (1)", view.header)
  check("cabecera vacía sin nadie esperando", L.planView(owners, 1300).header === "")
  const withBuild = patchStep(owners, 3, { status: "in-progress" }, 1100)
  check("cabecera: build en curso", L.planView(withBuild, 1300).header === "waiting: build (step 3)", L.planView(withBuild, 1300).header)
  const live = liveView(sub, "ses_none_root")
  check("liveView: plan sin procesos → lista vacía", Array.isArray(live.processes) && live.processes.length === 0)
  check("waitingHeader: pura, sin pasos", waitingHeader([]) === "")

  // Deriva: mapeo sin marca, backoff B, recordatorio C (funciones puras)
  const drifted = createPlan({ goal: "Deriva", steps: [{ title: "Migrar el esquema de usuarios", specialist: "fixer" }, { title: "Revisar la API", specialist: "oracle" }] }, 1000)
  check("drift A mapeo: uno pendiente, mismo especialista y palabra del título", mapUnmarked(drifted, "fixer", "Migrar el esquema de usuarios en la base") === 1)
  check("drift A sin mapeo: especialista distinto", mapUnmarked(drifted, "explore", "Migrar el esquema de usuarios") === undefined)
  check("drift A sin mapeo: ninguna palabra del título", mapUnmarked(drifted, "fixer", "haz otra cosa") === undefined)
  const shared = createPlan({ goal: "Dos iguales", steps: [{ title: "Revisar seguridad", specialist: "oracle" }, { title: "Revisar tests", specialist: "oracle" }] }, 1000)
  check("drift A ambiguo: dos candidatos → no se mapea", mapUnmarked(shared, "oracle", "Revisar algo") === undefined)
  const drift = freshDrift()
  const fired = [1, 2, 3, 4, 5, 6, 7, 8].map(() => countDelegation(drift))
  check("drift B con backoff: avisa en 2, 4, 8", fired.map((on, i) => (on ? i + 1 : 0)).filter(Boolean).join(",") === "2,4,8", fired)
  planUpdatedDrift(drift)
  check("drift B: el plan actualizado reinicia la cuenta", countDelegation(drift) === false && drift.delegations === 1)
  const quiet = freshDrift()
  const reminders = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(() => countTurn(quiet, 6))
  check("drift C: cada 6 turnos sin delegar", reminders.map((on, i) => (on ? i + 1 : 0)).filter(Boolean).join(",") === "6,12", reminders)
  const delegatedOnce = freshDrift()
  countDelegation(delegatedOnce)
  check("drift C: si ya delegó, no recuerda", [1, 2, 3, 4, 5, 6].some(() => countTurn(delegatedOnce, 6)) === false)
  check("drift C: every 0 = nunca", [1, 2, 3, 4, 5, 6, 7].every(() => countTurn(freshDrift(), 0) === false))

  // Mensaje de la persona: pasos en curso viejos
  const old = patchStep(createPlan({ goal: "Viejo", steps: [{ title: "Uno" }, { title: "Dos" }] }, 1000), 1, { status: "in-progress" }, 1000)
  check("stale: en curso desde hace más de 30 min", staleSteps(old, 1000 + 31 * 60_000).join(",") === "1")
  check("stale: reciente no cuenta", staleSteps(old, 1000 + 60_000).length === 0)

  // Pregunta: pasos nombrados y resumen
  check("pregunta: nombra el paso (step/paso)", stepsNamedIn("¿Ejecutar el paso 2 y el step 9?", old).join(",") === "2", stepsNamedIn("¿Ejecutar el paso 2 y el step 9?", old))
  check("pregunta: resumen de la tool (question o questions[0])", questionSummary({ questions: [{ question: "¿Sí?" }] }) === "¿Sí?" && questionSummary({ question: "Hola" }) === "Hola")

  // Recitado por defecto
  check("recitado por defecto: after-compaction", RECITE_DEFAULT === "after-compaction")
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
