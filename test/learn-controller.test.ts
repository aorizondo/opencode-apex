/**
 * Aprendizaje: controlador (learn.ts) con dependencias falsas y un almacén temporal.
 * Cubre el disparador, la petición al advisor, la cola, el bibliotecario, el formulario de
 * aprobación, la entrega, la vuelta atrás y la conciliación al arrancar.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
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
      text: "[usuario] siempre usa dry-run\n[herramienta] read · completed",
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
  check("la petición lleva requestID, la regla de «no proponer nada» y la actividad como datos", requestID.startsWith("learn_") && prompt.includes("NO proponer nada") && prompt.includes("DATOS"))
  check("el cursor de aprendizaje se guarda al pedir", log.saved.some(([r, cur]) => r === "root_a" && cur === "m9"))

  check("propuestas solo desde el advisor", /solo la sesión advisor/.test(await c.propose("otra", requestID, [])))
  check("requestID desconocido: error", /requestID de aprendizaje/.test(await c.propose("adv_1", "learn_nope", [{}])))
  check("lista vacía: sin propuestas", (await c.propose("adv_1", requestID, [])) === "sin propuestas")

  const result = await c.propose("adv_1", requestID, [
    { type: "lesson", title: "Usa el puerto 8081", body: "El 8080 está ocupado.", evidence: "lsof mostró 8080 ocupado" },
    { type: "preference", title: "Dry-run primero", body: "Siempre dry-run.", evidence: "dijo que siempre" },
    { type: "lesson", title: "Clave [SECRET:db]", body: "no", evidence: "x" },
  ])
  check("una aceptada, dos rechazadas (cita y escáner)", /propuestas en cola: 1/.test(result) && /cita literal/.test(result) && /escáner/.test(result), result)
  check("el bibliotecario recibe las propuestas", log.libPrompts.length === 1 && log.libPrompts[0]!.includes("Usa el puerto 8081"))
  const stored = S.readProposals(dir).filter((p: { rootID: string }) => p.rootID === "root_a")
  check("cola: una propuesta en estado queued", stored.length === 1 && stored[0].status === "queued")
  check("la misma petición no se usa dos veces", /no válido o caducado/.test(await c.propose("adv_1", requestID, [{}])))

  // =========================================================================
  console.log("\n## Bibliotecario")

  const lessonId = stored[0].id
  check("solo el bibliotecario decide", /solo el bibliotecario/.test(c.stage("adv_1", { proposalID: lessonId, action: "create" })))
  check("create: en cola para aprobar", /en cola para aprobar/.test(c.stage("lib_1", { proposalID: lessonId, action: "create", note: "nueva" })))
  check("ya decidida: no se vuelve a decidir", /ya está staged/.test(c.stage("lib_1", { proposalID: lessonId, action: "discard" })))

  // =========================================================================
  console.log("\n## Formulario de aprobación")

  const text = await c.pendingText("root_a")
  check("/learn-pending abre un formulario con lo que está en cola", text.includes("Te pedí aprobar 1") && log.drafts.length === 1)
  check("el formulario queda pendiente en la ficha", deps.parcel.read("root_a").forms!.some((f: { kind: string; state: string }) => f.kind === "learn-approval" && f.state === "pending"))

  const applied = await c.formAnswered("root_a", "frm_1", { kind: "answered", answer: { approve: [lessonId] } })
  check("aprobada: se entrega a la sesión de origen", /entregada/.test(applied ?? "") && log.notes.some(([sid, t]) => sid === "root_a" && t.includes("Usa el puerto 8081")))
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
  check("skill aprobada: escrita en el almacén de apex", existsSync(skillPath) && readFileSync(skillPath, "utf8").includes("Paso 2: aplicar."), skillText ?? "")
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
  check("no marcar = rechazar", /rechazada/.test(rejectText ?? "") && S.readProposals(dir).find((p: { id: string }) => p.id === other.id)?.status === "rejected")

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
  check("cancelado: nada cambia", /No contestaste/.test((await c.formAnswered("root_a", openID, { kind: "cancelled" })) ?? ""))
  check("la propuesta sigue en cola tras cancelar", S.readProposals(dir).find((p: { id: string }) => p.id === fourth.id)?.status === "staged")
  // Tras cancelar, se abre otro formulario; su respuesta con forma inválida no aplica nada.
  await c.pendingText("root_a")
  const invalidID = `frm_${log.drafts.length}`
  check("respuesta de forma inválida: no aplica", /no es válida/.test((await c.formAnswered("root_a", invalidID, { kind: "answered", answer: { approve: 5 } })) ?? ""))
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
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
