/**
 * plan.ts register(): herramientas, `[step N]` en execute.before, estados por evento, nota al cerrar
 * (core/notes.ts) y recitado (plan.recite). Dependencias inyectadas: el estado va a un directorio
 * temporal; no hay modelos, ni servidor, ni llamadas reales.
 * Ejecutar: bun test/plan-register.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Fiber, Queue, Stream } from "effect"
import type { Scope } from "effect"

// El estado va a <XDG_STATE_HOME>/opencode/apex: se fija antes de cargar los módulos.
const TMP = mkdtempSync(join(tmpdir(), "apex-plan-register-"))
process.env.XDG_STATE_HOME = join(TMP, "state")

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { register, reciteBlock, createPlan, patchStep, planFromRecord, RECITE_MAX_LINES, liveView } = await import(`${APEX}/plan.ts`)
const { readRecord, commitRecord } = await import(`${APEX}/core/registry.ts`)
const { flushIdle, userTurn } = await import(`${APEX}/core/notes.ts`)
const { ownedPIDs } = await import(`${APEX}/core/plan-processes.ts`)
const { register: registerRedact, createDefaultRedactConfig } = await import(`${APEX}/redact.ts`)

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

// --- Contexto falso ------------------------------------------------------------

type Hook = (event: any) => unknown
const hooks: Record<string, Hook[]> = {}
const toolHooks: Record<string, Hook[]> = {}
const tools: Record<string, any> = {}
const commands: Record<string, any> = {}
const sessions: Record<string, Record<string, unknown>> = {}
const messages: Record<string, unknown[]> = {}
const synthetic: any[] = []
const prompts: any[] = []
const events = await Effect.runPromise(Queue.unbounded<any>())

const ctx: any = {
  location: { directory: TMP },
  tool: {
    transform: (fn: (editor: any) => void) => Effect.sync(() => fn({ add: (tool: any) => void (tools[tool.name] = tool) })),
    hook: (name: string, fn: Hook) => Effect.sync(() => void (toolHooks[name] ??= []).push(fn)),
  },
  session: {
    hook: (name: string, fn: Hook) => Effect.sync(() => void (hooks[name] ??= []).push(fn)),
    get: ({ sessionID }: { sessionID: string }) =>
      sessions[sessionID] ? Effect.succeed(sessions[sessionID]) : Effect.fail(new Error(`no session ${sessionID}`)),
    context: ({ sessionID }: { sessionID: string }) => Effect.succeed(messages[sessionID] ?? []),
    prompt: (input: unknown) => Effect.sync(() => void prompts.push(input)),
    synthetic: (input: unknown) => Effect.sync(() => void synthetic.push(input)),
  },
  event: { subscribe: () => Stream.fromQueue(events) },
  command: {
    transform: (fn: (editor: any) => void) => Effect.sync(() => fn({ add: (command: any) => void (commands[command.name] = command) })),
  },
}

const reset = () => {
  for (const map of [hooks, toolHooks, tools, commands]) for (const key of Object.keys(map)) delete map[key]
}

/** Arranca register() en un fiber vivo (como el plugin real); se para con `stop`. */
const start = async (config: Record<string, unknown>, deps: Record<string, unknown> = {}) => {
  const fiber = Effect.runFork(
    Effect.scoped(Effect.andThen(register(ctx, config, undefined, deps) as Effect.Effect<void, never, Scope.Scope>, Effect.never)),
  )
  await Bun.sleep(20)
  return fiber
}
const stop = (fiber: Fiber.Fiber<unknown, unknown>) => Effect.runPromise(Fiber.interrupt(fiber))

const fire = async (list: Hook[] | undefined, event: any) => {
  for (const fn of list ?? []) await Effect.runPromise(fn(event) as Effect.Effect<unknown>)
}
const offer = async (type: string, data: Record<string, unknown>) => {
  await Effect.runPromise(Queue.offer(events, { id: `evt_${type}_${Math.random()}`, type, data }))
  await Bun.sleep(30)
}
const call = async (name: string, input: unknown, sessionID: string) =>
  (await Effect.runPromise(tools[name].execute(input, { sessionID }) as Effect.Effect<{ output: any }>)).output
const planOf = (sid: string): any => planFromRecord(readRecord(sid) as Record<string, unknown>)
const delegate = (sessionID: string, prompt: string, agent: string) =>
  fire(toolHooks["execute.before"], { tool: "subagent", sessionID, input: { prompt, agent } })
const userMessage = (text: string) => ({ role: "user", content: [{ type: "text", text }] })

// --- Registro de herramientas, comando y hooks ---------------------------------

console.log("registro")
reset()
let fiber = await start({})
check("herramientas apex_plan_set/update/get/show", ["apex_plan_set", "apex_plan_update", "apex_plan_get", "apex_plan_show"].every((name) => tools[name]))
check("comando /apex-plan", commands["apex-plan"] !== undefined)
check("execute.before y execute.after de herramientas", toolHooks["execute.before"]?.length === 1 && toolHooks["execute.after"]?.length === 1)
check("nota al cerrar (closeCheck por defecto) y estado de hijas: dos hooks idle", hooks["experimental.idle"]?.length === 2)
check("recite por defecto after-compaction: hook context registrado", hooks.context?.length === 1)
await stop(fiber)

// --- [step N] y estados por evento ---------------------------------------------

console.log("[step N] y estados")
reset()
fiber = await start({})
sessions.ses_root = {}
const set = await call(
  "apex_plan_set",
  {
    goal: "Migrar la base sin cambiar la API pública",
    steps: [
      { title: "Leer configuración", specialist: "explore" },
      { title: "Migrar esquema", specialist: "fixer" },
      { title: "Verificar", specialist: "explore" },
    ],
  },
  "ses_root",
)
check("apex_plan_set registra", set.registered === true, set)

await delegate("ses_root", "[step 1] leer la configuración", "explore")
check("[step 1] en execute.before → en curso", planOf("ses_root").steps[0].status === "in-progress")

sessions.ses_child1 = { parentID: "ses_root", agent: "explore" }
messages.ses_child1 = [{ type: "user", text: "[step 1] leer la configuración" }]
await offer("session.execution.started", { sessionID: "ses_child1" })
check("execution.started enlaza la hija al paso", planOf("ses_root").steps[0].childSessionID === "ses_child1")
await offer("session.execution.succeeded", { sessionID: "ses_child1" })
check("execution.succeeded alone does not deliver: the report is still due", planOf("ses_root").steps[0].status === "in-progress")
await offer("session.inbox.enqueued", { sessionID: "ses_root", item: { payload: { text: "ses_child1 informe\nFINISHED", metadata: { source: "subagent", childID: "ses_child1", state: "completed" } } } })
check("the report reaching the parent delivers it", planOf("ses_root").steps[0].status === "delivered")

await delegate("ses_root", "[step 2] migrar el esquema", "fixer")
sessions.ses_child2 = { parentID: "ses_root", agent: "fixer" }
messages.ses_child2 = [{ type: "user", text: "[step 2] migrar el esquema" }]
await offer("session.execution.started", { sessionID: "ses_child2" })
await offer("session.inbox.enqueued", { item: { payload: { text: "ses_child2 informe\nNEEDS\nkind: user\nquestion: ¿borro la tabla vieja?" } } })
check("NEEDS del informe → bloqueado con su tipo", planOf("ses_root").steps[1].status === "blocked" && planOf("ses_root").steps[1].note === "user", planOf("ses_root").steps[1])

await delegate("ses_root", "[step 3] verificar", "explore")
sessions.ses_child3 = { parentID: "ses_root", agent: "explore" }
messages.ses_child3 = [{ type: "user", text: "[step 3] verificar" }]
await offer("session.execution.started", { sessionID: "ses_child3" })
await offer("session.execution.failed", { sessionID: "ses_child3", error: { type: "provider" } })
check("execution.failed → fallido con el tipo", planOf("ses_root").steps[2].status === "failed" && planOf("ses_root").steps[2].note === "provider")

await delegate("ses_root", "sin marca de paso", "explore")
check("delegación sin [step N] no cambia nada", planOf("ses_root").steps.map((s: { status: string }) => s.status).join(",") === "delivered,blocked,failed")

// apex_agent (swarm.fanout) is a delegation like `subagent`: `role` is the agent, and an unmarked call is linked by writing [step N] in.
const fanoutDelegate = async (sessionID: string, prompt: string, role: string) => {
  const event: any = { tool: "apex_agent", sessionID, input: { prompt, role } }
  await fire(toolHooks["execute.before"], event)
  return event
}
await call("apex_plan_update", { updates: [{ id: 3, status: "pending" }] }, "ses_root")
const fan = await fanoutDelegate("ses_root", "[step 3] verificar otra vez", "explore")
check("apex_agent con [step N] → en curso, como subagent", planOf("ses_root").steps[2].status === "in-progress" && fan.input.prompt === "[step 3] verificar otra vez", planOf("ses_root").steps[2])
await stop(fiber)

// --- Delivered means reported (always on since OpenCode 2.7.0) -----------------------------------------------

console.log("entregado = informado")
const { setReportGraceMs } = await import(`${APEX}/core/plan-tracking.ts`)
const reportEvent = (parent: string, child: string, text = "FINISHED") => ({
  item: { type: "synthetic", payload: { text: `<background-result kind="subagent" sessionID="${child}" state="completed">\n${text}\n</background-result>`, metadata: { source: "subagent", childID: child, agent: "Fixer", state: "completed" } } },
  sessionID: parent,
})
reset()
fiber = await start({})
sessions.ses_j = {}
await call("apex_plan_set", { goal: "Join", steps: [{ title: "Uno" }, { title: "Dos" }, { title: "Tres" }] }, "ses_j")
const link = async (step: number, child: string) => {
  await delegate("ses_j", `[step ${step}] trabajo`, "fixer")
  sessions[child] = { parentID: "ses_j", agent: "fixer" }
  messages[child] = [{ type: "user", text: `[step ${step}] trabajo` }]
  await offer("session.execution.started", { sessionID: child })
}
await link(1, "ses_jc1")
await offer("session.execution.succeeded", { sessionID: "ses_jc1" })
check("the child's run ending does NOT deliver the step (its report is still held)", planOf("ses_j").steps[0].status === "in-progress", planOf("ses_j").steps[0])
await offer("session.execution.started", { sessionID: "ses_jc1" })
await offer("session.execution.succeeded", { sessionID: "ses_jc1" })
check("…also not after it ran again for a background job", planOf("ses_j").steps[0].status === "in-progress")
await offer("session.inbox.enqueued", reportEvent("ses_j", "ses_jc1"))
check("the report in the parent's inbox (metadata.source subagent) delivers it", planOf("ses_j").steps[0].status === "delivered", planOf("ses_j").steps[0])

await link(2, "ses_jc2")
await offer("session.execution.succeeded", { sessionID: "ses_jc2" })
await offer("session.inbox.enqueued", reportEvent("ses_j", "ses_jc2", "NEEDS\nkind: user\nquestion: ¿sigo?"))
check("a report that carries NEEDS blocks the step instead", planOf("ses_j").steps[1].status === "blocked" && planOf("ses_j").steps[1].note === "user", planOf("ses_j").steps[1])

// apex reloads while the child works: its end is missed, so nothing here waits for the report. The report still delivers.
await call("apex_plan_set", { goal: "Reload", steps: [{ title: "Uno" }] }, "ses_j2")
sessions.ses_j2 = {}
await delegate("ses_j2", "[step 1] trabajo", "fixer")
sessions.ses_jr = { parentID: "ses_j2", agent: "fixer" }
messages.ses_jr = [{ type: "user", text: "[step 1] trabajo" }]
await offer("session.execution.started", { sessionID: "ses_jr" })
await stop(fiber)
fiber = await start({})
check("reload: the step is still open", planOf("ses_j2").steps[0].status === "in-progress")
await offer("session.inbox.enqueued", reportEvent("ses_j2", "ses_jr"))
check("a report whose child ended during a reload delivers its step", planOf("ses_j2").steps[0].status === "delivered", planOf("ses_j2").steps[0])

setReportGraceMs(80)
await link(3, "ses_jc3")
await offer("session.execution.succeeded", { sessionID: "ses_jc3" })
check("a report that never comes: still open right after the child ended", planOf("ses_j").steps[2].status === "in-progress")
await Bun.sleep(200)
check("…and closed by the fallback, so a step never stays open for ever", planOf("ses_j").steps[2].status === "delivered", planOf("ses_j").steps[2])
setReportGraceMs(10 * 60_000)
await stop(fiber)

// The old flag is no longer read: OPENCODE_FLAGS=-subagent_join changes nothing.
process.env.OPENCODE_FLAGS = "-subagent_join"
reset()
fiber = await start({})
sessions.ses_k = {}
await call("apex_plan_set", { goal: "Flag ignored", steps: [{ title: "Uno" }] }, "ses_k")
await delegate("ses_k", "[step 1] trabajo", "fixer")
sessions.ses_kc = { parentID: "ses_k", agent: "fixer" }
messages.ses_kc = [{ type: "user", text: "[step 1] trabajo" }]
await offer("session.execution.started", { sessionID: "ses_kc" })
await offer("session.execution.succeeded", { sessionID: "ses_kc" })
check("-subagent_join in the environment: still waits for the report", planOf("ses_k").steps[0].status === "in-progress")
await offer("session.inbox.enqueued", reportEvent("ses_k", "ses_kc"))
check("…and the report delivers it", planOf("ses_k").steps[0].status === "delivered", planOf("ses_k").steps[0])
await stop(fiber)
delete process.env.OPENCODE_FLAGS

// --- Nota al cerrar: core/notes.ts ---------------------------------------------

console.log("nota al cerrar")
reset()
fiber = await start({})
sessions.ses_idle = {}
await call("apex_plan_set", { goal: "Revisar", steps: [{ title: "Uno" }, { title: "Dos" }] }, "ses_idle")
prompts.length = 0
synthetic.length = 0
await fire(hooks["experimental.idle"], { sessionID: "ses_idle", background: [] })
check("idle: ninguna burbuja para la persona (recordatorio automático)", prompts.length === 0, prompts)
check("idle: la nota espera en core/notes.ts (sin despertar)", synthetic.length === 0, synthetic)
await flushIdle("ses_idle")
check("idle: una sola nota con resume al vaciar la cola", synthetic.length === 1 && synthetic[0].resume === true && synthetic[0].description === undefined && String(synthetic[0].text).includes("unfinished steps: 1, 2"), synthetic)
await fire(hooks["experimental.idle"], { sessionID: "ses_idle", background: [] })
await flushIdle("ses_idle")
check("idle sin cambios: no vuelve a avisar", synthetic.length === 1)
await stop(fiber)

// --- Recitado (plan.recite) ----------------------------------------------------

const identity = (text: string) => text
const redactSecrets = (text: string) => text.replace(/SECRET-[a-z0-9]+/g, "[SECRET:x]")

console.log("recitado")
reset()
fiber = await start({ recite: "always" }, { redact: redactSecrets })
sessions.ses_r = {}
await call(
  "apex_plan_set",
  { goal: "Probar el recitado", steps: [{ title: "Paso con SECRET-abc123" }, { title: "Segundo paso" }] },
  "ses_r",
)
const original = [userMessage("hola")]
const e1 = { sessionID: "ses_r", messages: original }
await fire(hooks.context, e1)
const block1 = String(e1.messages.at(-1)?.content[0]?.text)
check("always: bloque al final de la petición", e1.messages.length === 2 && e1.messages.at(-1)?.role === "user" && block1.startsWith("[apex · plan v1]"), e1.messages)
check("la conversación no cambia (lo anterior igual)", original.length === 1)
check("bloque ≤ 10 líneas", block1.split("\n").length <= RECITE_MAX_LINES, block1)
check("títulos pasan por redact", !block1.includes("SECRET-abc123") && block1.includes("[SECRET:x]"), block1)
const e2 = { sessionID: "ses_sin_plan", messages: [userMessage("hola")] }
sessions.ses_sin_plan = {}
await fire(hooks.context, e2)
check("sesión sin plan: sin bloque", e2.messages.length === 1)
await stop(fiber)

reset()
fiber = await start({ recite: "always" })
const e3 = { sessionID: "ses_r", messages: [userMessage("hola")] }
await fire(hooks.context, e3)
check("sin motor de redacción: no recita en claro", e3.messages.length === 1)
await stop(fiber)

// Módulo redact apagado: el recitado usa el motor perezoso (redact.ts outboundRedact), no se omite.
reset()
await Effect.runPromise(Effect.scoped(registerRedact(ctx, { ...createDefaultRedactConfig(), key: "made-up-key", enabled: false }) as Effect.Effect<void, never, Scope.Scope>))
fiber = await start({ recite: "always" })
sessions.ses_off = {}
await call("apex_plan_set", { goal: "Rotar", steps: [{ title: "Revocar AKIAIOSFODNN7EXAMPLE" }] }, "ses_off")
const eOff = { sessionID: "ses_off", messages: [userMessage("hola")] }
await fire(hooks.context, eOff)
const blockOff = String(eOff.messages.at(-1)?.content[0]?.text)
check("módulo redact apagado: recita, con la clave redactada", eOff.messages.length === 2 && blockOff.startsWith("[apex · plan v1]") && !blockOff.includes("AKIAIOSFODNN7EXAMPLE") && blockOff.includes("[SECRET:"), blockOff)
await stop(fiber)

reset()
fiber = await start({ recite: "after-compaction" }, { redact: identity })
sessions.ses_ac = {}
await call("apex_plan_set", { goal: "Tras compactar", steps: [{ title: "Uno" }] }, "ses_ac")
const before = { sessionID: "ses_ac", messages: [userMessage("hola")] }
await fire(hooks.context, before)
check("after-compaction: sin compactar no recita", before.messages.length === 1)
await offer("session.compaction.ended", { sessionID: "ses_ac" })
const after = { sessionID: "ses_ac", messages: [userMessage("hola")] }
await fire(hooks.context, after)
check("after-compaction: tras compactar recita", after.messages.length === 2 && String(after.messages.at(-1)?.content[0]?.text).startsWith("[apex · plan v1]"), after.messages)
await stop(fiber)

reset()
fiber = await start({ recite: "off" })
check("off: ningún hook context", hooks.context === undefined)
await stop(fiber)

// Orden: redact registra su hook antes que el plan; el bloque sale redactado aunque el título traiga la clave.
console.log("orden con redact")
reset()
await Effect.runPromise(Effect.scoped(registerRedact(ctx, createDefaultRedactConfig()) as Effect.Effect<void, never, Scope.Scope>))
fiber = await start({ recite: "always" })
sessions.ses_o = {}
await call("apex_plan_set", { goal: "Rotar la clave", steps: [{ title: "Revocar AKIAIOSFODNN7EXAMPLE" }] }, "ses_o")
check("redact y plan registran hook context (dos)", hooks.context?.length === 2, hooks.context?.length)
const e4 = { sessionID: "ses_o", messages: [userMessage("hola")] }
await fire(hooks.context, e4)
const block4 = String(e4.messages.at(-1)?.content[0]?.text)
check("bloque redactado tras el hook de redact", !block4.includes("AKIAIOSFODNN7EXAMPLE") && block4.includes("[SECRET:"), block4)
await stop(fiber)

// --- Bloque: funciones puras ----------------------------------------------------

console.log("bloque")
const short = createPlan({ goal: "Corto", steps: [{ title: "Uno" }, { title: "Dos", dependsOn: [1] }] }, 1000)
const shortLines = reciteBlock(short).split("\n")
check("plan corto: cabecera y todos los pasos", shortLines.length === 3 && shortLines[0] === "[apex · plan v1] Goal: Corto", shortLines)

let long = createPlan({ goal: "Largo", steps: Array.from({ length: 25 }, (_, i) => ({ title: `Paso ${i + 1}` })) }, 1000)
for (let id = 1; id <= 9; id++) long = patchStep(long, id, { status: "delivered" }, 1000 + id)
const longLines = reciteBlock(long).split("\n")
check("plan largo: ≤ 10 líneas exactas", longLines.length === RECITE_MAX_LINES, longLines.length)
check("plan largo: terminados en una línea", longLines[1] === "✓ done: 1, 2, 3, 4, 5, 6, 7, 8, 9", longLines[1])
check("plan largo: resto de abiertos resumido", longLines.at(-1) === "… 9 more open", longLines.at(-1))

// --- Cambio 5 (2.1): deriva, dueños, preguntas y procesos ------------------------

const lastSynthetic = () => String(synthetic.at(-1)?.text ?? "")

console.log("deriva A y B")
reset()
fiber = await start({ reminderEvery: 2 })
sessions.ses_d = {}
await call(
  "apex_plan_set",
  { goal: "Deriva", steps: [{ title: "Migrar el esquema de usuarios", specialist: "fixer" }, { title: "Revisar la API", specialist: "oracle" }] },
  "ses_d",
)
synthetic.length = 0
// A mapeable: sin marca, un único paso pendiente con ese especialista y palabra del título → se liga y se dice
await delegate("ses_d", "Migrar el esquema de usuarios en la base", "fixer")
check("A mapeable: se liga al paso único", planOf("ses_d").steps[0].status === "in-progress", planOf("ses_d").steps)
await userTurn(ctx, "ses_d")
check("A mapeable: la liga se avisa con el siguiente turno, sin despertar", synthetic.length === 1 && lastSynthetic().includes("linked to step 1") && synthetic[0].resume === false, synthetic)
// A no mapeable: sin candidato → aviso, el plan no cambia
const statusesBefore = planOf("ses_d").steps.map((s: { status: string }) => s.status).join(",")
await delegate("ses_d", "mirar los logs del servidor", "explore")
check("A no mapeable: el plan no cambia", planOf("ses_d").steps.map((s: { status: string }) => s.status).join(",") === statusesBefore)
await userTurn(ctx, "ses_d")
check("A no mapeable: aviso con el siguiente turno", lastSynthetic().includes('called with no "[step N]"'), lastSynthetic())
// Cuenta de delegaciones: #1 ligada, #2 sin candidato (aviso B a 2), #4 (retroceso), #8.
// Ya se entregó el aviso A de #2 junto con el B de #2: se comprueba en ese mismo envío.
check("B: a la 2.ª delegación, aviso de actualizar el plan junto al de A", lastSynthetic().includes("2 subagent calls since the last plan update") && lastSynthetic().includes('called with no "[step N]"'), lastSynthetic())
await delegate("ses_d", "mirar los logs de nuevo", "explore")
await delegate("ses_d", "mirar los logs otra vez", "explore")
await userTurn(ctx, "ses_d")
check("B: la 4.ª con retroceso, aviso de nuevo", lastSynthetic().includes("4 subagent calls since"), lastSynthetic())
for (let i = 0; i < 3; i++) await delegate("ses_d", `mirar otra vez ${i}`, "explore")
await userTurn(ctx, "ses_d")
check("B: entre la 5.ª y la 7.ª no avisa de nuevo", !lastSynthetic().includes("subagent calls since"), lastSynthetic())
await delegate("ses_d", "mirar la 8.ª", "explore")
await userTurn(ctx, "ses_d")
check("B: la 8.ª avisa (siguiente escalón)", lastSynthetic().includes("8 subagent calls since"), lastSynthetic())
await call("apex_plan_update", { set: [{ id: 2, note: "revisada" }] }, "ses_d")
await delegate("ses_d", "mirar tras actualizar", "explore")
await userTurn(ctx, "ses_d")
check("B: tras actualizar el plan la cuenta vuelve a empezar (1, sin aviso)", !lastSynthetic().includes("subagent calls since"), lastSynthetic())

console.log("persona y dueños")
// Mensaje de la persona con un paso en curso viejo: el aviso viaja con este turno
const current = planOf("ses_d")
commitRecord("ses_d", (record: Record<string, unknown>) => ({
  ...record,
  plan: { ...current, steps: current.steps.map((s: { id: number }) => (s.id === 1 ? { ...s, status: "in-progress", updatedAt: Date.now() - 31 * 60_000 } : s)) },
}))
synthetic.length = 0
await fire(hooks.prompt, { sessionID: "ses_d", metadata: {} })
await Bun.sleep(30) // userTurn se lanza sin esperar (como en core/notes.ts)
check("persona: el paso viejo viaja con su mensaje", lastSynthetic().includes("in progress for 30+ min") && synthetic.length === 1, synthetic)
// Estado real de la hija
sessions.ses_dc = { parentID: "ses_d", agent: "fixer" }
messages.ses_dc = [{ type: "user", payload: { text: "Migrar el esquema de usuarios en la base" } }]
await offer("session.execution.started", { sessionID: "ses_dc" })
const owner1 = liveView(planOf("ses_d"), "ses_d").steps[0]
check("dueño: subagente generando (estado real de la hija)", owner1.owner === "subagent" && owner1.ownerState === "generating", owner1)
check("cabecera: lo que espera", liveView(planOf("ses_d"), "ses_d").header === "waiting: fixer (step 1)", liveView(planOf("ses_d"), "ses_d").header)
await fire(hooks["experimental.idle"], { sessionID: "ses_dc", background: [] })
check("dueño: hija ociosa al terminar su turno", liveView(planOf("ses_d"), "ses_d").steps[0].ownerState === "idle")

console.log("pregunta a la persona")
synthetic.length = 0
await fire(toolHooks["execute.before"], { tool: "question", sessionID: "ses_d", input: { questions: [{ question: "¿Revisamos el paso 2 ahora?" }] } })
const asked = planOf("ses_d").steps[1]
check("pregunta: el paso nombrado queda bloqueado por la persona", asked.status === "blocked" && asked.question === "¿Revisamos el paso 2 ahora?", asked)
check("pregunta: la cabecera la pone en espera de ti", liveView(planOf("ses_d"), "ses_d").header.startsWith("waiting: you (1)"))
await fire(toolHooks["execute.after"], { tool: "question", sessionID: "ses_d", agent: "build", status: "completed", input: {} })
const answered = planOf("ses_d").steps[1]
check("respuesta: vuelve a en curso y pierde la pregunta", answered.status === "in-progress" && answered.question === undefined && answered.blockedMs !== undefined, answered)

console.log("procesos de fondo")
// Un shell de la hija que deja un proceso vivo: se registra en la raíz y se avisa al cerrar el paso
await fire(toolHooks["execute.before"], { tool: "shell", sessionID: "ses_dc", input: { command: "sleep 47" } })
const sleeper = Bun.spawn(["sleep", "47"], { stdio: ["ignore", "ignore", "ignore"] })
await Bun.sleep(30)
await fire(toolHooks["execute.after"], { tool: "shell", sessionID: "ses_dc", agent: "fixer", status: "completed", input: { command: "sleep 47" } })
check("proceso: el de la hija queda registrado en la raíz", ownedPIDs("ses_d").has(sleeper.pid), [...ownedPIDs("ses_d")])
const procView = liveView(planOf("ses_d"), "ses_d").processes
check("proceso: la vista lo lista con su paso", procView.some((p: { pid: number; stepID?: number }) => p.pid === sleeper.pid && p.stepID === 1), procView)
prompts.length = 0
await offer("session.execution.succeeded", { sessionID: "ses_dc" })
check("proceso: al cerrar el paso con el proceso vivo, ninguna burbuja (aviso automático)", !prompts.some((p) => String(p.text).includes("still running")), prompts)
sleeper.kill()
await Bun.sleep(30)
check("proceso: muerto, sale de la vista", !ownedPIDs("ses_d").has(sleeper.pid))
await stop(fiber)

console.log("C: recordatorio sin delegar")
reset()
fiber = await start({ reminderEvery: 2 })
sessions.ses_c = {}
await call("apex_plan_set", { goal: "Sin delegar", steps: [{ title: "Uno" }, { title: "Dos" }] }, "ses_c")
synthetic.length = 0
await fire(hooks["experimental.idle"], { sessionID: "ses_c", background: [] })
await userTurn(ctx, "ses_c")
check("C: un turno no basta", !lastSynthetic().includes("no subagent delegated yet"))
await fire(hooks["experimental.idle"], { sessionID: "ses_c", background: [] })
await userTurn(ctx, "ses_c")
check("C: cada N turnos sin delegar, recordatorio con el siguiente turno", lastSynthetic().includes("no subagent delegated yet") && synthetic.every((s) => s.resume === false), synthetic)
synthetic.length = 0
await fire(hooks["experimental.idle"], { sessionID: "ses_c", background: [] })
await userTurn(ctx, "ses_c")
check("C: nunca despierta al modelo (sin resume)", synthetic.length === 0 || synthetic.every((s) => s.resume === false), synthetic)
await stop(fiber)

// --- 2.5.2 recording wiring: plan-tracking.ts and plan-env.ts → the attempt ledger ------------------------------

console.log("2.5.2 recording wiring")
{
  const { AttemptTracker } = await import(`${APEX}/core/metrics-attempts.ts`)
  const { readLedger: readRows, mergeAttempts: mergeRows } = await import(`${APEX}/core/metrics-ledger.ts`)
  const TRACKER_CELL = Symbol.for("apex.metrics.attempts.v2")
  const bag = globalThis as any
  const savedTracker = bag[TRACKER_CELL]
  const WIRE = join(TMP, "ledger-wiring")
  const MINUTE = 60_000
  let skew = 0
  reset()
  fiber = await start({})
  // A tracker on its own folder with a clock the test moves (the plugin calls sharedTracker() on every event).
  const tracker = new AttemptTracker(WIRE, process.pid, () => Date.now() + skew, () => false)
  bag[TRACKER_CELL] = tracker
  const rowsOf = (t: string): any[] => readRows(WIRE).filter((row: any) => row.t === t)
  const viewOfChild = (child: string): any => mergeRows(readRows(WIRE)).find((view: any) => view.child === child)
  const PREFIX = "You are a subagent spawned by another session."
  const startChild = async (child: string, agent: string, prompt: string) => {
    sessions[child] = { parentID: "ses_w", agent }
    messages[child] = [{ type: "user", text: `${PREFIX}\n${prompt}` }]
    await offer("session.execution.started", { sessionID: child })
  }
  const report = (child: string, text: string) => ({ sessionID: "ses_w", item: { type: "synthetic", payload: { text, metadata: { source: "subagent", childID: child, state: "completed" } } } })
  sessions.ses_w = {}
  await call(
    "apex_plan_set",
    {
      goal: "Wiring",
      steps: [
        { title: "Leer configuración", specialist: "explore" },
        { title: "Migrar esquema", specialist: "fixer" },
        { title: "Revisar migración", specialist: "oracle" },
        { title: "Publicar versión", specialist: "git-ops" },
      ],
    },
    "ses_w",
  )
  // Two unmarked native delegations in one turn, each mapped to its step.
  const e1: any = { tool: "subagent", sessionID: "ses_w", id: "call_w1", input: { prompt: "leer la configuración del proyecto", agent: "explore", model: "p/m#high", description: "d" } }
  const e2: any = { tool: "subagent", sessionID: "ses_w", id: "call_w2", input: { prompt: "migrar el esquema de la base", agent: "fixer", description: "d" } }
  await fire(toolHooks["execute.before"], e1)
  await fire(toolHooks["execute.before"], e2)
  check("unmarked native delegation: the mark of its mapped step is written into the prompt", String(e1.input.prompt).startsWith("[step 1]\n") && String(e2.input.prompt).startsWith("[step 2]\n"), [e1.input.prompt, e2.input.prompt])
  const open1 = rowsOf("open").find((row) => row.stepID === 1)
  check("open row: plan generation, requested role and requested model", open1?.planGen === planOf("ses_w").createdAt && open1?.role === "explore" && open1?.requestedModel === "p/m#high", open1)
  // The second child starts first: each must still land on its own step.
  await startChild("ses_w2", "fixer", String(e2.input.prompt))
  await startChild("ses_w1", "explore", String(e1.input.prompt))
  check("two unmarked native delegations: each child on its own step", planOf("ses_w").steps[0].childSessionID === "ses_w1" && planOf("ses_w").steps[1].childSessionID === "ses_w2", planOf("ses_w").steps.map((s: any) => s.childSessionID))
  skew += 2 * MINUTE
  await offer("session.execution.succeeded", { sessionID: "ses_w1" })
  await offer("session.execution.succeeded", { sessionID: "ses_w2" })
  skew += 3 * MINUTE
  await offer("session.inbox.enqueued", report("ses_w1", "done"))
  await offer("session.inbox.enqueued", report("ses_w2", "done"))
  check("…and both are delivered by their reports", planOf("ses_w").steps[0].status === "delivered" && planOf("ses_w").steps[1].status === "delivered", planOf("ses_w").steps.map((s: any) => s.status))
  check("memberMin ends at the first report, not at the run's end", rowsOf("close").find((row) => row.attemptID === viewOfChild("ses_w1")?.attemptID)?.memberMin === 5, rowsOf("close"))

  // An unmarked delegation whose child starts after 60 s still links (by the mark written in); with no report, the run's end ends memberMin.
  setReportGraceMs(80)
  const e4: any = { tool: "subagent", sessionID: "ses_w", id: "call_w4", input: { prompt: "publicar la versión nueva", agent: "git-ops", description: "d" } }
  await fire(toolHooks["execute.before"], e4)
  skew += 61_000
  await startChild("ses_w4", "git-ops", String(e4.input.prompt))
  check("unmarked delegation whose child starts after 60 s still links", planOf("ses_w").steps[3].childSessionID === "ses_w4", planOf("ses_w").steps[3])
  skew += 3 * MINUTE
  await offer("session.execution.succeeded", { sessionID: "ses_w4" })
  skew += 10 * MINUTE
  await Bun.sleep(200)
  check("…it is delivered with no report, by the fallback", planOf("ses_w").steps[3].status === "delivered", planOf("ses_w").steps[3])
  check("memberMin with no report ends at the run's end (ended), not at the close", rowsOf("close").find((row) => row.attemptID === viewOfChild("ses_w4")?.attemptID)?.memberMin === 3, rowsOf("close"))
  setReportGraceMs(10 * 60_000)

  // A review: only the reporting child's own session is resolved, and the verdict reaches the reviewed attempt.
  await delegate("ses_w", "[step 3] class=review reviews=2 — revisar la migración", "oracle")
  await startChild("ses_wo", "oracle", "[step 3] class=review reviews=2 — revisar la migración")
  await offer("session.inbox.enqueued", report("ses_wo", "Checked ses_w2's diff.\nVERDICT: no-go\nBLOCKERS: 1"))
  const reviewer = viewOfChild("ses_wo")
  const reviewed = viewOfChild("ses_w2")
  check("verdict: kept on the reporting reviewer's attempt", reviewer?.verdicts?.map((item: any) => item.verdict).join() === "no-go", reviewer)
  check("verdict: written on the reviewed attempt (reviews=2), by the reviewer", reviewed?.reviews?.length === 1 && reviewed.reviews[0].by === reviewer?.attemptID && reviewed.reviews[0].verdict === "no-go", reviewed)
  await offer("session.inbox.enqueued", report("ses_wo", "ses_w1 looks fine.\nNEEDS\nkind: user\nquestion: ¿sigo?"))
  check("NEEDS: blocks the reporter's step, not the step of a session quoted in the body", planOf("ses_w").steps[2].status === "blocked" && planOf("ses_w").steps[0].status === "delivered", planOf("ses_w").steps.map((s: any) => s.status))

  // Corrections carry the phase of the step they came on.
  await fire(toolHooks["execute.before"], { tool: "subagent", sessionID: "ses_w", input: { prompt: "corrige esto", agent: "explore", sessionID: "ses_w1" } })
  await fire(toolHooks["execute.before"], { tool: "subagent", sessionID: "ses_w", input: { prompt: "y esto", agent: "explore", sessionID: "ses_w1" } })
  check("correction rows: delivered, then running", rowsOf("correction").map((row) => row.phase).join() === "delivered,running", rowsOf("correction"))

  // A delegation whose call ends in error has no child: nothing is left waiting.
  await fire(toolHooks["execute.before"], { tool: "subagent", sessionID: "ses_w", id: "call_wx", input: { prompt: "[step 1] otra vez", agent: "explore" } })
  const dropped = rowsOf("open").pop()
  await fire(toolHooks["execute.after"], { tool: "subagent", sessionID: "ses_w", agent: "build", id: "call_wx", status: "error", input: {}, error: new Error("denied") })
  const droppedClose = rowsOf("close").find((row) => row.attemptID === dropped?.attemptID)
  check("a subagent call that ends in error: its attempt is closed and nothing waits", tracker.pending("ses_w") === false && droppedClose?.outcome === "interrupted", droppedClose)
  await stop(fiber)
  bag[TRACKER_CELL] = savedTracker
}
console.log(`\n${passed} ✓  ${failed} ✗`)
if (failed > 0) process.exit(1)
