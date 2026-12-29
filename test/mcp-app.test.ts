/**
 * Vista del plan como MCP App en el servidor MCP `apex` (mcp/apex-events.ts + mcp/plan-app.ts), por stdio,
 * contra un servidor de OpenCode falso que responde `apex-ui/plan.view`. Cubre: initialize con resources,
 * tools/list con `_meta.ui`, resources/read (mime, CSP, HTML sin URLs externas), plan_view con la sesión del
 * cliente y con el argumento de respaldo, texto para clientes sin MCP Apps, errores, Basic auth sin imprimir
 * el password, y que events/list sigue igual. Y las vistas: plan_refresh con `views` (filas compactas y geometría
 * del Gantt desde apex-ui/plan.gantt), el error del Gantt sin tumbar la lista, y que plan_view no cambia.
 * Ejecutar: bun test/mcp-app.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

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

const PASSWORD = "pw-plan-app-test-only"
const DIR = "/proj/plan"
const MAIN = "ses_main"

const PLAN = {
  version: 3,
  goal: "Ship the plan view",
  header: "waiting: you (1)",
  processes: [],
  markdown: "[apex · plan v3] Goal: Ship the plan view\n✓ 1 Write the spec\n▶ 2 Build the view",
  progress: { done: 1, total: 2, current: { id: 2, title: "Build the view" } },
  steps: [
    { id: 1, title: "Write the spec", status: "delivered", depth: 0, owner: "build", markdown: "must-not-be-here" },
    { id: 2, title: "Build the view", status: "in-progress", depth: 0, owner: "build" },
  ],
  createdAt: 1000,
  elapsedMs: 5000,
  now: 6000,
}

// Layout que devuelve apex-ui/plan.gantt (core/plan-gantt.ts): un paso entregado y otro en curso con espera aproximada.
const GANTT = {
  rootID: "ses_root",
  t0: 1000,
  t1: 6000,
  ticks: [
    { t: 1000, label: "+0s" },
    { t: 6000, label: "+5s" },
  ],
  rows: [
    { stepID: 1, label: "#1 Write the spec", status: "delivered", depth: 0, start: 1000, end: 3000, blocked: [] },
    { stepID: 2, label: "#2 Build the view", status: "in-progress", depth: 0, start: 3000, blocked: [[4000, 6000]], blockedApprox: true, blockedApproxIndex: 0 },
  ],
}

// Respuestas del workbench (core/usage-query.ts, core/usage-failures.ts, core/wb-maint-rpc.ts).
const WB_SUMMARY = {
  window: { days: 14, since: 0, until: 1 },
  freshness: { watermark: 1, lagMs: 0 },
  totals: { steps: 61, sessions: 5, tokens: 1234, costUSD: 0.5, toolCalls: 40, toolErrors: 3 },
}
const WB_MODELS = {
  rows: [
    { model: "m-small", variant: "v1", steps: 10, attempts: 10, firstTry: { k: 9, n: 10, lo: 0.6, hi: 0.99 }, stepMs: { p50: 1000, p95: 2000 }, wallMin: { p50: 1 }, tokens: { avg: 10, total: 100 }, costUSD: 0.1 },
    { model: "m-big", variant: "", steps: 51, attempts: 52, firstTry: { k: 50, n: 51, lo: 0.9, hi: 1 }, stepMs: { p50: 3000, p95: 9000 }, wallMin: { p50: 2 }, tokens: { avg: 20, total: 1000 }, costUSD: 0.4 },
  ],
}
const WB_TOOLS = {
  rows: [
    { tool: "read", calls: 20, errors: 1, policy: 0, errorRate: 0.05, ms: { p50: 5, p95: 9, total: 100 }, classes: { env: 1 } },
    { tool: "bash", calls: 30, errors: 2, policy: 0, errorRate: 0.06, ms: { p50: 50, p95: 90, total: 900 }, classes: { "tool-misuse": 2 } },
  ],
}
const WB_FAILURES = {
  by: "tool",
  days: 14,
  from: 0,
  to: 1,
  calls: 40,
  failures: 3,
  policy: 1,
  aborted: 0,
  clusters: [{ key: "bash", cls: "tool-misuse", n: 2, agents: ["build"], tools: ["bash"], sample: { sessionID: "ses_x", at: 1, msg60: "exit 2: command not found" } }],
  ms: 1,
}
const WB_STUCK = {
  mode: "shadow",
  at: 1,
  sessions: [{ sessionID: "ses_s1", rootID: "ses_r", agent: "build", signal: "silent", sinceMs: 120000, rung: 1, next: "nudge", auto: false, wouldAct: true }],
}
// "on": todo responde; "off": workbench.enabled apagado; "tools-broken": usage.tools falla; "down": HTTP 500.
const wb = { mode: "on" as "on" | "off" | "tools-broken" | "down" }

// --- OpenCode falso: los RPC apex-ui/plan.view, plan.gantt y el workbench --------
const seen: Array<{ path: string; directory: string | null; auth: string | null; body: any }> = []
const opencode = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url)
    const body: any = req.method === "POST" ? await req.json().catch(() => null) : null
    seen.push({ path: url.pathname, directory: url.searchParams.get("location[directory]"), auth: req.headers.get("authorization"), body })
    const sessionID = body?.input?.sessionID
    if (url.pathname.startsWith("/api/rpc/apex-ui/usage.") || url.pathname === "/api/rpc/apex-ui/maint.stuck") {
      if (wb.mode === "down") return new Response("boom", { status: 500 })
      if (wb.mode === "off") return Response.json({ output: { error: "workbench is off: set workbench.enabled to true", code: "disabled" } })
      if (url.pathname === "/api/rpc/apex-ui/usage.summary") return Response.json({ output: WB_SUMMARY })
      if (url.pathname === "/api/rpc/apex-ui/usage.models") return Response.json({ output: WB_MODELS })
      if (url.pathname === "/api/rpc/apex-ui/usage.tools")
        return wb.mode === "tools-broken" ? Response.json({ output: { error: "usage store failed", code: "internal" } }) : Response.json({ output: WB_TOOLS })
      if (url.pathname === "/api/rpc/apex-ui/usage.failures") return Response.json({ output: WB_FAILURES })
      return Response.json({ output: WB_STUCK })
    }
    if (url.pathname === "/api/rpc/apex-ui/plan.gantt") {
      if (sessionID === "ses_gantt_err") return new Response("boom", { status: 500 })
      if (sessionID === "ses_none") return Response.json({ output: { error: "this session has no plan", code: "no-plan" } })
      return Response.json({ output: GANTT })
    }
    if (url.pathname !== "/api/rpc/apex-ui/plan.view") return new Response("not found", { status: 404 })
    if (sessionID === "ses_500") return new Response("boom", { status: 500 })
    if (sessionID === "ses_none") return Response.json({ output: { rootID: "ses_none", plan: null } })
    return Response.json({ output: { rootID: "ses_root", plan: PLAN } })
  },
})

// --- El servidor MCP por stdio -----------------------------------------------
const home = mkdtempSync(join(tmpdir(), "apex-plan-app-"))
const child = Bun.spawn([process.execPath, join(APEX, "mcp", "apex-events.ts")], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "pipe",
  env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCODE_"))),
    BUN_BE_BUN: "1",
    APEX_DIRECTORY: DIR,
    APEX_HOME: home,
    APEX_SERVER_URL: `http://127.0.0.1:${opencode.port}`,
    APEX_SERVER_PASSWORD_ENV: "APEX_PLAN_APP_TEST_PASSWORD",
    APEX_PLAN_APP_TEST_PASSWORD: PASSWORD,
  },
})

const messages: Array<Record<string, any>> = []
const responses = new Map<number, Record<string, any>>()
const stderr: string[] = []
;(async () => {
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line)
      messages.push(message)
      if (message.id !== undefined) responses.set(message.id, message)
    }
  }
})()
;(async () => {
  const reader = child.stderr.getReader()
  const decoder = new TextDecoder()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    stderr.push(decoder.decode(value))
  }
})()

async function until(predicate: () => boolean, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return false
}

let nextId = 1
async function call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const id = nextId++
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
  child.stdin.flush()
  if (!(await until(() => responses.has(id)))) return { timeout: true }
  return responses.get(id)!
}
const callTool = (name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) =>
  call("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) })
const viaMain = { "ai.opencode/sessionID": MAIN }

async function main() {
  console.log("\n1. initialize: tools y resources, la extensión Events sigue")
  {
    const r = await call("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })
    check("capabilities.resources", r.result?.capabilities?.resources !== undefined, r)
    check("capabilities.tools", r.result?.capabilities?.tools !== undefined)
    check("extensión Events", r.result?.capabilities?.extensions?.["io.modelcontextprotocol/events"] !== undefined)
    check("serverInfo apex", r.result?.serverInfo?.name === "apex")
  }

  console.log("\n1b. server/discover (era moderna, el saludo de OpenCode 2.6.5): mismas capacidades")
  {
    const r = await call("server/discover", {})
    check("discover: capabilities.tools", r.result?.capabilities?.tools !== undefined, r)
    check("discover: capabilities.resources", r.result?.capabilities?.resources !== undefined)
    check("discover: extensión Events", r.result?.capabilities?.extensions?.["io.modelcontextprotocol/events"] !== undefined)
    check("discover: 2026-07-28", Array.isArray(r.result?.supportedVersions) && r.result.supportedVersions.includes("2026-07-28"))
    // 2026-07-28: sin resultType el SDK de OpenCode rechaza el resultado y el servidor queda "failed".
    for (const [method, args] of [["server/discover", {}], ["tools/list", {}], ["resources/list", {}], ["resources/read", { uri: "ui://apex/plan" }]] as const) {
      const listed = await call(method, args)
      check(`${method}: resultType complete`, listed.result?.resultType === "complete", listed)
      check(`${method}: ttlMs + cacheScope`, Number.isInteger(listed.result?.ttlMs) && ["public", "private"].includes(listed.result?.cacheScope), listed)
    }
    const templates = await call("resources/templates/list", {})
    check("resources/templates/list vacío", Array.isArray(templates.result?.resourceTemplates) && templates.result.resourceTemplates.length === 0, templates)
  }

  console.log("\n2. tools/list: plan_view para modelo y vista, plan_refresh solo para la vista")
  {
    const tools: Array<Record<string, any>> = (await call("tools/list")).result?.tools ?? []
    const view = tools.find((t) => t.name === "plan_view")
    const refresh = tools.find((t) => t.name === "plan_refresh")
    check("plan_view anunciada", view !== undefined, tools.map((t) => t.name))
    check("plan_refresh anunciada", refresh !== undefined)
    check("plan_view: resourceUri ui://apex/plan, model y app", JSON.stringify(view?._meta?.ui) === JSON.stringify({ resourceUri: "ui://apex/plan", visibility: ["model", "app"] }), view?._meta)
    check("plan_refresh: visibility solo app", JSON.stringify(refresh?._meta?.ui?.visibility) === '["app"]' && refresh?._meta?.ui?.resourceUri === "ui://apex/plan", refresh?._meta)
    check("ambas con inputSchema de objeto", view?.inputSchema?.type === "object" && refresh?.inputSchema?.type === "object")
    check("plan_refresh: argumento views booleano; plan_view sin él", refresh?.inputSchema?.properties?.views?.type === "boolean" && view?.inputSchema?.properties?.views === undefined)
  }

  console.log("\n3. resources/list y resources/read: la vista")
  {
    const list = await call("resources/list")
    const res = list.result?.resources?.[0]
    check("resources/list: ui://apex/plan con mime", res?.uri === "ui://apex/plan" && res?.mimeType === "text/html;profile=mcp-app", list)
    const read = await call("resources/read", { uri: "ui://apex/plan" })
    const part = read.result?.contents?.[0]
    check("resources/read: mime text/html;profile=mcp-app", part?.mimeType === "text/html;profile=mcp-app", part?.mimeType)
    check("resources/read: _meta.ui.csp (sin dominios)", JSON.stringify(part?._meta?.ui?.csp) === JSON.stringify({ connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }), part?._meta)
    const html: string = part?.text ?? ""
    check("HTML autocontenido", html.startsWith("<!doctype html>") && html.includes("</html>"))
    check("sin URLs externas ni recursos enlazados", !/https?:\/\//.test(html) && !/<script[^>]+src=/.test(html) && !/<link/.test(html))
    check("prefers-color-scheme", html.includes("prefers-color-scheme"))
    check("plan: la cabecera tiene la línea de la ruta del detalle", html.includes('id="detail"') && html.includes("Detail file: "))
    // El HTML sale de un template literal: un escape mal puesto ("\n") deja el script sin parsear y la vista en "Loading".
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "")
    const parses = (source: string) => {
      try {
        new Function(source)
        return true
      } catch {
        return false
      }
    }
    check("el script de la vista (tal como se sirve) parsea", scripts.length === 1 && scripts.every(parses), scripts.length)
    for (const token of ["ui/initialize", "ui/notifications/initialized", "ui/notifications/tool-result", "ui/notifications/size-changed", "tools/call", "plan_refresh"]) {
      check(`puente: ${token}`, html.includes(token))
    }
    check("el HTML no pide ni muestra secretos", !/password|secret|token/i.test(html))
    const other = await call("resources/read", { uri: "ui://apex/other" })
    check("otro recurso: no encontrado", other.error?.code === -32002, other)
  }

  console.log("\n4. plan_view con la sesión del cliente (_meta): structuredContent y texto")
  {
    const before = seen.length
    const r = await callTool("plan_view", {}, viaMain)
    const result = r.result ?? {}
    check("sin isError", !result.isError, result)
    check("structuredContent: sessionID y rootID", result.structuredContent?.sessionID === MAIN && result.structuredContent?.rootID === "ses_root", result.structuredContent)
    check("plan con goal, progress y steps", result.structuredContent?.plan?.goal === PLAN.goal && result.structuredContent?.plan?.progress?.done === 1 && result.structuredContent?.plan?.steps?.length === 2)
    check("el Markdown no se duplica en structuredContent", result.structuredContent?.plan?.markdown === undefined && result.structuredContent?.plan?.steps?.[0]?.markdown === "must-not-be-here")
    check("texto: el plan como Markdown", result.content?.[0]?.type === "text" && result.content[0].text === PLAN.markdown, result.content)
    const last = seen[seen.length - 1]!
    check("RPC: apex-ui/plan.view con el directorio", seen.length === before + 1 && last.path === "/api/rpc/apex-ui/plan.view" && last.directory === DIR, last)
    check("RPC: sessionID en el cuerpo", last.body?.input?.sessionID === MAIN, last.body)
    check("RPC: Basic auth con el password de la referencia", last.auth === `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`)
  }

  console.log("\n4b. Vistas: plan_refresh con views (filas compactas y Gantt), plan_view intacto")
  {
    const plain = await callTool("plan_view", {}, viaMain)
    check("plan_view: sin compact ni gantt", plain.result?.structuredContent?.compact === undefined && plain.result?.structuredContent?.gantt === undefined, plain.result?.structuredContent)
    const plainRefresh = await callTool("plan_refresh", {}, viaMain)
    check("plan_refresh sin views: sin compact ni gantt", plainRefresh.result?.structuredContent?.compact === undefined && plainRefresh.result?.structuredContent?.gantt === undefined)
    const before = seen.length
    const r = await callTool("plan_refresh", { views: true }, viaMain)
    const sc = r.result?.structuredContent ?? {}
    check("views: compact con una fila por paso", Array.isArray(sc.compact) && sc.compact.length === 2 && sc.compact[0].text === "1. Write the spec", sc.compact)
    check("views: fila compacta con dueño y estado", sc.compact?.[1]?.icon === "▶" && sc.compact?.[1]?.detail === "build", sc.compact)
    check("views: gantt con filas y altura", Array.isArray(sc.gantt?.rows) && sc.gantt.rows.length === 2 && typeof sc.gantt.height === "number", sc.gantt)
    check("views: barra de run y tramo aproximado de espera", sc.gantt?.rows?.[1]?.bars?.some((b: any) => b.kind === "run") && sc.gantt?.rows?.[1]?.bars?.some((b: any) => b.kind === "blocked" && b.approx === true), sc.gantt?.rows?.[1]?.bars)
    check("views: sin ganttError", sc.ganttError === undefined)
    check("views: el texto sigue siendo el Markdown", r.result?.content?.[0]?.text === PLAN.markdown)
    const ganttCall = seen.slice(before).find((s) => s.path === "/api/rpc/apex-ui/plan.gantt")
    check("views: RPC plan.gantt con la sesión y el directorio", ganttCall?.body?.input?.sessionID === MAIN && ganttCall?.directory === DIR, ganttCall)
    const err = await callTool("plan_refresh", { views: true }, { "ai.opencode/sessionID": "ses_gantt_err" })
    check("gantt caído: la lista sigue y ganttError dice por qué", Array.isArray(err.result?.structuredContent?.compact) && err.result?.structuredContent?.gantt === undefined && /HTTP 500/.test(err.result?.structuredContent?.ganttError ?? ""), err.result?.structuredContent)
    const none = await callTool("plan_refresh", { views: true }, { "ai.opencode/sessionID": "ses_none" })
    check("views sin plan: texto y sin vistas", none.result?.content?.[0]?.text === "No plan for this session." && none.result?.structuredContent?.compact === undefined, none.result)
  }

  console.log("\n5. Respaldo: argumento sessionID cuando el cliente no manda sesión")
  {
    const r = await callTool("plan_view", { sessionID: "ses_args" })
    check("usa el argumento", r.result?.structuredContent?.sessionID === "ses_args" && seen.at(-1)?.body?.input?.sessionID === "ses_args", r.result)
    const both = await callTool("plan_view", { sessionID: "ses_args" }, viaMain)
    check("la sesión del cliente manda sobre el argumento", both.result?.structuredContent?.sessionID === MAIN)
  }

  console.log("\n6. Sin sesión, sin plan, con error del servidor, plan_refresh")
  {
    const before = seen.length
    const none = await callTool("plan_view", {})
    check("sin sesión: isError y sin llamar al servidor", none.result?.isError === true && seen.length === before, none.result)
    const empty = await callTool("plan_view", {}, { "ai.opencode/sessionID": "ses_none" })
    check("sin plan: texto y plan null", empty.result?.content?.[0]?.text === "No plan for this session." && empty.result?.structuredContent?.plan === null, empty.result)
    const broken = await callTool("plan_view", {}, { "ai.opencode/sessionID": "ses_500" })
    check("error del servidor: isError con el código HTTP", broken.result?.isError === true && /HTTP 500/.test(broken.result?.content?.[0]?.text ?? ""), broken.result)
    const refresh = await callTool("plan_refresh", {}, viaMain)
    check("plan_refresh devuelve el plan", refresh.result?.structuredContent?.plan?.goal === PLAN.goal && refresh.result?.structuredContent?.sessionID === MAIN, refresh.result)
    const unknown = await callTool("plan_nope", {}, viaMain)
    check("herramienta desconocida: -32602", unknown.error?.code === -32602, unknown)
  }

  console.log("\n6b. Workbench: workbench_view y workbench_refresh (usage, fallos, atascos)")
  {
    const tools: Array<Record<string, any>> = (await call("tools/list")).result?.tools ?? []
    const wview = tools.find((t) => t.name === "workbench_view")
    const wrefresh = tools.find((t) => t.name === "workbench_refresh")
    check("workbench_view: resourceUri ui://apex/workbench, model y app", JSON.stringify(wview?._meta?.ui) === JSON.stringify({ resourceUri: "ui://apex/workbench", visibility: ["model", "app"] }), wview?._meta)
    check("workbench_refresh: visibility solo app", JSON.stringify(wrefresh?._meta?.ui?.visibility) === '["app"]' && wrefresh?._meta?.ui?.resourceUri === "ui://apex/workbench", wrefresh?._meta)
    check("las herramientas del plan siguen anunciadas", tools.some((t) => t.name === "plan_view") && tools.some((t) => t.name === "plan_refresh"))
    const list = await call("resources/list")
    check("resources/list: ui://apex/workbench con mime", list.result?.resources?.some((r: any) => r.uri === "ui://apex/workbench" && r.mimeType === "text/html;profile=mcp-app"), list)
    const read = await call("resources/read", { uri: "ui://apex/workbench" })
    const part = read.result?.contents?.[0]
    check("workbench: mime y CSP sin dominios", part?.mimeType === "text/html;profile=mcp-app" && JSON.stringify(part?._meta?.ui?.csp) === JSON.stringify({ connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }), part?._meta)
    const html: string = part?.text ?? ""
    check("workbench: HTML autocontenido, sin red", html.startsWith("<!doctype html>") && html.includes("</html>") && !/https?:\/\//.test(html) && !/<script[^>]+src=/.test(html) && !/<link/.test(html))
    const wscripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "")
    const wparses = (source: string) => {
      try {
        new Function(source)
        return true
      } catch {
        return false
      }
    }
    check("workbench: el script parsea", wscripts.length === 1 && wscripts.every(wparses), wscripts.length)
    for (const token of ["ui/initialize", "ui/notifications/tool-result", "workbench_refresh"]) check(`workbench puente: ${token}`, html.includes(token))
    check("workbench: el HTML no pide ni muestra secretos", !/password|secret/i.test(html))

    wb.mode = "on"
    const view = await callTool("workbench_view", {})
    const sc = view.result?.structuredContent ?? {}
    check("workbench: sin isError", !view.result?.isError, view.result)
    check("totales: pasos, sesiones y coste", sc.totals?.steps === 61 && sc.totals?.sessions === 5 && sc.totals?.costUSD === 0.5, sc.totals)
    check("modelos: el de más pasos primero, dos filas", sc.models?.[0]?.model === "m-big" && sc.models?.length === 2, sc.models)
    check("herramientas: la de más llamadas primero", sc.tools?.[0]?.tool === "bash" && sc.tools?.length === 2, sc.tools)
    check("fallos: contadores y el clúster con su muestra de 60 caracteres", sc.failures?.failures === 3 && sc.failures?.calls === 40 && sc.failures?.clusters?.[0]?.sample?.msg60 === "exit 2: command not found", sc.failures)
    check("atascos: modo shadow y una sesión", sc.stuck?.mode === "shadow" && sc.stuck?.sessions?.length === 1 && sc.stuck.sessions[0].agent === "build", sc.stuck)
    check("sin errores de sección", Object.keys(sc.errors ?? {}).length === 0, sc.errors)
    const text: string = view.result?.content?.[0]?.text ?? ""
    check("texto para clientes sin MCP Apps: el resumen", text.startsWith("Workbench, last 14 days") && text.includes("Top tools:") && text.includes("Stuck sessions: 1"), text)
    const models = seen.filter((s) => s.path === "/api/rpc/apex-ui/usage.models").at(-1)
    check("RPC usage.models: 14 días, por modelo y variante, con el directorio", models?.body?.input?.days === 14 && JSON.stringify(models?.body?.input?.by) === '["model","variant"]' && models?.directory === DIR, models)
    check("RPC usage.* sin sesión", seen.filter((s) => s.path.startsWith("/api/rpc/apex-ui/usage.")).every((s) => s.body?.input?.sessionID === undefined))
    const refresh = await callTool("workbench_refresh", {})
    check("workbench_refresh: la misma vista", refresh.result?.structuredContent?.totals?.steps === 61, refresh.result)

    wb.mode = "off"
    const off = await callTool("workbench_view", {})
    check("apagado: sin isError, dice cómo encenderlo", off.result?.isError !== true && off.result?.structuredContent?.disabled === true && /workbench\.enabled/.test(off.result?.content?.[0]?.text ?? ""), off.result)

    wb.mode = "tools-broken"
    const partial = await callTool("workbench_view", {})
    const psc = partial.result?.structuredContent ?? {}
    check("sección caída: las demás siguen y errors dice cuál", psc.totals?.steps === 61 && psc.tools?.length === 0 && psc.errors?.["usage.tools"] === "usage store failed" && partial.result?.isError !== true, psc.errors)

    wb.mode = "down"
    const down = await callTool("workbench_view", {})
    check("todo caído: isError con el motivo", down.result?.isError === true && /Could not read the workbench/.test(down.result?.content?.[0]?.text ?? ""), down.result)
    wb.mode = "on"
  }

  console.log("\n7. Regresión: events/list y el secreto fuera del proceso")
  {
    const r = await call("events/list")
    const names = (r.result?.events ?? []).map((e: any) => e.name)
    check("events/list: los cuatro tipos", ["opencode.event", "callback.received", "apex.event", "credentials.changed"].every((n) => names.includes(n)), names)
    const output = JSON.stringify(messages) + stderr.join("")
    check("el password no sale por stdout ni stderr", !output.includes(PASSWORD) && !output.includes(Buffer.from(`opencode:${PASSWORD}`).toString("base64")))
  }

  child.stdin.end()
  const exited = await Promise.race([child.exited.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 5000))])
  check("cerrar stdin: el proceso sale", exited === true)
  if (!exited) child.kill()
  opencode.stop(true)
}

await main()
console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)
