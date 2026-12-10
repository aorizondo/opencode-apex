/**
 * Formularios del advisor (core/advisor-forms.ts): choque en paralelo y cortacircuitos, su
 * estado en la ficha, el cortacircuitos de proceso y la configuración. Sin servidor: las
 * llamadas HTTP van inyectadas.
 * Ejecutar: bun test/advisor-forms.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const forms = await import(`${APEX}/core/ui-forms.ts`)
const uiServer = await import(`${APEX}/core/ui-server.ts`)
const advisorForms = await import(`${APEX}/core/advisor-forms.ts`)
const failover = await import(`${APEX}/core/advisor-failover.ts`)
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

const NOW = Date.UTC(2026, 11, 10, 12, 0)
const fieldOf = (draft: { fields: unknown[] }) => draft.fields[0] as { key: string; type: string; options: { value: string }[]; required?: boolean }
const valuesOf = (draft: { fields: unknown[] }) => fieldOf(draft).options.map((option) => option.value)

// --- Formulario del choque -----------------------------------------------------------
const clash = advisorForms.clashDraft(
  [{ rootID: "ses_other", title: "Migrar pgsql", resource: "solverius/pgsql", minutesAgo: 2 }],
  ["solverius/pgsql"],
)
check("choque: una pregunta de elección única", clash.fields.length === 1 && fieldOf(clash).type === "string")
check("choque: opciones continuar, esperar y ver la ficha", JSON.stringify(valuesOf(clash)) === JSON.stringify(["continue", "wait", "card"]))
check("choque: la pregunta es obligatoria", fieldOf(clash).required === true)
check("choque: el título nombra la otra sesión", clash.title.includes("Migrar pgsql"), clash.title)
const clashText = JSON.stringify(clash)
check("choque: la descripción lleva el recurso y los minutos", clashText.includes("solverius/pgsql changed 2 min ago"), clashText)
const redacted = advisorForms.clashDraft(
  [{ rootID: "ses_other", title: "token-secreto-abc", resource: "x", minutesAgo: 0 }],
  ["x"],
  (text: string) => text.replace(/token-secreto-abc/g, "[REDACTADO]"),
)
check("choque: el motor de redact pasa por títulos", !JSON.stringify(redacted).includes("token-secreto-abc"))

// --- Formulario del cortacircuitos -----------------------------------------------------
const breaker = advisorForms.breakerDraft("model error (timeout)", "12:10", (text: string) => text)
check("cortacircuitos: opciones esperar, siguiente modelo y seguir preguntándome", JSON.stringify(valuesOf(breaker)) === JSON.stringify(["wait", "next", "off"]))
check("cortacircuitos: el título avisa de la pausa", breaker.title.includes("paused"), breaker.title)
check("cortacircuitos: la descripción dice el motivo", JSON.stringify(breaker).includes("model error (timeout)"))
check("cortacircuitos: la espera dice hasta cuándo (UTC)", JSON.stringify(advisorForms.breakerDraft("x", "12:10").fields).includes("12:10 UTC"))

// --- Respuestas ------------------------------------------------------------------------
check("respuesta: elección válida", advisorForms.parseChoice({ choice: "wait" }, ["continue", "wait", "card"]) === "wait")
check("respuesta: opción desconocida rechazada", advisorForms.parseChoice({ choice: "borrar" }, ["continue", "wait", "card"]) === null)
check("respuesta: sin el campo rechazada", advisorForms.parseChoice({}, ["wait"]) === null)
check("respuesta: no objeto rechazada", advisorForms.parseChoice("wait", ["wait"]) === null)

const clashWait = advisorForms.clashNotice("wait", "solverius/pgsql")
check("aviso choque: la persona y el modelo ven los recursos", clashWait.person.includes("solverius/pgsql") && clashWait.model.includes("hold writes"))
check("aviso choque: ver la ficha usa la ficha escrita", advisorForms.clashNotice("card", "x", "Card ses_other").person === "Card ses_other")
check("aviso choque: ficha vacía tiene texto de respaldo", advisorForms.clashNotice("card", "x", "").person.length > 0)
const breakerOff = advisorForms.breakerNotice("off", "12:10")
check("aviso cortacircuitos: advisor apagado dicho a la persona y al modelo", breakerOff.person.includes("off") && breakerOff.model.includes("off"))
check("aviso cortacircuitos: esperar muestra la hora", advisorForms.breakerNotice("wait", "12:10").person.includes("12:10"))

// --- Estado en la ficha: uno pendiente por tipo y una sola respuesta ------------------
const parcel = forms.addForm(undefined, {
  formID: "frm_clash",
  kind: forms.CLASH_KIND,
  rootID: "ses_root",
  directory: "/tmp",
  createdAt: NOW,
  state: "pending",
  offered: ["ses_other"],
  detail: "solverius/pgsql",
})
check("ficha: hay un choque pendiente", advisorForms.hasPendingKind(parcel, forms.CLASH_KIND))
check("ficha: no hay cortacircuitos pendiente", !advisorForms.hasPendingKind(parcel, forms.BREAKER_KIND))
check("ficha: el choque no es de la pestaña del plan", forms.pendingPlanForms(parcel).length === 0)
check("ficha: el choque sí es de ui.ts", forms.pendingUiForms(parcel).length === 1)
const first = forms.settleForm(parcel, "frm_clash", "answered", NOW + 5)
const second = forms.settleForm(first.parcel, "frm_clash", "answered", NOW + 9)
check("ficha: la respuesta se aplica una vez", first.settled !== undefined && second.settled === undefined)
check("ficha: resuelto deja de estar pendiente", !advisorForms.hasPendingKind(first.parcel, forms.CLASH_KIND))

// --- Creación con servidor inyectado ---------------------------------------------------
const calls: { method: string; path: string; body?: { title?: string; fields?: unknown[] } }[] = []
const fakeCall = async (method: "GET" | "POST", path: string, body?: unknown) => {
  calls.push({ method, path, body: body as never })
  return { status: 200, body: { data: { id: "frm_brk1" } } }
}
const created = await uiServer.createForm(fakeCall, "ses_root", breaker)
check("crear cortacircuitos: devuelve el ID", created === "frm_brk1", created)
check("crear cortacircuitos: va a la sesión raíz con sus opciones", calls[0]?.path === "/api/session/ses_root/form" && calls[0]?.body?.fields?.length === 1)
const unreachable = await uiServer.createForm(async () => null, "ses_root", clash)
check("sin servidor: no hay formulario de choque", unreachable === null)

// --- Cortacircuitos de proceso: abrir, cerrar y apagar por raíz -------------------------
const config = { breakerAfterFailures: 2, breakerMinutes: 10 }
failover.recordAdvisorFailure("timeout", config, NOW)
const tripped = failover.recordAdvisorFailure("timeout", config, NOW)
check("cortacircuitos: abre tras N fallos", tripped === true && failover.advisorBreakerUntil(NOW) !== undefined)
const candidate = failover.advisorCandidateIndex()
failover.resetAdvisorBreaker()
check("cortacircuitos: reiniciar lo cierra", failover.advisorBreakerUntil(NOW) === undefined)
check("cortacircuitos: reiniciar no cambia el candidato", failover.advisorCandidateIndex() === candidate)
failover.advanceAdvisorCandidate()
check("cortacircuitos: siguiente modelo avanza el candidato", failover.advisorCandidateIndex() === candidate + 1)
check("apagado: una raíz no apagada no lo está", !failover.advisorMutedFor("ses_root"))
failover.muteAdvisorFor("ses_root")
check("apagado: la raíz queda apagada", failover.advisorMutedFor("ses_root"))
check("apagado: las demás raíces siguen con advisor", !failover.advisorMutedFor("ses_other"))

// --- Configuración ---------------------------------------------------------------------
const defaults = apexConfigSchema.parse({}).ui
check("config: ui.clashForm por defecto true", defaults.clashForm === true)
check("config: ui.breakerForm por defecto true", defaults.breakerForm === true)
check("config: ui.clashForm false se respeta", apexConfigSchema.parse({ ui: { clashForm: false } }).ui.clashForm === false)
check("config: ui.breakerForm valor inválido rechazado", apexConfigSchema.safeParse({ ui: { breakerForm: "sí" } }).success === false)

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
