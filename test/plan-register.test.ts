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
const { register, reciteBlock, createPlan, patchStep, planFromRecord, RECITE_MAX_LINES } = await import(`${APEX}/plan.ts`)
const { readRecord } = await import(`${APEX}/core/registry.ts`)
const { flushIdle } = await import(`${APEX}/core/notes.ts`)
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
check("nota al cerrar (closeCheck por defecto)", hooks["experimental.idle"]?.length === 1)
check("recite por defecto off: sin hook context", hooks.context === undefined)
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
messages.ses_child1 = [{ type: "user", payload: { text: "[step 1] leer la configuración" } }]
await offer("session.execution.started", { sessionID: "ses_child1" })
check("execution.started enlaza la hija al paso", planOf("ses_root").steps[0].childSessionID === "ses_child1")
await offer("session.execution.succeeded", { sessionID: "ses_child1" })
check("execution.succeeded → entregado", planOf("ses_root").steps[0].status === "delivered")

await delegate("ses_root", "[step 2] migrar el esquema", "fixer")
sessions.ses_child2 = { parentID: "ses_root", agent: "fixer" }
messages.ses_child2 = [{ type: "user", payload: { text: "[step 2] migrar el esquema" } }]
await offer("session.execution.started", { sessionID: "ses_child2" })
await offer("session.inbox.enqueued", { item: { payload: { text: "ses_child2 informe\nNEEDS\nkind: user\nquestion: ¿borro la tabla vieja?" } } })
check("NEEDS del informe → bloqueado con su tipo", planOf("ses_root").steps[1].status === "blocked" && planOf("ses_root").steps[1].note === "user", planOf("ses_root").steps[1])

await delegate("ses_root", "[step 3] verificar", "explore")
sessions.ses_child3 = { parentID: "ses_root", agent: "explore" }
messages.ses_child3 = [{ type: "user", payload: { text: "[step 3] verificar" } }]
await offer("session.execution.started", { sessionID: "ses_child3" })
await offer("session.execution.failed", { sessionID: "ses_child3", error: { type: "provider" } })
check("execution.failed → fallido con el tipo", planOf("ses_root").steps[2].status === "failed" && planOf("ses_root").steps[2].note === "provider")

await delegate("ses_root", "sin marca de paso", "explore")
check("delegación sin [step N] no cambia nada", planOf("ses_root").steps.map((s: { status: string }) => s.status).join(",") === "delivered,blocked,failed")
await stop(fiber)

// --- Nota al cerrar: core/notes.ts ---------------------------------------------

console.log("nota al cerrar")
reset()
fiber = await start({})
sessions.ses_idle = {}
await call("apex_plan_set", { goal: "Revisar", steps: [{ title: "Uno" }, { title: "Dos" }] }, "ses_idle")
prompts.length = 0
synthetic.length = 0
await fire(hooks["experimental.idle"], { sessionID: "ses_idle", background: [] })
check("idle: aviso oculto a la persona", prompts.length === 1 && String(prompts[0].text).includes("unfinished steps: 1, 2"), prompts)
check("idle: la nota espera en core/notes.ts (sin despertar)", synthetic.length === 0, synthetic)
await flushIdle("ses_idle")
check("idle: una sola nota con resume al vaciar la cola", synthetic.length === 1 && synthetic[0].resume === true && synthetic[0].description === "apex · plan: unfinished steps", synthetic)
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

console.log(`\n${passed} ✓  ${failed} ✗`)
if (failed > 0) process.exit(1)
