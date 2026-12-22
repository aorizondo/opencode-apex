/**
 * UI (ui.ts, core/ui-forms.ts, core/ui-server.ts): formularios de decisión del plan, su
 * estado en la ficha y la configuración. Sin servidor: las llamadas HTTP van inyectadas.
 * Ejecutar: bun test/ui.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const forms = await import(`${APEX}/core/ui-forms.ts`)
const uiServer = await import(`${APEX}/core/ui-server.ts`)
const plan = await import(`${APEX}/plan.ts`)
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

const NOW = Date.parse("2026-12-08T10:00:00Z")

function samplePlan(overrides: Record<string, unknown> = {}) {
  const base = plan.createPlan(
    {
      goal: "Migrar el esquema de solverius",
      steps: [
        { title: "Exportar tablas", specialist: "explore", files: ["db/export.sql"] },
        { title: "Crear índices" },
        { title: "Validar datos" },
      ],
    },
    NOW,
  )
  return { ...base, ...overrides }
}

// --- Borrador del formulario ----------------------------------------------------

console.log("\n[borrador]")

const base = samplePlan()
const built = forms.planApprovalDraft(base)
check("con pasos pendientes hay borrador", built !== null)
check("ofrece los tres pasos pendientes", built?.offered.join(",") === "1,2,3", built?.offered)
const field = built?.draft.fields[0]
check("un campo multiselect llamado steps", field?.type === "multiselect" && field?.key === "steps")
check("al menos una selección (minItems 1)", field?.minItems === 1 && field?.required === true)
check("todos marcados por defecto", field?.default?.join(",") === "1,2,3", field?.default)
check("opciones con valor = ID del paso, más «Ninguno»", field?.options.map((o: { value: string }) => o.value).join(",") === "1,2,3,none")
check("la descripción lleva especialista y ficheros", field?.options[0]?.description === "explore, db/export.sql", field?.options[0])
check("título con el objetivo", built?.draft.title === "Approve plan: Migrar el esquema de solverius", built?.draft.title)

const onlyDone = samplePlan({
  steps: base.steps.map((step: { status: string }, index: number) => ({ ...step, status: index === 0 ? "delivered" : step.status })),
})
const partial = forms.planApprovalDraft(onlyDone)
check("los pasos ya entregados no se ofrecen", partial?.offered.join(",") === "2,3", partial?.offered)

const none = forms.planApprovalDraft({ ...base, steps: base.steps.map((s: object) => ({ ...s, status: "delivered" })) })
check("sin pasos pendientes no hay borrador", none === null)

const redacted = forms.planApprovalDraft(base, (text: string) => text.replace(/Migrar/g, "[REDACTADO]"))
check("el redact pasa por título y etiquetas", redacted?.draft.title.startsWith("Approve plan: [REDACTADO]") === true)

const long = forms.planApprovalDraft({ ...base, goal: "x".repeat(300) })
check("el título se recorta", (long?.draft.title.length ?? 0) <= 120)

// --- Respuesta ------------------------------------------------------------------

console.log("\n[respuesta]")

const answered = forms.parseApproval({ steps: ["1", "3"] }, [1, 2, 3])
check("keep y skip según lo marcado", answered?.keep.join(",") === "1,3" && answered?.skip.join(",") === "2", answered)
check("sin lista de pasos: no válida", forms.parseApproval({}, [1]) === null)
check("valores no-texto: no válida", forms.parseApproval({ steps: [1, 2] }, [1, 2]) === null)
check("respuesta que no es objeto: no válida", forms.parseApproval("sí", [1]) === null)
check("ninguna marca: no válida (minItems)", forms.parseApproval({ steps: [] }, [1, 2]) === null)
check("valores ajenos al formulario se ignoran", forms.parseApproval({ steps: ["9", "2"] }, [1, 2])?.keep.join(",") === "2")

// --- Aplicar al plan ------------------------------------------------------------

console.log("\n[plan]")

const applied = forms.applyApproval(base, [2], NOW + 1)
check("el paso desmarcado pasa a skipped", applied.steps[1].status === "skipped")
check("los marcados siguen pending", applied.steps[0].status === "pending" && applied.steps[2].status === "pending")
check("sube la versión del plan", applied.version === base.version + 1)
check("sin cambios devuelve el mismo plan", forms.applyApproval(base, [], NOW) === base)

const running = samplePlan({
  steps: base.steps.map((step: { status: string }, index: number) => ({ ...step, status: index === 1 ? "in-progress" : "pending" })),
})
const runningApplied = forms.applyApproval(running, [2], NOW)
check("un paso en marcha no se salta aunque esté desmarcado", runningApplied.steps[1].status === "in-progress")

const late = forms.applyApproval(base, [99], NOW)
check("un id ajeno no cambia nada", late === base)

// --- Ficha: estado y una sola aplicación -----------------------------------------

console.log("\n[ficha]")

const formEntry = {
  formID: "frm_abc",
  kind: "plan-approval",
  rootID: "ses_root",
  directory: "/tmp/projA",
  createdAt: NOW,
  state: "pending",
  offered: [1, 2, 3],
}
const parcel = forms.addForm(undefined, formEntry)
check("un formulario pendiente aparece en pendingForms", forms.pendingForms(parcel).length === 1)

const first = forms.settleForm(parcel, "frm_abc", "answered", NOW + 5)
check("la primera resolución cambia el estado", first.settled?.state === "answered" && first.settled?.resolvedAt === NOW + 5)
check("tras resolver ya no es pendiente", forms.pendingForms(first.parcel).length === 0)

const second = forms.settleForm(first.parcel, "frm_abc", "answered", NOW + 9)
check("una segunda resolución no aplica nada", second.settled === undefined)

const unknown = forms.settleForm(parcel, "frm_zzz", "cancelled", NOW)
check("un formulario ajeno no cambia la ficha", unknown.settled === undefined && forms.pendingForms(unknown.parcel).length === 1)

let many: { forms?: unknown[] } | undefined = undefined
for (let i = 0; i < 30; i++) {
  const entry = { ...formEntry, formID: `frm_${i}`, state: "pending" }
  many = forms.addForm(many, entry)
  many = { forms: forms.settleForm(many, `frm_${i}`, "answered", NOW).parcel.forms }
}
const pending = forms.addForm(many, { ...formEntry, formID: "frm_open" })
check("los resueltos se recortan a 20", (pending.forms?.filter((f: { state: string }) => f.state !== "pending").length ?? 0) === 20)
check("un pendiente nunca se recorta", forms.pendingForms(pending).some((f: { formID: string }) => f.formID === "frm_open"))

// --- Conciliación con el servidor ----------------------------------------------

console.log("\n[conciliación]")

check("sigue pendiente: nada", forms.reconcileForm(formEntry, { status: "pending" }).action === "none")
check("no se pudo consultar: nada", forms.reconcileForm(formEntry, null).action === "none")
check(
  "contestado mientras no escuchábamos: aplicar",
  forms.reconcileForm(formEntry, { status: "answered", answer: { steps: ["1"] } }).action === "answered",
)
check("cancelado en el servidor: cerrar", forms.reconcileForm(formEntry, { status: "cancelled" }).action === "cancelled")
check("404 del servidor: cerrar sin aplicar", forms.reconcileForm(formEntry, "missing").action === "cancelled")
check("ya resuelto en la ficha: nada", forms.reconcileForm({ ...formEntry, state: "answered" }, { status: "pending" }).action === "none")

// --- Interpretación y texto -----------------------------------------------------

console.log("\n[interpretación]")

const planOk = samplePlan()
const applies = forms.interpret({ kind: "answered", answer: { steps: ["1", "2"] } }, [1, 2, 3], planOk)
check("respuesta válida: aplicada con keep y skip", applies.kind === "applied" && applies.skip.join(",") === "3")
check("respuesta inválida", forms.interpret({ kind: "answered", answer: { steps: [] } }, [1], planOk).kind === "invalid")
check("plan cerrado: no cambia nada", forms.interpret({ kind: "answered", answer: { steps: ["1"] } }, [1], { ...planOk, active: false }).kind === "inactive")
check("cancelado", forms.interpret({ kind: "cancelled" }, [1], planOk).kind === "cancelled")
check("texto de aplicado", forms.settlementText(applies).includes("Approved 2 of 3 pending steps"))
check("texto de cancelado", forms.settlementText({ kind: "cancelled" }).includes("not answered"))
check("texto del modelo de aplicado: inglés, con saltados", forms.settlementModelText(applies) === "[apex · plan] Approved 2 of 3 pending steps. Skipped: 3. Continue with the approved ones.", forms.settlementModelText(applies))
check("texto del modelo de cancelado: inglés", forms.settlementModelText({ kind: "cancelled" }).includes("not answered") && !forms.settlementModelText({ kind: "cancelled" }).includes("contestaste"))
check("texto del modelo de inválido: inglés", forms.settlementModelText({ kind: "invalid" }).includes("invalid"))

// Flujo completo sobre un plan real: borrador → respuesta → plan.
const flowPlan = samplePlan()
const flowDraft = forms.planApprovalDraft(flowPlan)
const flowAnswer = { steps: ["1", "3"] }
const flowParsed = forms.parseApproval(flowAnswer, flowDraft?.offered ?? [])
const flowNext = flowParsed ? forms.applyApproval(flowPlan, flowParsed.skip, NOW) : flowPlan
check(
  "flujo: solo el paso 2 queda saltado",
  flowNext.steps.map((s: { status: string }) => s.status).join(",") === "pending,skipped,pending",
  flowNext.steps.map((s: { status: string }) => s.status),
)
check("flujo: el resumen de la lista sigue sin los saltados", plan.summarizeUnfinished(flowNext) === "unfinished steps: 1, 3")

// --- Servidor (sin red: cliente inyectado) -------------------------------------

console.log("\n[servidor]")

const calls: { method: string; path: string; body?: unknown }[] = []
const fakeCall = async (method: "GET" | "POST", path: string, body?: unknown) => {
  calls.push({ method, path, body })
  if (method === "POST") return { status: 200, body: { data: { id: "frm_new1" } } }
  if (path.endsWith("/frm_gone")) return { status: 404, body: { error: "not found" } }
  return { status: 200, body: { data: { state: { status: "answered", answer: { steps: ["2"] } } } } }
}

const created = await uiServer.createForm(fakeCall, "ses_root", built?.draft ?? { title: "t", fields: [] })
check("crear devuelve el ID del formulario", created === "frm_new1", created)
check("crear va a /api/session/<id>/form con título y campos", calls[0]?.path === "/api/session/ses_root/form" && (calls[0]?.body as { title?: string })?.title !== undefined)
// La app de escritorio solo pinta formularios con metadata.kind "question" (visto en vivo, 2.4.6).
check("crear marca el formulario como question para que la app lo pinte", (calls[0]?.body as { metadata?: { kind?: string } })?.metadata?.kind === "question")

const remote = await uiServer.getForm(fakeCall, "ses_root", "frm_abc")
check("consulta: respuesta contestada con su answer", remote !== null && remote !== "missing" && remote.status === "answered")
const gone = await uiServer.getForm(fakeCall, "ses_root", "frm_gone")
check("consulta: 404 → missing", gone === "missing")
const unreachable = await uiServer.createForm(async () => null, "ses_root", { title: "t", fields: [] })
check("sin servidor: crear devuelve null", unreachable === null)

// --- Configuración --------------------------------------------------------------

console.log("\n[config]")

check("ui.forms por defecto true", apexConfigSchema.parse({}).ui.forms === true)
check("ui.forms false se respeta", apexConfigSchema.parse({ ui: { forms: false } }).ui.forms === false)
check("ui.forms valor inválido rechazado", apexConfigSchema.safeParse({ ui: { forms: "sí" } }).success === false)
check("modules.ui se acepta", apexConfigSchema.safeParse({ modules: { ui: true } }).success === true)
check("ui.panel.backend por defecto daemon", apexConfigSchema.parse({}).ui.panel.backend === "daemon")
check("ui.panel.backend: daemon, artifact y off se aceptan", ["daemon", "artifact", "off"].every((backend) => apexConfigSchema.safeParse({ ui: { panel: { backend } } }).success === true))
check("ui.panel.backend valor inválido rechazado", apexConfigSchema.safeParse({ ui: { panel: { backend: "web" } } }).success === false)
check("ui.panel.backend conserva ui.forms", apexConfigSchema.parse({ ui: { panel: { backend: "off" } } }).ui.forms === true)

// OpenCode recorre `events` de la definición RPC al registrar: sin la clave, apex no carga (visto en el 4096).
const { UI_RPC_DEFINITION } = await import(`${APEX}/ui.ts`)
check("definición RPC de ui con `events`", typeof UI_RPC_DEFINITION.events === "object" && UI_RPC_DEFINITION.events !== null)

// La app no deja enviar un campo obligatorio sin marcar nada (visto en vivo): «Ninguno» salta todo.
{
  const F = await import(`${APEX}/core/ui-forms.ts`)
  const field = built?.draft.fields[0] as { options: { value: string }[]; default?: string[] }
  check("plan: el formulario ofrece «Ninguno»", field.options.some((o) => o.value === F.NONE_OPTION_VALUE))
  check("plan: «Ninguno» no viene marcado por defecto", !(field.default ?? []).includes(F.NONE_OPTION_VALUE))
  const none = F.parseApproval({ steps: [F.NONE_OPTION_VALUE] }, [1, 2, 3])
  check("plan: «Ninguno» salta todos", JSON.stringify(none) === JSON.stringify({ keep: [], skip: [1, 2, 3] }))
  const wins = F.parseApproval({ steps: [F.NONE_OPTION_VALUE, "2"] }, [1, 2, 3])
  check("plan: «Ninguno» gana sobre lo demás", wins?.keep.length === 0)
  check("plan: texto para la persona con todo saltado", F.settlementText({ kind: "applied", keep: [], skip: [1, 2] }).includes("Skipped all 2 pending steps"))
  check("plan: texto para el modelo con todo saltado", F.settlementModelText({ kind: "applied", keep: [], skip: [1, 2] }).includes("Nothing runs"))
  const learn = F.learnApprovalDraft([{ id: "prop_1", type: "lesson", title: "t", body: "b", evidence: "e", flags: [] }])
  const lf = learn?.draft.fields[0] as { options: { value: string }[] }
  check("aprendizaje: el formulario ofrece «Ninguna»", lf.options.some((o) => o.value === F.NONE_OPTION_VALUE))
  const rej = F.parseLearnApproval({ approve: [F.NONE_OPTION_VALUE, "prop_1"] }, ["prop_1", "prop_2"])
  check("aprendizaje: «Ninguna» rechaza todas", JSON.stringify(rej) === JSON.stringify({ approve: [], reject: ["prop_1", "prop_2"] }))
}

console.log("\n[arranque: sesiones de código archivadas]")
{
  const { Effect } = await import("effect")
  const { sweepCodeChildren } = await import(`${APEX}/ui.ts`)
  const CODE = "apex · secure code"
  const OLD = 1
  const YOUNG = Date.now()
  const rows = [
    { id: "ses_a", parentID: "ses_p", title: CODE, time: { archived: 5, created: OLD } },
    { id: "ses_b", parentID: "ses_p", title: CODE, time: { created: OLD } },
    { id: "ses_c", title: CODE, time: { archived: 5, created: OLD } },
    { id: "ses_d", parentID: "ses_p", title: "Mi sesión", time: { archived: 5, created: OLD } },
    { id: "ses_e", parentID: "ses_p", title: CODE, time: { archived: 9, created: OLD } },
    { id: "ses_f", parentID: "ses_p", title: CODE, time: { archived: 5, created: YOUNG } },
  ]
  const listed: Record<string, unknown>[] = []
  const removed: string[] = []
  const ctx = {
    session: {
      list: (filter: Record<string, unknown>) => {
        listed.push(filter)
        return Effect.succeed(rows)
      },
      remove: ({ sessionID }: { sessionID: string }) =>
        Effect.sync(() => {
          removed.push(sessionID)
        }),
    },
  }
  const result = await sweepCodeChildren(ctx as never, "/work/project")
  check("arranque: pide las archivadas del directorio", listed[0]?.archived === true && listed[0]?.directory === "/work/project", listed)
  check("arranque: borra solo las archivadas con título neutro, padre y más de 15 min", JSON.stringify(removed) === JSON.stringify(["ses_a", "ses_e"]), removed)
  check("arranque: deja la sesión joven (otro proceso la puede estar usando)", !removed.includes("ses_f"), removed)
  check("arranque: cuenta encontradas y borradas", result.found === 2 && result.removed === 2, result)
  const broken = {
    session: {
      list: () => Effect.fail(new Error("server down")),
      remove: () => Effect.void,
    },
  }
  let threw = false
  let none: { found: number; removed: number } | undefined
  try {
    none = await sweepCodeChildren(broken as never, "/work/project")
  } catch {
    threw = true
  }
  check("arranque: si no puede listar, no lanza y no cuenta nada", !threw && none?.found === 0 && none?.removed === 0, none)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
