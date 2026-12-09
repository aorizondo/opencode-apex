/**
 * Aprendizaje: controlador (learn.ts) con dependencias falsas y un almacén temporal.
 * Cubre el disparador, la petición al advisor, la cola, el bibliotecario, el formulario de
 * aprobación, la entrega, la vuelta atrás y la conciliación al arrancar.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const L = await import(`${APEX}/learn.ts`)
const S = await import(`${APEX}/core/learn-store.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), "apex-learn-ctl-"))
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0)

function fake(overrides: Record<string, unknown> = {}) {
  const log = {
    scheduled: [] as { fn: () => void; ms: number }[],
    advisorPrompts: [] as [string, string][],
    libPrompts: [] as string[],
    notes: [] as [string, string][],
    drafts: [] as unknown[],
    reloads: 0,
    saved: [] as [string, string][],
  }
  const forms: Record<string, { formID: string; kind: string; state: string; offered: string[]; directory: string; server?: string }[]> = {}
  const counts = { userTurns: 6, toolCalls: 0 }
  const state = { busy: false, remote: null as unknown, openForms: [] as { rootID: string; form: unknown }[] }
  const deps = {
    settings: { enabled: true, afterIdleMinutes: 10, minUserTurns: 6, minToolCalls: 12 },
    dir,
    now: () => NOW,
    schedule: (fn: () => void, ms: number) => {
      log.scheduled.push({ fn, ms })
      return log.scheduled.length
    },
    unschedule: () => {},
    timers: new Map<string, unknown>(),
    requests: new Map<string, { rootID: string; at: number }>(),
    watched: async () => true,
    resolveRoot: async (sid: string) => sid.replace("sess_", "root_"),
    activity: async () => ({
      text: "[user] siempre usa dry-run\n[tool] read · completed",
      fresh: true,
      signalText: "",
      counts: { ...counts },
      cursor: "m9",
      pending: 0,
    }),
    saveCursor: (rootID: string, cursor: string) => log.saved.push([rootID, cursor]),
    busy: () => state.busy,
    advisorFor: async () => "adv_1",
    promptAdvisor: async (advisor: string, text: string) => {
      log.advisorPrompts.push([advisor, text])
      return true
    },
    noteBackground: () => {},
    takeBackground: () => true,
    promptLibrarian: async (text: string) => {
      log.libPrompts.push(text)
      return true
    },
    isAdvisor: (sid: string) => sid === "adv_1",
    isLibrarian: (sid: string) => sid === "lib_1",
    notify: async (sid: string, text: string) => {
      log.notes.push([sid, text])
    },
    reloadSkills: async () => {
      log.reloads++
    },
    redact: (text: string) => text,
    parcel: {
      read: (rootID: string) => ({ forms: forms[rootID] ?? [] }),
      add: (rootID: string, form: { formID: string; kind: string; state: string; offered: string[]; directory: string; server?: string }) => {
        forms[rootID] = [...(forms[rootID] ?? []), form]
      },
      settleLearn: (rootID: string, formID: string, formState: string) => {
        const list = forms[rootID] ?? []
        const form = list.find((f) => f.formID === formID && f.kind === "learn-approval" && f.state === "pending")
        if (!form) return undefined
        form.state = formState
        return { ...form }
      },
      openLearnForms: () => state.openForms,
    },
    form: {
      create: async (_rootID: string, draft: unknown) => {
        log.drafts.push(draft)
        return `frm_${log.drafts.length}`
      },
      remote: async () => state.remote,
    },
    directory: "/proj",
    server: () => "http://s:4096",
    // Por defecto la wiki no se escribe (comportamiento anterior: se entrega a la sesión de origen).
    wiki: { dir: join(dir, "wiki"), apply: false },
    ...overrides,
  }
  return { deps, log, counts, state, forms }
}

const requestIDOf = (text: string) => /requestID=(learn_[0-9a-f-]+)/.exec(text)?.[1] ?? ""

try {
  // =========================================================================
  console.log("\n## Disparador por inactividad")

  {
    const { deps, log } = fake()
    const c = L.createLearnController(deps)
    await c.onWorkTurn("sess_a")
    check("un turno programa una revisión a los 10 min", log.scheduled.length === 1 && log.scheduled[0]!.ms === 600_000)
    await c.onWorkTurn("sess_a")
    check("otro turno reprograma (no acumula)", log.scheduled.length === 2 && deps.timers.has("root_a"))
    check("el advisor y el bibliotecario no se vigilan", (await c.onWorkTurn("adv_1"), log.scheduled.length === 2))
  }
  {
    const { deps, log, counts } = fake()
    const c = L.createLearnController(deps)
    counts.userTurns = 2
    counts.toolCalls = 3
    await c.fire("root_a")
    check("poca actividad: no se pide revisión", log.advisorPrompts.length === 0)
  }
  {
    const { deps, log } = fake({ settings: { enabled: false, afterIdleMinutes: 10, minUserTurns: 6, minToolCalls: 12 } })
    await L.createLearnController(deps).onWorkTurn("sess_a")
    check("aprendizaje apagado: no programa nada", log.scheduled.length === 0)
  }
  {
    const { deps, log, state } = fake()
    state.busy = true
    await L.createLearnController(deps).fire("root_a")
    check("con permiso pendiente o cortacircuitos: no arranca", log.advisorPrompts.length === 0)
  }

  // =========================================================================
  console.log("\n## Petición y propuestas")

  const { deps, log } = fake()
  const c = L.createLearnController(deps)
  await c.fire("root_a")
  const prompt = log.advisorPrompts[0]?.[1] ?? ""
  const requestID = requestIDOf(prompt)
  check("se pide revisión al advisor del árbol", log.advisorPrompts.length === 1 && log.advisorPrompts[0]![0] === "adv_1")
  check("la petición lleva requestID, la regla de «no proponer nada» y la actividad como datos", requestID.startsWith("learn_") && prompt.includes("propose NOTHING") && prompt.includes("DATA"))
  check("el cursor de aprendizaje se guarda al pedir", log.saved.some(([r, cur]) => r === "root_a" && cur === "m9"))

  check("propuestas solo desde el advisor", /only the advisor session/.test(await c.propose("otra", requestID, [])))
  check("requestID desconocido: error", /learning requestID/.test(await c.propose("adv_1", "learn_nope", [{}])))
  check("lista vacía: sin propuestas", (await c.propose("adv_1", requestID, [])).startsWith("no proposals"))

  const result = await c.propose("adv_1", requestID, [
    { type: "lesson", title: "Usa el puerto 8081", body: "El 8080 está ocupado.", evidence: "lsof mostró 8080 ocupado" },
    { type: "preference", title: "Dry-run primero", body: "Siempre dry-run.", evidence: "dijo que siempre" },
    { type: "lesson", title: "Clave [SECRET:db]", body: "no", evidence: "x" },
  ])
  check("una aceptada, dos rechazadas (cita y escáner)", /proposals queued: 1/.test(result) && /literal quote/.test(result) && /scanner/.test(result), result)
  check("el bibliotecario recibe las propuestas", log.libPrompts.length === 1 && log.libPrompts[0]!.includes("Usa el puerto 8081"))
  const stored = S.readProposals(dir).filter((p: { rootID: string }) => p.rootID === "root_a")
  check("cola: una propuesta en estado queued", stored.length === 1 && stored[0].status === "queued")
  check("la misma petición no se usa dos veces", /invalid or expired/.test(await c.propose("adv_1", requestID, [{}])))

  // =========================================================================
  console.log("\n## Bibliotecario")

  const lessonId = stored[0].id
  check("solo el bibliotecario decide", /only the librarian/.test(c.stage("adv_1", { proposalID: lessonId, action: "create" })))
  check("create: en cola para aprobar", /queued for approval/.test(c.stage("lib_1", { proposalID: lessonId, action: "create", note: "nueva" })))
  check("ya decidida: no se vuelve a decidir", /already staged/.test(c.stage("lib_1", { proposalID: lessonId, action: "discard" })))

  // =========================================================================
  console.log("\n## Formulario de aprobación")

  const text = await c.pendingText("root_a")
  check("/learn-pending abre un formulario con lo que está en cola", text.includes("Te pedí aprobar 1") && log.drafts.length === 1)
  check("el formulario queda pendiente en la ficha", deps.parcel.read("root_a").forms!.some((f: { kind: string; state: string }) => f.kind === "learn-approval" && f.state === "pending"))

  const applied = await c.formAnswered("root_a", "frm_1", { kind: "answered", answer: { approve: [lessonId] } })
  check("aprobada: se entrega a la sesión de origen", /entregada/.test(applied?.person ?? "") && /delivered to origin/.test(applied?.model ?? "") && log.notes.some(([sid, t]) => sid === "root_a" && t.includes("Usa el puerto 8081")))
  check("la propuesta queda delegada", S.readProposals(dir).find((p: { id: string }) => p.id === lessonId)?.status === "delegated")
  check("contestar dos veces no aplica dos veces", (await c.formAnswered("root_a", "frm_1", { kind: "answered", answer: { approve: [lessonId] } })) === null)

  // Skill: se escribe en el almacén de apex y se recarga
  await c.fire("root_a")
  await c.propose("adv_1", requestIDOf(log.advisorPrompts.at(-1)![1]), [
    { type: "skill", title: "Revisar migraciones", body: "Paso 1: dry-run.\nPaso 2: aplicar.", evidence: "«siempre dry-run» y luego aplicar" },
  ])
  const skill = S.readProposals(dir).find((p: { type: string; status: string }) => p.type === "skill" && p.status === "queued")
  c.stage("lib_1", { proposalID: skill.id, action: "create" })
  await c.pendingText("root_a")
  const skillText = await c.formAnswered("root_a", `frm_${log.drafts.length}`, { kind: "answered", answer: { approve: [skill.id] } })
  const skillPath = join(dir, "skills", "learned-revisar-migraciones", "SKILL.md")
  check("skill aprobada: escrita en el almacén de apex", existsSync(skillPath) && readFileSync(skillPath, "utf8").includes("Paso 2: aplicar."), skillText?.person ?? "")
  check("skill aprobada: persona en español, modelo en inglés", /creada/.test(skillText?.person ?? "") && /created/.test(skillText?.model ?? ""))
  check("skill aprobada: se recargan las skills", log.reloads >= 1)

  // Rechazo explícito (no marcar) y cancelación
  const other = await (async () => {
    await c.fire("root_a")
    await c.propose("adv_1", requestIDOf(log.advisorPrompts.at(-1)![1]), [
      { type: "correction", title: "Puerto distinto", body: "Ya no es el 8080.", evidence: "«ahora es el 9090»" },
    ])
    const found = S.readProposals(dir).find((p: { title: string }) => p.title === "Puerto distinto")
    c.stage("lib_1", { proposalID: found.id, action: "create" })
    await c.pendingText("root_a")
    return found
  })()
  const rejectText = await c.formAnswered("root_a", `frm_${log.drafts.length}`, { kind: "answered", answer: {} })
  check("no marcar = rechazar", /rechazada/.test(rejectText?.person ?? "") && /rejected:/.test(rejectText?.model ?? "") && S.readProposals(dir).find((p: { id: string }) => p.id === other.id)?.status === "rejected")

  await c.fire("root_a")
  await c.propose("adv_1", requestIDOf(log.advisorPrompts.at(-1)![1]), [{ type: "lesson", title: "Otra regla", body: "Regla.", evidence: "«regla»" }])
  const third = S.readProposals(dir).find((p: { title: string }) => p.title === "Otra regla")
  c.stage("lib_1", { proposalID: third.id, action: "discard" })
  check("descartada por el bibliotecario: no sale en el formulario", /No hay propuestas pendientes/.test(await c.pendingText("root_a")))

  // =========================================================================
  console.log("\n## Respuestas raras")

  await c.fire("root_a")
  await c.propose("adv_1", requestIDOf(log.advisorPrompts.at(-1)![1]), [{ type: "lesson", title: "Cuarta regla", body: "Regla.", evidence: "«regla»" }])
  const fourth = S.readProposals(dir).find((p: { title: string }) => p.title === "Cuarta regla")
  c.stage("lib_1", { proposalID: fourth.id, action: "create" })
  await c.pendingText("root_a")
  const openID = `frm_${log.drafts.length}`
  check("ya hay un formulario abierto: no abre otro", /Ya hay un formulario/.test(await c.pendingText("root_a")))
  const cancelled = await c.formAnswered("root_a", openID, { kind: "cancelled" })
  check("cancelado: nada cambia (persona en español)", /No contestaste/.test(cancelled?.person ?? ""))
  check("cancelado: el modelo lo lee en inglés", /Not answered/.test(cancelled?.model ?? ""))
  check("la propuesta sigue en cola tras cancelar", S.readProposals(dir).find((p: { id: string }) => p.id === fourth.id)?.status === "staged")
  // Tras cancelar, se abre otro formulario; su respuesta con forma inválida no aplica nada.
  await c.pendingText("root_a")
  const invalidID = `frm_${log.drafts.length}`
  const invalid = await c.formAnswered("root_a", invalidID, { kind: "answered", answer: { approve: 5 } })
  check("respuesta de forma inválida: no aplica (persona en español)", /no es válida/.test(invalid?.person ?? ""))
  check("respuesta de forma inválida: el modelo lo lee en inglés", /invalid/.test(invalid?.model ?? ""))
  check("la propuesta sigue en cola tras una respuesta inválida", S.readProposals(dir).find((p: { id: string }) => p.id === fourth.id)?.status === "staged")

  // =========================================================================
  console.log("\n## Vuelta atrás y conciliación")

  const rolled = await c.rollback("last")
  check("vuelta atrás: deshace la última escritura de skill", /borrada|restaurada/.test(rolled) && !existsSync(skillPath))
  check("la vuelta atrás recarga las skills", log.reloads >= 2)

  {
    const { deps: d2, log: l2, state: s2 } = fake()
    const c2 = L.createLearnController(d2)
    await c2.fire("root_a")
    await c2.propose("adv_1", requestIDOf(l2.advisorPrompts.at(-1)![1]), [{ type: "lesson", title: "Reconciliada", body: "Regla.", evidence: "«regla»" }])
    const found = S.readProposals(dir).find((p: { title: string }) => p.title === "Reconciliada")
    c2.stage("lib_1", { proposalID: found.id, action: "create" })
    d2.parcel.add("root_b", { formID: "frm_rec", kind: "learn-approval", directory: "/proj", state: "pending", offered: [found.id] })
    s2.openForms = [{ rootID: "root_b", form: { formID: "frm_rec", kind: "learn-approval", state: "pending", offered: [found.id], directory: "/proj" } }]
    s2.remote = { status: "answered", answer: { approve: [found.id] } }
    await c2.reconcile()
    check("al arrancar: una respuesta dada sin escucharla se aplica", S.readProposals(dir).find((p: { id: string }) => p.id === found.id)?.status === "delegated")
  }
  // =========================================================================
  console.log("\n## Regresiones (oracle, 3, 5)")

  {
    const { deps: d3, log: l3, state: s3, forms: f3 } = fake()
    const c3 = L.createLearnController(d3)
    await c3.fire("root_a")
    await c3.propose("adv_1", requestIDOf(l3.advisorPrompts.at(-1)![1]), [
      { type: "lesson", title: "Regla de servidor", body: "Cuerpo visible en el formulario.", evidence: "«regla»" },
    ])
    const item = S.readProposals(dir).find((p: { title: string }) => p.title === "Regla de servidor")
    c3.stage("lib_1", { proposalID: item.id, action: "create" })
    const shown = c3.show(item.id)
    check("/learn-show: cuerpo y evidencia completos", shown.includes("Cuerpo visible en el formulario.") && shown.includes("evidencia: «regla»"))
    check("/learn-show: id desconocido", /No hay ninguna propuesta/.test(c3.show("prop_nope")))

    await c3.pendingText("root_a")
    const stamped = (f3["root_a"] ?? []).find((f: { kind: string }) => f.kind === "learn-approval")
    check("el formulario se anota con el servidor que lo creó", stamped?.server === "http://s:4096")

    // Un formulario de OTRO servidor: esta instancia no lo concilia ni consulta.
    const calls = { remote: 0 }
    d3.form.remote = async () => {
      calls.remote++
      return { status: "answered", answer: { approve: [item.id] } }
    }
    s3.openForms = [{ rootID: "root_z", form: { formID: "frm_otro", kind: "learn-approval", state: "pending", offered: [item.id], directory: "/proj", server: "http://otro:4096" } }]
    await c3.reconcile()
    check("reconciliar: no toca formularios de otro servidor", calls.remote === 0 && S.readProposals(dir).find((p: { id: string }) => p.id === item.id)?.status === "staged")

    // Un formulario de este servidor sí se concilia.
    s3.openForms = [{ rootID: "root_a", form: { formID: "frm_mio", kind: "learn-approval", state: "pending", offered: [item.id], directory: "/proj", server: "http://s:4096" } }]
    d3.parcel.add("root_a", { formID: "frm_mio", kind: "learn-approval", directory: "/proj", state: "pending", offered: [item.id], server: "http://s:4096" })
    await c3.reconcile()
    check("reconciliar: sí concilia los de este servidor", calls.remote === 1 && S.readProposals(dir).find((p: { id: string }) => p.id === item.id)?.status === "delegated")
  }
  // =========================================================================
  console.log("\n## Wiki: lo aprobado se escribe, con copia y vuelta atrás")

  const wikiApply = join(dir, "wiki-apply")
  const cfgOn = { enabled: true, everyHours: 24, maxLinesPerPage: 25 }
  const settingsOn = { enabled: true, afterIdleMinutes: 10, minUserTurns: 6, minToolCalls: 12, consolidate: cfgOn }
  const wa = fake({ wiki: { dir: wikiApply, apply: true }, consolidation: {}, settings: settingsOn })
  const ca = L.createLearnController(wa.deps)
  const mine = () => S.readProposals(dir).filter((p: { rootID: string }) => p.rootID === "root_w")
  const proposeWiki = async (items: unknown[]) => {
    await ca.fire("root_w")
    await ca.propose("adv_1", requestIDOf(wa.log.advisorPrompts.at(-1)![1]), items)
  }
  const user = join(wikiApply, "entities", "User.md")

  await proposeWiki([
    { type: "preference", title: "Dry-run primero", body: "Siempre dry-run.", evidence: "dijo «siempre dry-run»" },
    { type: "lesson", title: "Puerto 8081", body: "El 8080 está ocupado.", evidence: "lsof mostró 8080" },
  ])
  for (const p of mine()) ca.stage("lib_1", { proposalID: p.id, action: "create" })
  const out1 = await ca.approve("root_w", mine().map((p: { id: string }) => p.id))
  check("preferencia: va a User, sección prefers", existsSync(user) && readFileSync(user, "utf8").includes("## prefers\n- Dry-run primero: Siempre dry-run."), out1)
  const logDir = join(wikiApply, "log")
  const logText = readdirSync(logDir).map((f) => readFileSync(join(logDir, f), "utf8")).join("\n")
  check("lección: al registro cronológico con su evidencia", logText.includes("Puerto 8081") && logText.includes("Evidence: lsof mostró 8080"))
  check("aplicadas en la wiki: estado applied y nada entregado a la sesión", mine().every((p: { status: string }) => p.status === "applied") && !wa.log.notes.some(([, t]) => t.includes("Puerto 8081")))
  const wikiWrites = () => S.readLedger(dir).filter((e: { op: string }) => e.op === "wiki")
  check("registro: escritura de wiki con su ruta, página nueva (sin copia)", wikiWrites().length === 1 && wikiWrites()[0].created === true && !wikiWrites()[0].backup && wikiWrites()[0].path === user)

  await proposeWiki([{ type: "preference", title: "Dry-run primero", body: "Siempre dry-run.", evidence: "dijo «siempre dry-run»" }])
  const dupID = mine().at(-1).id
  ca.stage("lib_1", { proposalID: dupID, action: "create" })
  const dupOut = await ca.approve("root_w", [dupID])
  check("duplicado: no reescribe la página y lo dice", /ya estaba/.test(dupOut) && wikiWrites().length === 1, dupOut)

  await proposeWiki([{ type: "preference", title: "Respuestas cortas", body: "Responde corto.", evidence: "dijo «responde corto»" }])
  const shortID = mine().at(-1).id
  ca.stage("lib_1", { proposalID: shortID, action: "create" })
  await ca.approve("root_w", [shortID])
  const withShort = readFileSync(user, "utf8")
  const lastWrite = wikiWrites().at(-1)
  check("segunda preferencia: se añade y la página anterior queda copiada", withShort.includes("Responde corto") && !!lastWrite?.backup && existsSync(lastWrite.backup))

  const undo1 = await ca.rollback("last")
  check("vuelta atrás (last): restaura User sin la última línea", /restaurada/.test(undo1) && !readFileSync(user, "utf8").includes("Responde corto") && readFileSync(user, "utf8").includes("Dry-run primero"), undo1)
  const undo2 = await ca.rollback("wiki")
  check("vuelta atrás (wiki): la página era nueva, se borra", /borrada/.test(undo2) && !existsSync(user), undo2)
  check("nada más que deshacer en la wiki", /no hay escritura de la wiki/.test(await ca.rollback("wiki")))

  // =========================================================================
  console.log("\n## Consolidación de la wiki")

  const wc = join(dir, "wiki-cons")
  mkdirSync(join(wc, "entities"), { recursive: true })
  const largo = `# Largo\n\n${Array.from({ length: 30 }, (_, i) => `- hecho ${i}`).join("\n")}\n`
  const largoPath = join(wc, "entities", "Largo.md")
  writeFileSync(largoPath, largo)
  const cons = fake({ wiki: { dir: wc, apply: true }, consolidation: {}, settings: settingsOn })
  const cc = L.createLearnController(cons.deps)

  check("reescribir fuera de un pase: rechazado", /no consolidation pass in progress/.test(cc.rewrite("lib_1", { path: "entities/Largo.md", content: "# Largo\n- x\n", reason: "prueba" })))

  const sent = await cc.consolidateDue()
  const sentText = cons.log.libPrompts.at(-1) ?? ""
  check("el pase toca: se pide al bibliotecario con el candidato", sent !== null && /requestID=consolidate_/.test(sentText) && sentText.includes("entities/Largo.md · 32 lines (cap 25)"), String(sent))
  check("dentro del intervalo: el temporizador no vuelve a tocar", (await cc.consolidateDue()) === null)
  check("pase en curso: el forzado no pide otro", /en curso/.test(await cc.consolidateNow()))
  cc.librarianIdle()
  check("bibliotecario ocioso: el pase termina y se puede pedir otro", !/en curso/.test(await cc.consolidateNow()))
  check("otro sid: no reescribe", /only the librarian/.test(cc.rewrite("adv_1", { path: "entities/Largo.md", content: "x", reason: "r" })))
  check("ruta fuera de entities/ o índice: rechazada", /only entities\//.test(cc.rewrite("lib_1", { path: "../x.md", content: "x", reason: "r" })) && /only entities\//.test(cc.rewrite("lib_1", { path: "entities/_index.md", content: "x", reason: "r" })))
  check("página inexistente: no se crea", /does not exist/.test(cc.rewrite("lib_1", { path: "entities/Nueva.md", content: "x", reason: "r" })) && !existsSync(join(wc, "entities", "Nueva.md")))
  const tooLong = Array.from({ length: 26 }, (_, i) => `- l${i}`).join("\n")
  check("más líneas que el tope: rechazada", /at most 25/.test(cc.rewrite("lib_1", { path: "entities/Largo.md", content: tooLong, reason: "r" })))
  check("sin motivo: rechazada", /reason is required/.test(cc.rewrite("lib_1", { path: "entities/Largo.md", content: "# Largo\n- x", reason: "" })))
  check("secreto: rechazada por el escáner", /scanner/.test(cc.rewrite("lib_1", { path: "entities/Largo.md", content: "# Largo\n- [SECRET:db]", reason: "r" })))
  const done = cc.rewrite("lib_1", { path: "entities/Largo.md", content: "# Largo\n- resumido: 30 hechos\n", reason: "condensar" })
  check("con pase vigente: reescribe y guarda copia", /rewritten/.test(done) && readFileSync(largoPath, "utf8") === "# Largo\n- resumido: 30 hechos\n", done)
  const consLedger = S.readLedger(dir).filter((e: { op: string }) => e.op === "consolidate")
  check("registro: op consolidate con la ruta y la copia", consLedger.length === 1 && consLedger[0].path === largoPath && existsSync(consLedger[0].backup))
  const back = await cc.rollback("wiki")
  check("vuelta atrás: la página vuelve a su versión anterior", /restaurada/.test(back) && readFileSync(largoPath, "utf8") === largo, back)

  // Sin nada que tocar, no se gasta modelo; con la consolidación apagada, no hace nada.
  const quiet = fake({ wiki: { dir: join(dir, "wiki-vacia"), apply: true }, consolidation: {}, settings: settingsOn })
  const cq = L.createLearnController(quiet.deps)
  check("wiki limpia: /learn-consolidate lo dice y no pide modelo", /no hay nada que tocar/.test(await cq.consolidateNow()) && quiet.log.libPrompts.length === 0)
  const off = fake({ wiki: { dir: wc, apply: true }, consolidation: {}, settings: { ...settingsOn, consolidate: { ...cfgOn, enabled: false } } })
  const co = L.createLearnController(off.deps)
  check("consolidación desactivada: no hace nada", /desactivada/.test(await co.consolidateNow()) && (await co.consolidateDue()) === null && off.log.libPrompts.length === 0)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
