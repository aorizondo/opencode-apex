/**
 * Módulo agentRequest: agents.<x>.request (headers/body) llega a la petición del modelo.
 * Ejecutar: bun test/agent-request.test.ts
 */

import { Effect } from "effect"
import type { Scope } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { register, mergeBody, headersToAdd, bodyForModel } = await import(`${APEX}/agent-request.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

console.log("\n1. Funciones puras")
check("mergeBody fusiona objetos por clave", JSON.stringify(mergeBody({ a: 1, m: { x: 1, y: 2 } }, { m: { y: 3 }, b: 2 })) === JSON.stringify({ a: 1, m: { x: 1, y: 3 }, b: 2 }))
check("mergeBody: lo que no es objeto sustituye", JSON.stringify(mergeBody({ list: [1, 2], v: { a: 1 } }, { list: [3], v: 5 })) === JSON.stringify({ list: [3], v: 5 }))
check("headersToAdd respeta las de la sesión (sin mayúsculas)", JSON.stringify(headersToAdd({ "x-opencode-session-id": "s" }, { "X-OpenCode-Session-Id": "mine", "x-team": "qa" })) === JSON.stringify({ "x-team": "qa" }))
check("bodyForModel quita temperature/top_p sin temperatura", JSON.stringify(bodyForModel({ temperature: 0.1, top_p: 0.9, metadata: { a: 1 } }, false)) === JSON.stringify({ metadata: { a: 1 } }))
check("…y los deja si la admite o no se sabe", Object.keys(bodyForModel({ temperature: 0.1 }, true)).length === 1 && Object.keys(bodyForModel({ temperature: 0.1 }, undefined)).length === 1)

console.log("\n2. Hooks con un ctx simulado")
const agents: Record<string, unknown> = {
  tuned: { request: { settings: {}, headers: { "x-agent": "tuned", "x-opencode-session-id": "hijack" }, body: { temperature: 0.2, metadata: { team: "qa" } } } },
  plain: { request: { settings: {}, headers: {}, body: {} } },
}
const models = [
  { providerID: "p", id: "warm", capabilities: { temperature: true } },
  { providerID: "p", id: "cold", capabilities: { temperature: false } },
]
const hooks = new Map<string, (event: any) => Effect.Effect<void>>()
let modelLists = 0
const ctx: any = {
  agent: { get: ({ agentID }: { agentID: string }) => (agents[agentID] ? Effect.succeed({ data: agents[agentID] }) : Effect.fail(new Error("no agent"))) },
  model: { list: () => Effect.sync(() => (modelLists++, { data: models })) },
  session: { hook: (name: string, fn: any) => Effect.sync(() => void hooks.set(name, fn)) },
}
await Effect.runPromise(Effect.scoped(register(ctx) as Effect.Effect<void, never, Scope.Scope>))
check("registra model.request y http.request", hooks.has("model.request") && hooks.has("http.request"))

const modelEvent = (agent: string) => ({ agent, kind: "primary", model: { providerID: "p", id: "warm" }, headers: { "x-opencode-session-id": "ses_1" } as Record<string, string> })
const m1 = modelEvent("tuned")
await Effect.runPromise(hooks.get("model.request")!(m1))
check("añade las cabeceras del agente", m1.headers["x-agent"] === "tuned", m1.headers)
check("no pisa la cabecera de sesión", m1.headers["x-opencode-session-id"] === "ses_1", m1.headers)
const m2 = modelEvent("plain")
await Effect.runPromise(hooks.get("model.request")!(m2))
check("agente sin request: no toca nada", Object.keys(m2.headers).length === 1)
const m3 = modelEvent("ghost")
await Effect.runPromise(hooks.get("model.request")!(m3))
check("agente desconocido: no falla", Object.keys(m3.headers).length === 1)

const httpEvent = (agent: string, model: string, body: unknown, type = "application/json") => ({
  agent,
  kind: "primary",
  model: { providerID: "p", id: model },
  request: new Request("http://x/v1/chat/completions", { method: "POST", headers: { "content-type": type }, body: typeof body === "string" ? body : JSON.stringify(body) }),
})
const sent = async (event: any) => {
  await Effect.runPromise(hooks.get("http.request")!(event))
  return event.request.headers.get("content-type")?.includes("json") ? await event.request.json() : await event.request.text()
}
const warm = await sent(httpEvent("tuned", "warm", { model: "warm", stream: true, metadata: { trace: "t" } }))
check("body fusionado sobre el JSON", warm.temperature === 0.2 && warm.stream === true && warm.metadata?.team === "qa" && warm.metadata?.trace === "t", warm)
const cold = await sent(httpEvent("tuned", "cold", { model: "cold", stream: true }))
check("modelo sin temperatura: sin temperature, con el resto", cold.temperature === undefined && cold.metadata?.team === "qa", cold)
const text = await sent(httpEvent("tuned", "warm", "raw text", "text/plain"))
check("cuerpo no JSON: intacto", text === "raw text", text)
const plain = await sent(httpEvent("plain", "warm", { model: "warm" }))
check("agente sin body: intacto", JSON.stringify(plain) === JSON.stringify({ model: "warm" }), plain)
const lists = modelLists
await sent(httpEvent("tuned", "warm", { model: "warm" }))
check("el catálogo de modelos se cachea", modelLists === lists, { before: lists, after: modelLists })

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
