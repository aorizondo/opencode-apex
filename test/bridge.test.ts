/**
 * The `apex` MCP bridge of the daemon (daemon/bridge.ts) in process, with the official MCP client in 2026-07-28 and fake OpenCode
 * servers (feed `GET /api/event`, RPC redact, session lookup, plan and workbench RPC). Covers: one secret per project and nobody
 * reading another's; one feed per OpenCode server, shared and opened only while a subscription needs it; two servers never mixed;
 * the plugin sources blocked by default and allowed by `events.sources`; plan and workbench tools; callbacks; bursts; and the
 * daemon coming back (same key, new epoch). No real OpenCode, no network beyond loopback.
 */

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createBridge } = await import(`${APEX}/daemon/bridge.ts`)
const { bridgeEntryParts, bridgeId, bridgeMac, parseBridgePath } = await import(`${APEX}/daemon/bridge-id.ts`)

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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (ok: () => boolean, ms = 4000) => {
  for (let waited = 0; waited < ms && !ok(); waited += 20) await sleep(20)
  return ok()
}

const EVENTS = "io.modelcontextprotocol/events"
const SUB = "io.modelcontextprotocol/subscriptionId"
type Note = { method: string; params: Record<string, any> }
const KEY = "k".repeat(64)
const PASSWORD = "pw-test-only"
const SECRET = "sk-bridge-secret"
const basic = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`

// --- Fake OpenCode server -------------------------------------------------------
function fakeOpenCode(name: string) {
  const feeds = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const enc = new TextEncoder()
  const state = { feedConnections: 0, lookups: [] as string[], redacts: [] as string[], authFailures: 0, sessions: new Map<string, string>(), planCalls: 0, workbenchCalls: 0 }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.headers.get("authorization") !== basic) {
        state.authFailures++
        return new Response("unauthorized", { status: 401 })
      }
      if (url.pathname === "/api/event") {
        state.feedConnections++
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            controller = c
            feeds.add(c)
          },
          cancel() {
            feeds.delete(controller)
          },
        })
        return new Response(body, { headers: { "content-type": "text/event-stream" } })
      }
      if (url.pathname === "/api/rpc/apex/redact") {
        const input = ((await request.json()) as { input: { events: Array<{ id: string; type: string; data: unknown }> } }).input
        state.redacts.push(url.searchParams.get("location[directory]") ?? "")
        return Response.json({
          output: {
            events: input.events.map((item) => ({ id: item.id, data: JSON.parse(JSON.stringify(item.data).replaceAll(SECRET, "[SECRET:key]")), truncated: false })),
          },
        })
      }
      const session = /^\/api\/session\/([^/]+)$/.exec(url.pathname)
      if (session) {
        state.lookups.push(session[1]!)
        const directory = state.sessions.get(session[1]!)
        return directory ? Response.json({ data: { location: { directory } } }) : new Response("{}", { status: 404 })
      }
      if (url.pathname === "/api/rpc/apex-ui/plan.view") {
        state.planCalls++
        return Response.json({ output: { rootID: "ses_root", plan: { markdown: `plan of ${name}: step one`, title: "t" } } })
      }
      if (url.pathname.startsWith("/api/rpc/apex-ui/")) {
        state.workbenchCalls++
        return Response.json({ output: {} })
      }
      return new Response("not found", { status: 404 })
    },
  })
  return {
    state,
    url: `http://127.0.0.1:${server.port}`,
    feeds: () => feeds.size,
    emit: (event: unknown) => {
      for (const controller of feeds) controller.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`))
    },
    dropFeeds: () => {
      for (const controller of [...feeds]) {
        try {
          controller.close()
        } catch {}
        feeds.delete(controller)
      }
    },
    stop: () => server.stop(true),
  }
}

// --- Fake callbacks store -----------------------------------------------------------
function fakeCallbacks() {
  const listeners = new Map<string, Set<(meta: any) => void>>()
  const stored: Array<{ directory: string; meta: any }> = []
  let seq = 0
  return {
    subscribe: (directory: string, listener: (meta: any) => void) => {
      const set = listeners.get(directory) ?? new Set()
      listeners.set(directory, set)
      set.add(listener)
      return () => set.delete(listener)
    },
    since: (directory: string, after: number) => stored.filter((item) => item.directory === directory && item.meta.seq > after).map((item) => item.meta),
    add: (directory: string, callback: string) => {
      const meta = { seq: ++seq, callback, messageID: `m${seq}`, method: "POST", size: 5, receivedAt: Date.now() }
      stored.push({ directory, meta })
      for (const listener of listeners.get(directory) ?? []) listener(meta)
      return meta
    },
    seq: () => seq,
    subscribers: () => [...listeners.values()].reduce((total, set) => total + set.size, 0),
  }
}

/** MCP client as OpenCode's: modern era pinned, Events declared. */
async function connect(url: string, mac: string, listen = false) {
  const client = new Client(
    { name: "test", version: "1" },
    { capabilities: { extensions: { [EVENTS]: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } } as never,
  )
  const notes: Note[] = []
  client.fallbackNotificationHandler = async (note) => void notes.push(note as Note)
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${mac}` } } }))
  // OpenCode keeps one `subscriptions/listen` open per connection when the server says its lists can change.
  const listening = listen ? await (client as unknown as { listen: (filter: object) => Promise<{ close: () => Promise<void> }> }).listen({ toolsListChanged: true }) : null
  const known = new Set<unknown>()
  const open = async (params: Record<string, unknown>, expectActive = true) => {
    const controller = new AbortController()
    let id: unknown
    const done = client
      .request({ method: "events/stream", params } as never, z.any() as never, { signal: controller.signal, timeout: 1e9 } as never)
      .then(
        () => ({ ok: true as const }),
        (error: { code?: number; message?: string }) => ({ ok: false as const, code: error.code, message: error.message }),
      )
    const fresh = () => notes.find((note) => note.method === "notifications/events/active" && !known.has(note.params._meta[SUB]))
    if (expectActive && (await until(() => fresh() !== undefined))) {
      id = fresh()!.params._meta[SUB]
      known.add(id)
    }
    const mine = () => notes.filter((note) => id !== undefined && note.params?._meta?.[SUB] === id)
    return { done, close: () => controller.abort(), mine, events: () => mine().filter((n) => n.method === "notifications/events/event") }
  }
  return { client, notes, open, listening }
}

const A = fakeOpenCode("a")
const B = fakeOpenCode("b")
const callbacks = fakeCallbacks()
const logs: string[] = []
const headersFor = (server: string) => (server === A.url || server === B.url ? { authorization: basic } : {})
const makeBridge = () =>
  createBridge({ version: "test", key: KEY, callbacks, headersFor, log: (m: string) => logs.push(m), graceMs: 300, heartbeatMs: 150 })

let bridge = makeBridge()
let http = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (request) => bridge.fetch(request) })
const portOf = () => http.port
const urlOf = (identity: { directory: string; server: string; sources: string }) => `http://127.0.0.1:${portOf()}${bridgeEntryParts(KEY, identity).path}`
const macOf = (identity: { directory: string; server: string; sources: string }) => bridgeEntryParts(KEY, identity).secret

const DIR_A = "/proj/a"
const DIR_B = "/proj/b"
const DIR_C = "/proj/c"
const idA = { directory: DIR_A, server: A.url, sources: "opencode,external" }
const idB = { directory: DIR_B, server: A.url, sources: "opencode,external" }
const idC = { directory: DIR_C, server: B.url, sources: "opencode,external" }
const located = (directory: string, type: string, data: Record<string, unknown> = {}) => ({ type, data, location: { directory } })

try {
  console.log("identidad y secreto por proyecto")
  {
    const parsed = parseBridgePath(bridgeEntryParts(KEY, idA).path)
    check("la ruta lleva carpeta, servidor y fuentes", parsed?.identity.directory === DIR_A && parsed?.identity.server === A.url && parsed?.identity.sources === "opencode,external")
    check("el secreto es de 64 hex y distinto por proyecto", /^[0-9a-f]{64}$/.test(macOf(idA)) && macOf(idA) !== macOf(idB))
    check("el secreto no aparece en la ruta", !bridgeEntryParts(KEY, idA).path.includes(macOf(idA)))
    check("el mismo proyecto da siempre el mismo secreto (el daemon reiniciado lo reconoce)", macOf(idA) === bridgeMac(KEY, bridgeId(idA)))
    const none = await fetch(urlOf(idA), { method: "POST", body: "{}" })
    check("sin cabecera → 401", none.status === 401)
    const other = await fetch(urlOf(idA), { method: "POST", headers: { authorization: `Bearer ${macOf(idB)}` }, body: "{}" })
    check("secreto de otro proyecto en la ruta de este → 403", other.status === 403)
    const swapped = await fetch(urlOf({ ...idA, directory: DIR_B }), { method: "POST", headers: { authorization: `Bearer ${macOf(idA)}` }, body: "{}" })
    check("cambiar la carpeta de la ruta con el secreto de A → 403", swapped.status === 403)
    const wrongKey = await fetch(urlOf(idA), { method: "POST", headers: { authorization: `Bearer ${bridgeMac("x".repeat(64), bridgeId(idA))}` }, body: "{}" })
    check("secreto de otra clave → 403", wrongKey.status === 403)
    const lost = await fetch(`http://127.0.0.1:${portOf()}/apex/%%%`, { method: "POST", body: "{}" })
    check("ruta mal formada → 404", lost.status === 404)
    check("nada de lo anterior abrió un proyecto ni una conexión", bridge.stats().projects === 0 && bridge.stats().connections === 0)
  }

  console.log("conexión, herramientas y vistas")
  const a = await connect(urlOf(idA), macOf(idA), true)
  check("negocia 2026-07-28 y anuncia Events y tools/resources", a.client.getProtocolEra() === "modern" && Boolean(a.client.getServerCapabilities()?.extensions?.[EVENTS]) && Boolean(a.client.getServerCapabilities()?.tools))
  const tools = (await a.client.request({ method: "tools/list", params: {} } as never, z.any() as never)) as { tools: Array<{ name: string }> }
  check("tools/list: plan_view, plan_refresh, workbench_view, workbench_refresh", ["plan_view", "plan_refresh", "workbench_view", "workbench_refresh"].every((n) => tools.tools.some((t) => t.name === n)), tools.tools.map((t) => t.name))
  const resources = (await a.client.request({ method: "resources/list", params: {} } as never, z.any() as never)) as { resources: Array<{ uri: string }> }
  check("resources/list: las dos vistas MCP App", resources.resources.map((r) => r.uri).sort().join() === "ui://apex/plan,ui://apex/workbench", resources.resources)
  const html = (await a.client.request({ method: "resources/read", params: { uri: "ui://apex/plan" } } as never, z.any() as never)) as { contents: Array<{ text: string; mimeType: string }> }
  check("resources/read: HTML de la vista del plan", html.contents[0]?.mimeType === "text/html;profile=mcp-app" && html.contents[0]?.text.includes("<html") === true)
  const plan = (await a.client.request({ method: "tools/call", params: { name: "plan_view", arguments: {}, _meta: { "ai.opencode/sessionID": "ses_1" } } } as never, z.any() as never)) as { content: Array<{ text: string }> }
  check("plan_view llama al servidor de ESTE proyecto, con su password", plan.content[0]?.text.includes("plan of a") === true && A.state.planCalls === 1 && A.state.authFailures === 0, plan)
  const wb = (await a.client.request({ method: "tools/call", params: { name: "workbench_view", arguments: {} } } as never, z.any() as never)) as { content: unknown[] }
  check("workbench_view responde", Array.isArray(wb.content) && A.state.workbenchCalls > 0, wb)
  const unknownTool = await a.client.request({ method: "tools/call", params: { name: "nope", arguments: {} } } as never, z.any() as never).then(() => null, (error: { code?: number }) => error.code)
  check("herramienta desconocida → -32602", unknownTool === -32602, unknownTool)

  console.log("reposo: ninguna conexión a OpenCode sin suscripciones")
  await sleep(100)
  check("con un proyecto conectado y sin suscripciones, 0 conexiones al feed y 0 suscriptores de callbacks", A.state.feedConnections === 0 && B.state.feedConnections === 0 && callbacks.subscribers() === 0 && bridge.stats().feeds === 0)
  check("un proyecto cargado mantiene un stream HTTP abierto (subscriptions/listen): eso mantiene vivo al daemon", bridge.connections() >= 1, bridge.connections())

  console.log("dos proyectos, un solo feed")
  const b = await connect(urlOf(idB), macOf(idB), true)
  const sa = await a.open({ name: "opencode.event", arguments: { type: "session.created" } })
  check("primer stream: el feed de A se abre (1 conexión)", (await until(() => A.state.feedConnections === 1)) && bridge.stats().feeds === 1, A.state.feedConnections)
  const sb = await b.open({ name: "opencode.event", arguments: { type: "session.created" } })
  await sleep(100)
  check("segundo proyecto en el mismo servidor: el feed se comparte (sigue 1)", A.state.feedConnections === 1, A.state.feedConnections)
  A.emit(located(DIR_A, "session.created", { sessionID: "s-a", n: 1 }))
  A.emit(located(DIR_B, "session.created", { sessionID: "s-b", n: 2 }))
  A.emit(located("/proj/other", "session.created", { sessionID: "s-x", n: 3 }))
  check("cada proyecto recibe solo lo suyo", (await until(() => sa.events().length === 1 && sb.events().length === 1)) && sa.events()[0]?.params.data.data.n === 1 && sb.events()[0]?.params.data.data.n === 2, { a: sa.events().map((e) => e.params.data), b: sb.events().map((e) => e.params.data) })
  await sleep(100)
  check("nadie recibe lo de una carpeta ajena", sa.events().length === 1 && sb.events().length === 1)
  check("redactó cada evento en su carpeta (RPC por proyecto)", A.state.redacts.includes(DIR_A) && A.state.redacts.includes(DIR_B))

  console.log("eventos de sesión sin location: una consulta para todos los proyectos")
  const endA = await a.open({ name: "opencode.event", arguments: { type: "session.execution.succeeded", sessionID: "s-end" } })
  const endB = await b.open({ name: "opencode.event", arguments: { type: "session.execution.succeeded", sessionID: "s-end" } })
  A.state.sessions.set("s-end", DIR_A)
  A.emit({ type: "session.execution.succeeded", data: { sessionID: "s-end" } })
  check("llega solo al proyecto dueño de la sesión", (await until(() => endA.events().length === 1)) && endB.events().length === 0)
  check("una sola consulta de sesión (compartida)", A.state.lookups.filter((s) => s === "s-end").length === 1, A.state.lookups)

  console.log("fin de sesión ajena (project)")
  A.state.sessions.set("s-b", DIR_B)
  const alien = await a.open({ name: "opencode.event", arguments: { type: "session.execution.succeeded", sessionID: "s-b", project: DIR_B } })
  A.emit({ type: "session.execution.succeeded", data: { sessionID: "s-b" } })
  const got = await until(() => alien.events().length === 1)
  check("project: el fin de una sesión de otro proyecto llega, con project", got && alien.events()[0]?.params.data.project === DIR_B, alien.events())
  const known = await a.open({ name: "opencode.event", arguments: { type: "session.execution.succeeded", sessionID: "s-nope", project: DIR_B } }, true)
  const gone = await Promise.race([known.done, sleep(1500).then(() => "timeout")])
  check("sesión inexistente de otro proyecto: el stream acaba con error", typeof gone === "object" && (gone as { ok: boolean }).ok === false && String((gone as { message?: string }).message).includes("does not exist"), gone)

  console.log("secretos redactados")
  A.emit(located(DIR_A, "session.created", { sessionID: "s-a", note: `token ${SECRET}` }))
  check("el secreto del evento sale redactado", (await until(() => sa.events().length === 2)) && !JSON.stringify(sa.events()[1]?.params).includes(SECRET) && JSON.stringify(sa.events()[1]?.params).includes("[SECRET:key]"), sa.events()[1]?.params)

  console.log("plugins ajenos: bloqueados de serie, permitidos con events.sources")
  const blocked = await (await a.open({ name: "opencode.event", arguments: { type: "rpc.acme.build.done" } }, false)).done
  check("pedir un evento de otro plugin → -32602 que nombra events.sources", !blocked.ok && blocked.code === -32602 && String(blocked.message).includes("events.sources"), blocked)
  const blockedGlob = await (await a.open({ name: "opencode.event", arguments: { type: "rpc.acme.*" } }, false)).done
  check("un glob de plugins ajenos también", !blockedGlob.ok && String(blockedGlob.message).includes("events.sources"), blockedGlob)
  const ownRpc = await a.open({ name: "opencode.event", arguments: { type: "rpc.apex.status" } })
  check("rpc.apex.* (de apex) no está bloqueado", ownRpc.mine().some((n) => n.method === "notifications/events/active"))
  const idAllow = { ...idA, sources: "opencode,plugins,external" }
  const allow = await connect(urlOf(idAllow), macOf(idAllow))
  const plugin = await allow.open({ name: "opencode.event", arguments: { type: "rpc.acme.build.done", project: "*" } })
  A.emit(located(DIR_A, "rpc.acme.build.done", { status: "done" }))
  check("con plugins permitido, el evento llega", await until(() => plugin.events().length === 1), plugin.events())
  const noDefault = a.notes.filter((n) => n.method === "notifications/events/event" && JSON.stringify(n.params).includes("rpc.acme")).length
  check("sin permiso, aunque el evento exista en el feed, no se entrega", noDefault === 0)
  const idNoExt = { ...idA, sources: "opencode" }
  const noExt = await connect(urlOf(idNoExt), macOf(idNoExt))
  const noExtErr = await (await noExt.open({ name: "apex.event", arguments: {} }, false)).done
  check("sin external, apex.event pide el ajuste", !noExtErr.ok && String(noExtErr.message).includes("events.sources"), noExtErr)

  console.log("webhook (rpc.apex.ingested) → apex.event")
  const hook = await a.open({ name: "apex.event", arguments: { source: "github" } })
  A.emit(located(DIR_A, "rpc.apex.ingested", { id: "gh-1", source: "github", type: "push", receivedAt: new Date().toISOString(), payload: { ref: "main" } }))
  check("apex.event con id, source, payload", (await until(() => hook.events().length === 1)) && hook.events()[0]?.params.data.payload.ref === "main" && hook.events()[0]?.params.data.id === "gh-1", hook.events())

  console.log("callbacks")
  const cb = await a.open({ name: "callback.received", arguments: {} })
  const m1 = callbacks.add(DIR_A, "cb1")
  callbacks.add(DIR_B, "cb-b")
  check("callback.received solo del proyecto, por referencia", (await until(() => cb.events().length === 1)) && cb.events()[0]?.params.data.callback === "cb1" && cb.events()[0]?.params.data.messageID === m1.messageID, cb.events())
  await sleep(100)
  check("sin cuerpo en el evento", !JSON.stringify(cb.events()[0]?.params.data).includes("body"))

  console.log("ráfaga: tope de ritmo y dropped")
  const burst = await a.open({ name: "opencode.event", arguments: { type: "message.burst" } })
  for (let i = 0; i < 60; i++) A.emit(located(DIR_A, "message.burst", { i }))
  await sleep(600)
  const delivered = burst.events().length
  check("la ráfaga de 60 entrega ≈ el cubo de 10 (no 60)", delivered >= 8 && delivered <= 14, delivered)
  A.emit(located(DIR_A, "message.burst", { i: 100 }))
  await sleep(1200)
  A.emit(located(DIR_A, "message.burst", { i: 101 }))
  check("el siguiente evento dice cuántos saltó (dropped)", await until(() => burst.events().some((e) => typeof e.params.data.dropped === "number" && e.params.data.dropped > 30)), burst.events().map((e) => e.params.data.dropped))
  const huge = await a.open({ name: "opencode.event", arguments: { type: "message.huge" } })
  A.emit(located(DIR_A, "message.huge", { text: "x".repeat(300_000) }))
  check("un evento de 300 KB no se entrega entero (tope)", await until(() => huge.events().length === 1) && JSON.stringify(huge.events()[0]?.params).length < 40_000, JSON.stringify(huge.events()[0]?.params ?? "").length)

  console.log("dos servidores OpenCode: no se mezclan")
  const c = await connect(urlOf(idC), macOf(idC))
  const sc = await c.open({ name: "opencode.event", arguments: { type: "session.created", project: "*" } })
  check("el servidor B abre SU feed (A sigue con el suyo)", (await until(() => B.state.feedConnections === 1)) && A.state.feedConnections === 1 && bridge.stats().feeds === 2, { a: A.state.feedConnections, b: B.state.feedConnections })
  A.emit(located(DIR_A, "session.created", { sessionID: "z", from: "A" }))
  B.emit(located(DIR_C, "session.created", { sessionID: "z2", from: "B" }))
  check("el proyecto del servidor B solo ve eventos de B", (await until(() => sc.events().length === 1)) && sc.events()[0]?.params.data.data.from === "B", sc.events().map((e) => e.params.data))
  await sleep(150)
  check("y ni siquiera con project: * ve los de A", sc.events().length === 1)

  console.log("fin de suscripciones: el feed se cierra tras la gracia")
  for (const stream of [sa, sb, endA, endB, alien, hook, cb, burst, huge, ownRpc, plugin]) stream.close()
  sc.close()
  await until(() => bridge.stats().streams === 0)
  check("sin suscripciones, tras la gracia, se cierran los feeds y los callbacks", (await until(() => A.feeds() === 0 && B.feeds() === 0 && callbacks.subscribers() === 0, 3000)) && bridge.stats().feeds === 0, { a: A.feeds(), b: B.feeds(), subs: callbacks.subscribers() })
  const reopened = await a.open({ name: "opencode.event", arguments: { type: "session.created" } })
  check("una suscripción nueva reabre el feed", await until(() => A.feeds() === 1), A.feeds())
  reopened.close()

  console.log("feed cortado: se reconecta y marca el hueco")
  const watch = await a.open({ name: "opencode.event", arguments: { type: "session.created" } })
  await until(() => A.feeds() === 1)
  A.dropFeeds()
  check("tras cortar el feed el puente vuelve a conectar", await until(() => A.feeds() === 1, 6000))
  A.emit(located(DIR_A, "session.created", { sessionID: "after-gap" }))
  const after = await until(() => watch.events().some((e) => e.params.data.data?.sessionID === "after-gap"))
  check("el primer evento tras el hueco llega con truncated", after && watch.events().find((e) => e.params.data.data?.sessionID === "after-gap")?.params.data.truncated === true, watch.events().map((e) => e.params.data))
  const lastCursor = watch.events().at(-1)!.params.cursor as string

  console.log("el daemon se cae y vuelve (misma clave, mismo puerto)")
  const port = portOf()
  watch.close()
  await a.client.close().catch(() => undefined)
  await bridge.close()
  http.stop(true)
  bridge = makeBridge()
  http = Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 0, fetch: (request) => bridge.fetch(request) })
  const a2 = await connect(urlOf(idA), macOf(idA))
  check("la misma entrada sigue valiendo tras el reinicio (sin registrar nada)", a2.client.getProtocolEra() === "modern")
  const resumed = await a2.open({ name: "opencode.event", arguments: { type: "session.created" }, cursor: lastCursor, maxAgeMs: 3_600_000 })
  const active = resumed.mine().find((n) => n.method === "notifications/events/active")
  check("el cursor de antes del reinicio se acepta y avisa de truncated", active?.params.truncated === true, active)
  check("el feed se abre otra vez, una conexión", await until(() => A.feeds() === 1 && bridge.stats().feeds === 1), A.feeds())
  const plan2 = (await a2.client.request({ method: "tools/call", params: { name: "plan_view", arguments: {}, _meta: { "ai.opencode/sessionID": "ses_1" } } } as never, z.any() as never)) as { content: Array<{ text: string }> }
  check("las vistas siguen funcionando tras el reinicio", plan2.content[0]?.text.includes("plan of a") === true)
  resumed.close()
  await a2.client.close().catch(() => undefined)
} catch (error) {
  check(`sin excepciones: ${String((error as Error).stack ?? error)}`, false)
} finally {
  await bridge.close().catch(() => undefined)
  http.stop(true)
  A.stop()
  B.stop()
}

console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed === 0 ? 0 : 1)
