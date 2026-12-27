/**
 * Servidor MCP `apex` (mcp/events-core.ts) y privacidad de sus eventos (core/event-privacy.ts):
 * reglas de globs y rechazos, filtro por proyecto, cubo de 10 fichas con `dropped`, drop/cap
 * antes de redactar, redacción con un RPC falso, cursores de otro arranque, huecos y avisos
 * de obsolescencia. Sin red ni OpenCode: el feed y el RPC son funciones inyectadas.
 */

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { sourceOfType, sourceOfPattern, normalizeSources, blockedMessage, DEFAULT_EVENT_SOURCES } = await import(`${APEX}/mcp/events-core.ts`)
const { createEvents, checkArgs, typeMatches, excludedFromGlob, isForProject, TokenBucket, EVENT_TYPES, INGESTED_TYPE, turnMarker, isAutomationMessage } =
  await import(`${APEX}/mcp/events-core.ts`)
const { createIdleStreams, IDLE_GRACE_MS } = await import(`${APEX}/mcp/idle-streams.ts`)
const { callbackCursor, callbackTarget } = await import(`${APEX}/mcp/feed.ts`)
const { createSessionCache, locationFromSessionBody, SESSION_CACHE_TTL_MS } = await import(`${APEX}/mcp/session-location.ts`)
const { dropSecrets, capValue, idsOnly, redactEvents, STRING_CAP } = await import(`${APEX}/core/event-privacy.ts`)
const { deprecated, resetDeprecations, EVENTS_DEPRECATION_KEY, EVENTS_DEPRECATION } = await import(`${APEX}/core/deprecation.ts`)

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

const DIR = "/proj/a"
const SUB = "io.modelcontextprotocol/subscriptionId"
const SECRET = "sk-secret-123"
const redactText = (text: string) => text.replaceAll(SECRET, "[SECRET:key]")

function harness(options: { down?: boolean; now?: number; lookup?: (sid: string) => Promise<any>; onStreamsChanged?: (count: number) => void; sources?: string[] } = {}) {
  const out: Array<Record<string, any>> = []
  const logs: string[] = []
  const calls: unknown[] = []
  let now = options.now ?? 1_000_000
  const events = createEvents({
    directory: DIR,
    epoch: "E1",
    now: () => now,
    heartbeatMs: 0,
    lookupSession: options.lookup,
    onStreamsChanged: options.onStreamsChanged,
    ...(options.sources ? { sources: options.sources } : {}),
    send: (message: Record<string, any>) => out.push(message),
    log: (message: string) => logs.push(message),
    redact: async (items: unknown[]) => {
      calls.push(items)
      if (options.down) return { error: "redaction module is off" }
      return { events: redactEvents(items, redactText) }
    },
  })
  return { events, out, logs, calls, advance: (ms: number) => (now += ms), now: () => now }
}

const notifications = (out: Array<Record<string, any>>, method: string) => out.filter((m) => m.method === method)
const delivered = (out: Array<Record<string, any>>) => notifications(out, "notifications/events/event").map((m) => m.params)
const stream = (events: { handle: (m: Record<string, unknown>) => void }, id: number, name: string, args: Record<string, unknown> = {}, cursor?: string) =>
  events.handle({ jsonrpc: "2.0", id, method: "events/stream", params: { name, arguments: args, cursor: cursor ?? null } })
const session = (type: string, sessionID: string, extra: Record<string, unknown> = {}) => ({
  type,
  location: { directory: DIR },
  data: { sessionID, ...extra },
})

async function main() {
  console.log("\n1. Globs: exactos, excluidos y rechazos")
  {
    check("exacto casa exacto", typeMatches("session.idle", "session.idle"))
    check("exacto no casa prefijo", !typeMatches("session.idle", "session.idle.x"))
    check("session.* casa session.idle", typeMatches("session.*", "session.idle"))
    check("glob no casa session.text.delta", !typeMatches("session.*", "session.text.delta"))
    check("glob no casa session.tool.progress", !typeMatches("session.*", "session.tool.progress"))
    check("glob no casa pty.*", !typeMatches("pty.*", "pty.created"))
    check("*.delta nunca casa", !typeMatches("*.delta", "session.reasoning.delta"))
    check("exacto session.tool.progress sí", typeMatches("session.tool.progress", "session.tool.progress"))
    check("exacto pty.created sí", typeMatches("pty.created", "pty.created"))
    check("rpc.* casa rpc.apex.ingested", typeMatches("rpc.*", INGESTED_TYPE))
    check("excluidos: delta, progress, pty", excludedFromGlob("x.delta") && excludedFromGlob("session.tool.progress") && excludedFromGlob("pty.exited"))

    const bare = checkArgs("opencode.event", { type: "*" })
    check("* solo se rechaza", !bare.ok && /bare/.test(bare.error), bare)
    check("** también", !checkArgs("opencode.event", { type: "**" }).ok)
    const sessionNoId = checkArgs("opencode.event", { type: "session.*" })
    check("session.* exige sessionID", !sessionNoId.ok && /sessionID/.test(sessionNoId.error), sessionNoId)
    check("*.idle exige sessionID", !checkArgs("opencode.event", { type: "*.idle" }).ok)
    const sessionOk = checkArgs("opencode.event", { type: "session.*", sessionID: "ses_1" })
    check("session.* con sessionID vale", sessionOk.ok && sessionOk.value.sessionID === "ses_1")
    check("exacto sin sessionID vale", checkArgs("opencode.event", { type: "session.idle" }).ok)
    check("type obligatorio", !checkArgs("opencode.event", {}).ok)
    check("argumento desconocido: rechazo", !checkArgs("opencode.event", { type: "x.y", foo: 1 }).ok)
    check("tipo no textual: rechazo", !checkArgs("opencode.event", { type: 5 }).ok)
    check("apex.event source/type", checkArgs("apex.event", { source: "github" }).ok)
    check("apex.event sin claves ajenas", !checkArgs("apex.event", { bogus: "x" }).ok)
  }

  console.log("\n2. Filtro por proyecto y lista de permitidos")
  {
    check("mismo directorio", isForProject({ type: "session.idle", location: { directory: DIR } }, DIR))
    check("otro directorio", !isForProject({ type: "session.idle", location: { directory: "/proj/b" } }, DIR))
    check("workspace: fuera", !isForProject({ type: "session.idle", location: { directory: DIR, workspaceID: "ws_1" } }, DIR))
    check("workspace vacío: dentro", isForProject({ type: "session.idle", location: { directory: DIR, workspaceID: "" } }, DIR))
    check("sin location: credential.* pasa", isForProject({ type: "credential.updated" }, DIR))
    check("sin location: integration.updated pasa", isForProject({ type: "integration.updated" }, DIR))
    check("sin location: session.idle no pasa", !isForProject({ type: "session.idle" }, DIR))
    check("credential de otro directorio: fuera", !isForProject({ type: "credential.updated", location: { directory: "/x" } }, DIR))
  }

  console.log("\n3. Cubo de fichas: 10 de ráfaga, 1/s, dropped al siguiente")
  {
    let now = 0
    const bucket = new TokenBucket(() => now)
    const taken = Array.from({ length: 12 }, () => bucket.take())
    check("ráfaga de 10", taken.slice(0, 10).every(Boolean) && !taken[10] && !taken[11])
    now += 1000
    check("1 ficha por segundo", bucket.take() && !bucket.take())
  }

  console.log("\n4. Servidor: protocolo, entrega, filtro y dropped")
  {
    const h = harness()
    h.events.handle({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} })
    const discover = h.out.at(-1)
    check("server/discover anuncia Events 2026-07-28", discover?.result?.supportedVersions?.[0] === "2026-07-28" && discover?.result?.capabilities?.extensions?.["io.modelcontextprotocol/events"] !== undefined)
    h.events.handle({ jsonrpc: "2.0", id: 2, method: "events/list", params: {} })
    const names = (h.out.at(-1)?.result?.events ?? []).map((e: any) => e.name)
    check("events/list: los cuatro tipos", ["opencode.event", "callback.received", "apex.event", "credentials.changed"].every((n) => names.includes(n)), names)

    stream(h.events, 10, "opencode.event", { type: "session.idle", sessionID: "s1" })
    const active = notifications(h.out, "notifications/events/active")[0]
    check("active con cursor de cabeza y subscriptionId", active?.params?.cursor === "E1.0" && active.params._meta[SUB] === 10)
    h.events.ingestOpenCode(session("session.idle", "s1"))
    h.events.ingestOpenCode(session("session.idle", "s2"))
    h.events.ingestOpenCode(session("session.text.delta", "s1", { text: SECRET }))
    h.events.ingestOpenCode({ type: "session.idle", location: { directory: "/proj/b" }, data: { sessionID: "s1" } })
    await h.events.flush()
    const got = delivered(h.out)
    check("solo la sesión s1 y del proyecto", got.length === 1 && got[0].data.data.sessionID === "s1", got)
    check("evento con cursor E1.N", got[0]?.cursor === "E1.1" && got[0]?.name === "opencode.event", got[0])

    h.events.handle({ jsonrpc: "2.0", id: 11, method: "events/stream", params: { name: "opencode.event", arguments: { type: "*" } } })
    const refused = h.out.at(-1)
    check("bare * da -32602", refused?.error?.code === -32602, refused)
    h.events.handle({ jsonrpc: "2.0", id: 12, method: "events/stream", params: { name: "nope.event", arguments: {} } })
    check("evento desconocido da -32023", h.out.at(-1)?.error?.code === -32023)
    h.events.handle({ jsonrpc: "2.0", id: 13, method: "tools/call", params: {} })
    check("método desconocido da -32601", h.out.at(-1)?.error?.code === -32601)
    h.events.close()
  }

  console.log("\n5. Drop antes de redactar; redacción por RPC; caps")
  {
    const h = harness()
    stream(h.events, 20, "opencode.event", { type: "form.replied" })
    stream(h.events, 21, "opencode.event", { type: "session.tool.progress" })
    stream(h.events, 22, "opencode.event", { type: "pty.created" })
    h.events.ingestOpenCode({ type: "form.replied", location: { directory: DIR }, data: { formID: "f1", answer: { pass: SECRET } } })
    h.events.ingestOpenCode({ type: "session.tool.progress", location: { directory: DIR }, data: { sessionID: "s1", callID: "c1", output: SECRET } })
    h.events.ingestOpenCode({ type: "pty.created", location: { directory: DIR }, data: { id: "p1", info: { env: SECRET } } })
    await h.events.flush()
    const got = delivered(h.out)
    const form = got.find((p) => p.data.type === "form.replied")
    const prog = got.find((p) => p.data.type === "session.tool.progress")
    const pty = got.find((p) => p.data.type === "pty.created")
    check("form.replied: sin answer", form && form.data.data.answer === undefined && form.data.data.formID === "f1", form)
    check("tool.progress: solo ids", prog && prog.data.data.output === undefined && prog.data.data.callID === "c1", prog)
    check("pty: sin info", pty && pty.data.data.info === undefined && pty.data.data.id === "p1", pty)
    check("ningún secreto sale", !JSON.stringify(got).includes(SECRET))
    check("lo que llega al RPC ya viene sin answer", !JSON.stringify(h.calls).includes(SECRET), h.calls)
    h.events.close()
  }

  console.log("\n5b. form.replied con respuesta tipada: sin answer, sin secreto")
  {
    const h = harness()
    stream(h.events, 25, "opencode.event", { type: "form.replied" })
    h.events.ingestOpenCode({ type: "form.replied", location: { directory: DIR }, data: { formID: "f2", answer: { method: "type", secret: SECRET } } })
    await h.events.flush()
    const got = delivered(h.out)
    const form = got.find((p) => p.data.type === "form.replied")
    check("form.replied tipado: entregado sin answer", form && form.data.data.answer === undefined && form.data.data.formID === "f2", form)
    check("form.replied tipado: el secreto no sale ni al RPC", !JSON.stringify(got).includes(SECRET) && !JSON.stringify(h.calls).includes(SECRET))
    h.events.close()
  }

  console.log("\n6. Redacción de apex.event y de callbacks (solo referencia)")
  {
    const h = harness()
    stream(h.events, 30, "apex.event", { source: "github" })
    h.events.ingestOpenCode({
      type: INGESTED_TYPE,
      location: { directory: DIR },
      data: { id: "e1", source: "github", type: "push", payload: { token: SECRET, n: 1 }, receivedAt: "2026-12-11T00:00:00Z" },
    })
    await h.events.flush()
    const got = delivered(h.out)
    check("apex.event entregado", got.length === 1 && got[0].name === "apex.event", got)
    check("payload redactado", got[0]?.data.payload.token === "[SECRET:key]" && got[0]?.data.payload.n === 1, got[0]?.data)
    check("id/source/type conservados", got[0]?.data.id === "e1" && got[0]?.data.source === "github" && got[0]?.data.type === "push")
    h.events.ingestOpenCode({ type: INGESTED_TYPE, location: { directory: DIR }, data: { id: "e2", source: "stripe", payload: {} } })
    await h.events.flush()
    check("apex.event filtra por source", delivered(h.out).length === 1)
    stream(h.events, 31, "callback.received", { callback: "cb1" })
    h.events.ingestCallback({ callback: "cb1", messageID: "m1", method: "POST", size: 9, receivedAt: "t", body: SECRET, headers: { a: "b" } })
    const cb = delivered(h.out).find((p) => p.name === "callback.received")
    check("callback: solo la referencia", cb && JSON.stringify(cb.data) === JSON.stringify({ callback: "cb1", messageID: "m1", method: "POST", size: 9, receivedAt: "t" }), cb?.data)
    h.events.close()
  }

  console.log("\n6b. callback.received por id o por nombre (id y nombre distintos)")
  {
    const ingest = (events: { ingestCallback: (data: Record<string, unknown>) => void }) => {
      events.ingestCallback({ callback: "cb_1", name: "hooks", messageID: "m2", method: "POST", size: 1, receivedAt: "t" })
      events.ingestCallback({ callback: "cb_2", name: "other", messageID: "m3", method: "POST", size: 1, receivedAt: "t" })
      events.ingestCallback({ callback: "cb_1", messageID: "m4", method: "POST", size: 1, receivedAt: "t" })
    }
    const messageIDs = (out: Array<Record<string, any>>) =>
      delivered(out).filter((p) => p.name === "callback.received").map((p) => p.data.messageID).join()
    for (const [id, arg, expected] of [
      [33, "cb_1", "m2,m4"],
      [34, "hooks", "m2"],
      [35, "other", "m3"],
      [36, "nadie", ""],
    ] as const) {
      const h = harness()
      stream(h.events, id, "callback.received", { callback: arg })
      ingest(h.events)
      await h.events.flush()
      check(`callback=${arg} entrega ${expected || "nada"} (mensajes sin nombre casan por id)`, messageIDs(h.out) === expected, messageIDs(h.out))
      h.events.close()
    }
  }

  console.log("\n7. Redacción no disponible: no se entrega nada")
  {
    const h = harness({ down: true })
    stream(h.events, 40, "opencode.event", { type: "session.idle", sessionID: "s1" })
    h.events.ingestOpenCode(session("session.idle", "s1"))
    await h.events.flush()
    check("sin RPC de redacción: cero eventos", delivered(h.out).length === 0)
    check("se avisa en el log", h.logs.some((l) => /redaction unavailable/.test(l)), h.logs)
    h.events.close()
  }

  console.log("\n8. Tormenta: cubo por stream con dropped")
  {
    const h = harness()
    stream(h.events, 50, "opencode.event", { type: "custom.tick" })
    for (let i = 0; i < 25; i++) h.events.ingestOpenCode({ type: "custom.tick", location: { directory: DIR }, data: { i } })
    await h.events.flush()
    check("ráfaga: 10 entregados", delivered(h.out).length === 10, delivered(h.out).length)
    h.advance(1000)
    h.events.ingestOpenCode({ type: "custom.tick", location: { directory: DIR }, data: { i: 99 } })
    await h.events.flush()
    const last = delivered(h.out).at(-1)
    check("siguiente evento lleva dropped: 15", last?.data.dropped === 15 && last?.data.data.i === 99, last?.data)
    h.events.close()
  }

  console.log("\n9. Cursores: propios, de otro arranque, huecos y cancelación")
  {
    const h = harness()
    stream(h.events, 60, "opencode.event", { type: "custom.tick" })
    for (let i = 1; i <= 3; i++) h.events.ingestOpenCode({ type: "custom.tick", location: { directory: DIR }, data: { i } })
    await h.events.flush()
    h.out.length = 0
    stream(h.events, 61, "opencode.event", { type: "custom.tick" }, "E1.1")
    await h.events.flush()
    const replay = delivered(h.out)
    check("cursor propio: repite lo posterior", replay.length === 2 && replay[0].cursor === "E1.2", replay.map((r) => r.cursor))
    h.out.length = 0
    stream(h.events, 62, "opencode.event", { type: "custom.tick" }, "OLDEPOCH.7")
    const foreign = notifications(h.out, "notifications/events/active")[0]
    check("cursor de otro arranque: truncated, sin repetir", foreign?.params?.truncated === true && delivered(h.out).length === 0)
    h.out.length = 0
    stream(h.events, 63, "opencode.event", { type: "custom.tick" }, "junk")
    check("cursor ilegible: truncated", notifications(h.out, "notifications/events/active")[0]?.params?.truncated === true)
    h.events.markGap()
    h.events.ingestOpenCode({ type: "custom.tick", location: { directory: DIR }, data: { i: 4 } })
    await h.events.flush()
    const afterGap = delivered(h.out).at(-1)
    check("hueco: el siguiente evento lleva truncated", afterGap?.data.truncated === true)
    const before = h.events.stats().streams
    h.events.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 60 } })
    check("cancelled quita el stream", h.events.stats().streams === before - 1)
    h.events.close()
  }

  console.log("\n10. Credenciales y callbacks sin redacción: solo metadatos")
  {
    const h = harness()
    stream(h.events, 70, "credentials.changed", { action: "updated" })
    h.events.ingestOpenCode({ type: "credential.updated", data: { id: "cred_1" } })
    const got = delivered(h.out)
    check("credentials.changed: action y name", got.length === 1 && got[0].data.action === "updated" && got[0].data.name === "cred_1", got)
    h.events.close()
  }

  console.log("\n11. Privacidad: drop, idsOnly, caps, redactEvents")
  {
    check("form.replied sin answer", dropSecrets("form.replied", { formID: "f", answer: { x: 1 } }).answer === undefined)
    check("form.created solo ids", JSON.stringify(dropSecrets("form.created", { id: "f", title: SECRET, fields: [SECRET] })) === '{"id":"f"}')
    const input = dropSecrets("session.tool.input.delta", { sessionID: "s", callID: "c", input: SECRET })
    check("tool.input: ids", JSON.stringify(input) === '{"sessionID":"s","callID":"c"}', input)
    check("pty sin info", dropSecrets("pty.created", { id: "p", info: { env: 1 } }).info === undefined)
    check("idsOnly descarta texto largo", Object.keys(idsOnly({ id: "x".repeat(300), sessionID: "s" })).join() === "sessionID")
    const long = capValue({ text: "a".repeat(STRING_CAP + 500) })
    check("cap de string a 2 KB con truncated", (long.value as { text: string }).text.length === STRING_CAP && long.truncated === true)
    const huge = capValue({ items: Array.from({ length: 20 }, () => "b".repeat(2000)) })
    check("cap del evento a 16 KB", (huge.value as { dropped?: string }).dropped !== undefined && huge.truncated === true)
    const mapped = redactEvents([{ id: "1", type: "session.text.delta", data: { sessionID: "s", text: SECRET } }], redactText)
    check("redactEvents: suelta el delta y redacta", mapped[0]?.data && !JSON.stringify(mapped).includes(SECRET))
  }

  console.log("\n12. Avisos de obsolescencia: una vez por proceso")
  {
    resetDeprecations()
    const warnings: string[] = []
    const original = console.warn
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "))
    try {
      const first = deprecated(EVENTS_DEPRECATION_KEY, EVENTS_DEPRECATION)
      const second = deprecated(EVENTS_DEPRECATION_KEY, EVENTS_DEPRECATION)
      check("primer aviso escribe, el segundo no", first === true && second === false)
      check("un solo aviso en el log", warnings.length === 1 && /apex_callback_create/.test(warnings[0]!), warnings)
    } finally {
      console.warn = original
    }
  }

  console.log("\n13. Sesiones sin location: se localizan, nunca por la lista de permitidos")
  {
    const lookups: string[] = []
    let table: Record<string, any> = {}
    const lookup = async (sid: string) => {
      lookups.push(sid)
      if (table[sid] === "throw") throw new Error("HTTP 503")
      return table[sid] ?? null
    }
    const h = harness({ lookup })
    const exec = (sid: string, type = "session.execution.succeeded") => ({ type, data: { sessionID: sid } })
    table = { ses_here: { directory: DIR }, ses_other: { directory: "/proj/b" }, ses_ws: { directory: DIR, workspaceID: "ws_1" } }
    stream(h.events, 80, "opencode.event", { type: "session.execution.succeeded", sessionID: "ses_here" })
    h.events.ingestOpenCode(exec("ses_here"))
    await h.events.flush()
    check("sin location: se localiza y entrega", delivered(h.out).length === 1 && delivered(h.out)[0].data.data.sessionID === "ses_here", delivered(h.out))
    h.out.length = 0
    stream(h.events, 81, "opencode.event", { type: "session.*", sessionID: "ses_other" })
    stream(h.events, 82, "opencode.event", { type: "session.*", sessionID: "ses_ws" })
    h.events.ingestOpenCode(exec("ses_other"))
    h.events.ingestOpenCode(exec("ses_ws"))
    await h.events.flush()
    check("otra sesión del proyecto: no entrega", delivered(h.out).length === 0, delivered(h.out))
    check("sesión con workspace: no entrega", !delivered(h.out).some((p) => p.data.data.sessionID === "ses_ws"))
    table = { ses_here: { directory: DIR }, ses_fail: "throw" }
    h.out.length = 0
    h.events.ingestOpenCode(exec("ses_fail"))
    await h.events.flush()
    check("fallo al localizar: descarta y cuenta", delivered(h.out).length === 0 && h.events.stats().unresolved === 1, h.events.stats())
    check("fallo al localizar: avisa en el log", h.logs.some((l) => /could not be located/.test(l)))
    h.events.ingestOpenCode(exec("ses_missing"))
    await h.events.flush()
    check("sesión inexistente (404): descarta", delivered(h.out).length === 0)
    h.events.ingestOpenCode({ type: "session.usage.updated", data: { sessionID: "ses_nobody" } })
    await h.events.flush()
    check("session.usage.updated sin location: se consulta (no hay lista de permitidos)", lookups.includes("ses_nobody"))
    const before = lookups.length
    h.events.ingestOpenCode({ type: "session.execution.started", data: {} })
    await h.events.flush()
    check("session.* sin sessionID: descarta sin consultar", lookups.length === before)
    // Caché: una consulta por sesión mientras viva
    lookups.length = 0
    table = { ses_c: { directory: DIR } }
    const cached = harness({ lookup })
    stream(cached.events, 83, "opencode.event", { type: "session.execution.succeeded", sessionID: "ses_c" })
    for (let i = 0; i < 3; i++) cached.events.ingestOpenCode(exec("ses_c"))
    await cached.events.flush()
    check("caché: una consulta para tres eventos", lookups.filter((x) => x === "ses_c").length === 1, lookups)
    cached.advance(SESSION_CACHE_TTL_MS + 1)
    cached.events.ingestOpenCode(exec("ses_c"))
    await cached.events.flush()
    check("caché: caduca a los 10 min", lookups.filter((x) => x === "ses_c").length === 2)
    h.events.close()
    cached.events.close()
  }
  {
    const calls: string[] = []
    const cache = createSessionCache({
      lookup: async (sid: string) => {
        calls.push(sid)
        return { directory: "/d" }
      },
      max: 2,
    })
    await cache.resolve("a")
    await cache.resolve("b")
    await cache.resolve("a")
    await cache.resolve("c")
    await cache.resolve("a")
    check("LRU: al usar 'a' queda reciente; 'c' expulsa a 'b'", calls.join() === "a,b,c", calls)
    check("LRU: el tamaño no pasa del máximo", cache.size() <= 2, cache.size())
    let attempts = 0
    const flaky = createSessionCache({
      lookup: async () => {
        attempts++
        if (attempts === 1) throw new Error("down")
        return { directory: "/d" }
      },
    })
    let first = "ok"
    try {
      await flaky.resolve("x")
    } catch {
      first = "threw"
    }
    const second = await flaky.resolve("x")
    check("fallo de transporte no se cachea", first === "threw" && second?.directory === "/d" && attempts === 2)
    check("cuerpo de sesión: location.directory", locationFromSessionBody({ data: { location: { directory: "/p" } } })?.directory === "/p")
    check("cuerpo de sesión sin location: null", locationFromSessionBody({ data: {} }) === null)
  }

  console.log("\n14. Guarda de auto-disparo: el bucle no vuelve a disparar")
  {
    const S = "ses_A"
    const T = "ses_B"
    const h = harness()
    const ev = (type: string, sid: string, data: Record<string, unknown> = {}) => ({ type, location: { directory: DIR }, data: { sessionID: sid, ...data } })
    const autoMsg = (sid: string) => ev("session.inbox.enqueued", sid, { inboxID: "msg_aut_xx_1", item: { type: "user", payload: { text: "S4 fired" } } })
    const humanMsg = (sid: string) => ev("session.inbox.enqueued", sid, { inboxID: "msg_h1", item: { type: "user", payload: { text: "hi" } } })
    const toStream = (id: number) => delivered(h.out).filter((p) => p.cursor !== undefined && h.out.some((m) => m.params?.eventId === p.eventId && m.params._meta[SUB] === id))
    const count = (id: number) => h.out.filter((m) => m.method === "notifications/events/event" && m.params._meta[SUB] === id).length
    // La automation que se dispara con su propio turno
    stream(h.events, 90, "opencode.event", { type: "session.step.ended", sessionID: S })
    h.events.ingestOpenCode(autoMsg(S))
    h.events.ingestOpenCode(ev("session.step.started", S))
    h.events.ingestOpenCode(ev("session.step.ended", S))
    await h.events.flush()
    check("bucle: el step.ended del turno de la automation no dispara", count(90) === 0, count(90))
    h.events.ingestOpenCode(ev("session.execution.succeeded", S))
    await h.events.flush()
    check("el paso y el fin de ejecución de la automation no disparan", count(90) === 0, count(90))
    h.events.ingestOpenCode(humanMsg(S))
    h.events.ingestOpenCode(ev("session.step.ended", S))
    await h.events.flush()
    check("turno humano: su step.ended sí entrega", count(90) === 1, count(90))
    // Opt-in: los turnos de automation entregan con includeAutomationTurns
    stream(h.events, 91, "opencode.event", { type: "session.*", sessionID: S })
    stream(h.events, 92, "opencode.event", { type: "session.*", sessionID: S, includeAutomationTurns: true })
    h.events.ingestOpenCode(autoMsg(S))
    h.events.ingestOpenCode(ev("session.step.ended", S))
    await h.events.flush()
    check("opt-in: el stream con includeAutomationTurns recibe el turno", count(92) === 2, count(92))
    check("sin opt-in: el stream normal no recibe el turno", count(91) === 0, count(91))
    h.events.ingestOpenCode(ev("session.execution.succeeded", S))
    await h.events.flush()
    // Otras sesiones no se ven afectadas
    stream(h.events, 93, "opencode.event", { type: "session.step.started", sessionID: T })
    h.events.ingestOpenCode(autoMsg(S))
    h.events.ingestOpenCode(ev("session.step.started", T))
    await h.events.flush()
    check("otra sesión: no afectada por el turno de S", count(93) === 1, count(93))
    // Un turno humano cierra la guarda de S otra vez
    h.events.ingestOpenCode(ev("session.step.ended", S))
    h.events.ingestOpenCode(humanMsg(S))
    h.events.ingestOpenCode(ev("session.step.started", S))
    await h.events.flush()
    check("tras el turno de automation, un turno humano entrega de nuevo", count(91) >= 1, count(91))
    // La guarda también se levanta con el fin de ejecución
    stream(h.events, 94, "opencode.event", { type: "session.step.started", sessionID: T })
    h.events.ingestOpenCode(autoMsg(T))
    h.events.ingestOpenCode(ev("session.execution.succeeded", T, {}))
    h.events.ingestOpenCode(humanMsg(T))
    h.events.ingestOpenCode(ev("session.step.started", T))
    await h.events.flush()
    check("fin de ejecución cierra el turno: el turno humano siguiente entrega", count(94) === 1, count(94))
    h.events.close()
  }
  {
    check("marcador: mensaje de automation (msg_aut_)", turnMarker("session.inbox.enqueued", { sessionID: "s", inboxID: "msg_aut_a_1", item: { type: "user" } })?.start === "automation")
    check("marcador: metadata.automation", isAutomationMessage({ item: { type: "user", metadata: { automation: { id: "a" } } } }))
    check("marcador: mensaje humano", turnMarker("session.inbox.enqueued", { sessionID: "s", inboxID: "msg_1", item: { type: "user" } })?.start === "user")
    check("marcador: fin de turno", turnMarker("session.execution.failed", { sessionID: "s" })?.end === true)
    check("marcador: step.ended no cierra el turno", turnMarker("session.step.ended", { sessionID: "s" }) === null)
    check("marcador: sin sessionID no hay marcador", turnMarker("session.step.ended", {}) === null)
    check("includeAutomationTurns debe ser booleano", !checkArgs("opencode.event", { type: "session.idle", includeAutomationTurns: "yes" }).ok)
  }

  console.log("\n15. Conexiones solo con suscripciones: arranque, gracia, parada y hueco")
  {
    const timers: Array<{ run: () => void; ms: number; cleared: boolean }> = []
    const starts: AbortSignal[] = []
    let h: ReturnType<typeof harness>
    const idle = createIdleStreams({
      start: (signal: AbortSignal) => starts.push(signal),
      resumed: () => h.events.markGap(),
      setTimer: (run: () => void, ms: number) => {
        const timer = { run, ms, cleared: false }
        timers.push(timer)
        return timer
      },
      clearTimer: (timer: unknown) => {
        ;(timer as { cleared: boolean }).cleared = true
      },
    })
    h = harness({ onStreamsChanged: (count: number) => idle.subscriptionsChanged(count) })
    const cancel = (id: number) => h.events.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })
    const active = () => notifications(h.out, "notifications/events/active").at(-1)

    check("sin suscripciones: ninguna conexión", starts.length === 0 && !idle.running())
    stream(h.events, 1, "opencode.event", { type: "session.idle", sessionID: "s1" })
    check("la primera suscripción abre las conexiones", starts.length === 1 && idle.running() && !starts[0]!.aborted)
    stream(h.events, 2, "callback.received", {})
    check("una segunda suscripción no abre otra vez", starts.length === 1)
    cancel(1)
    check("baja con otra viva: no programa la parada", timers.length === 0 && idle.running())
    cancel(2)
    check("sin suscripciones: parada a la gracia", timers.length === 1 && timers[0]!.ms === IDLE_GRACE_MS && idle.running() && !starts[0]!.aborted)
    timers[0]!.run()
    check("tras la gracia: se cierran las conexiones", starts[0]!.aborted && !idle.running())

    h.out.length = 0
    stream(h.events, 3, "opencode.event", { type: "session.idle", sessionID: "s1" }, "E1.0")
    check("reanudar: se abren otra vez", starts.length === 2 && idle.running())
    check("reanudar desde un cursor: lleva truncated (hueco)", active()?.params?.truncated === true, active())

    cancel(3)
    stream(h.events, 4, "opencode.event", { type: "session.idle", sessionID: "s1" })
    check("alta dentro de la gracia: cancela la parada y reutiliza", timers[1]!.cleared === true && starts.length === 2 && !starts[1]!.aborted)
    cancel(4)
    idle.close()
    check("cierre: aborta y no vuelve a abrir", starts[1]!.aborted && !idle.running())
    idle.subscriptionsChanged(1)
    check("tras cerrar, una suscripción no abre", starts.length === 2)
    h.events.close()
  }
  {
    const cursor = callbackCursor()
    check("cursor de callbacks vacío al empezar", cursor.after() === null)
    cursor.observe({ seq: 41, callback: "cb1" })
    cursor.observe({ callback: "sin-seq" })
    const home = mkdtempSync(join(tmpdir(), "apex-idle-"))
    writeFileSync(join(home, "daemon.json"), JSON.stringify({ port: 4321, token: "t" }))
    // Reinicio del bucle de callbacks: el cursor sigue y la URL pide desde 41.
    const target = callbackTarget(home, DIR, cursor.after())
    check("callbacks: el cursor sobrevive y reanuda desde 41", cursor.after() === 41 && target?.url.endsWith("&after=41"), target?.url)
  }

  console.log("\n12b. Eventos de otros plugins (rpc.<plugin>.*) llegan a opencode.event, y siguen el filtro de proyecto y la redacción")
  {
    // A fictional plugin "acme" registers rpc with events and emits `build.done`: OpenCode puts it on the bus as `rpc.acme.build.done`
    // with the location of the project that emitted it, like `rpc.apex.ingested`.
    const h = harness({ sources: ["opencode", "plugins", "external"] })
    stream(h.events, 90, "opencode.event", { type: "rpc.acme.*" })
    stream(h.events, 91, "opencode.event", { type: "rpc.acme.build.done" })
    stream(h.events, 92, "opencode.event", { type: "rpc.other.*" })
    h.events.ingestOpenCode({ type: "rpc.acme.build.done", location: { directory: DIR }, data: { id: "b1", ok: true, token: SECRET } })
    h.events.ingestOpenCode({ type: "rpc.acme.build.done", location: { directory: "/proj/b" }, data: { id: "b2", ok: true } })
    h.events.ingestOpenCode({ type: "rpc.acme.build.done", data: { id: "b3" } })
    await h.events.flush()
    const got = delivered(h.out)
    check("el evento del otro plugin llega al glob y al tipo exacto", got.filter((p) => p.data.type === "rpc.acme.build.done").length === 2, got.map((p) => p.data.type))
    check("no llega a un glob de otro plugin", !notifications(h.out, "notifications/events/event").some((n: any) => n.params?._meta?.subscriptionId === 92 || n.params?.requestId === 92))
    check("el de otro proyecto y el que no trae location no llegan", got.every((p) => p.data.data?.id !== "b2" && p.data.data?.id !== "b3"), got.map((p) => p.data.data))
    check("el contenido pasa por la redacción de secretos", !JSON.stringify(got).includes(SECRET), JSON.stringify(got).slice(0, 200))
  }

  console.log("\n12a. events.sources: bloqueo de serie de los plugins ajenos y error que nombra el ajuste")
  {
    check("fuentes de serie: opencode y external", DEFAULT_EVENT_SOURCES.join() === "opencode,external")
    check("clasifica: nativo → opencode, rpc.apex.ingested → external, rpc.apex.* → opencode, rpc.acme.* → plugins", sourceOfType("session.created") === "opencode" && sourceOfType("rpc.apex.ingested") === "external" && sourceOfType("rpc.apex.status") === "opencode" && sourceOfType("rpc.acme.x") === "plugins")
    check("clasifica globs por su prefijo", sourceOfPattern("rpc.acme.*") === "plugins" && sourceOfPattern("rpc.*") === "plugins" && sourceOfPattern("session.*") === "opencode" && sourceOfPattern("rpc.apex.*") === "opencode")
    check("normalizeSources limpia y cae al valor de serie", normalizeSources(["plugins", "x", "opencode", "plugins"]).join() === "opencode,plugins" && normalizeSources("no").join() === "opencode,external")
    const h = harness()
    stream(h.events, 300, "opencode.event", { type: "rpc.acme.build.done" })
    const refused = h.out.find((m: any) => m.id === 300 && m.error)
    check("un trigger de un plugin ajeno recibe INVALID_PARAMS con el nombre del ajuste", refused?.error?.code === -32602 && String(refused?.error?.message).includes("events.sources") && String(refused?.error?.message).includes('"plugins"'), refused)
    check("el mensaje de bloqueo nombra la fuente y el ajuste", blockedMessage("plugins").includes("events.sources"))
    h.events.ingestOpenCode({ type: "rpc.acme.build.done", location: { directory: DIR }, data: { id: "b1" } })
    await h.events.flush()
    check("un evento de plugin ajeno no se redacta ni se entrega (ni siquiera se lee)", h.calls.length === 0)
    const none = harness({ sources: ["opencode"] })
    stream(none.events, 301, "callback.received", {})
    check("sin external, callback.received pide el ajuste", String(none.out.find((m: any) => m.id === 301 && m.error)?.error?.message).includes("events.sources"))
  }

  console.log("\n12c. project y match: otros proyectos y campos de eventos de plugins, sin lista cerrada de tipos")
  {
    const OTHER = "/proj/b"
    const table: Record<string, any> = { ses_b: { directory: OTHER }, ses_here: { directory: DIR } }
    const h = harness({ lookup: async (sid: string) => table[sid] ?? null, sources: ["opencode", "plugins", "external"] })
    const ev = (type: string, directory: string | null, data: Record<string, unknown>) => ({ type, ...(directory ? { location: { directory } } : {}), data })
    stream(h.events, 100, "opencode.event", { type: "rpc.acme.job.done" }) // own project only (default)
    stream(h.events, 101, "opencode.event", { type: "rpc.acme.job.done", project: OTHER })
    stream(h.events, 102, "opencode.event", { type: "rpc.acme.*", project: "*", match: { status: "done", "result.ok": true } })
    stream(h.events, 103, "opencode.event", { type: "session.execution.failed", sessionID: "ses_b", project: OTHER })
    stream(h.events, 104, "opencode.event", { type: "session.*", sessionID: "ses_b" }) // own project only
    h.events.ingestOpenCode(ev("rpc.acme.job.done", DIR, { id: "a", status: "done", result: { ok: true } }))
    h.events.ingestOpenCode(ev("rpc.acme.job.done", OTHER, { id: "b", status: "done", result: { ok: true } }))
    h.events.ingestOpenCode(ev("rpc.acme.job.done", OTHER, { id: "c", status: "running", result: { ok: true } }))
    h.events.ingestOpenCode(ev("rpc.acme.job.done", "/proj/c", { id: "d", status: "done", result: { ok: false } }))
    h.events.ingestOpenCode(ev("session.execution.failed", null, { sessionID: "ses_b", error: "boom" }))
    h.events.ingestOpenCode(ev("rpc.acme.job.done", null, { id: "no-location", status: "done" }))
    await h.events.flush()
    const got = delivered(h.out)
    const by = (id: number) => got.filter((p) => p._meta?.["io.modelcontextprotocol/subscriptionId"] === id)
    const ids = (id: number) => by(id).map((p) => p.data.data.id ?? p.data.data.sessionID).sort()
    check("sin project: solo el proyecto propio, y los datos no llevan project", JSON.stringify(ids(100)) === '["a"]' && by(100)[0].data.project === undefined, ids(100))
    check("project con una ruta: ese proyecto, con su origen en los datos", JSON.stringify(ids(101)) === '["b","c"]' && by(101).every((p) => p.data.project === OTHER), ids(101))
    check('project "*" + match: todos los proyectos, solo los que cumplen la igualdad (ruta con puntos)', JSON.stringify(ids(102)) === '["a","b"]' && by(102).map((p) => p.data.project).sort().join() === `${DIR},${OTHER}`, ids(102))
    check("un evento de sesión sin location se localiza y llega al proyecto que se pidió", JSON.stringify(ids(103)) === '["ses_b"]' && by(103)[0].data.project === OTHER, by(103))
    check("un stream sin project no recibe nada de otro proyecto", by(104).length === 0 && !by(100).some((p) => p.data.data.id !== "a"))
    check("un evento de plugin sin location se descarta", !got.some((p) => p.data.data.id === "no-location"))
    check("el contenido pasa por la redacción como siempre", !JSON.stringify(by(103)).includes("SECRET"))
    check("rechazos: project relativo, match vacío o con objetos", !checkArgs("opencode.event", { type: "x.y", project: "rel/path" }).ok && !checkArgs("opencode.event", { type: "x.y", match: {} }).ok && !checkArgs("opencode.event", { type: "x.y", match: { a: { b: 1 } } }).ok)
    check("un glob de sesión vale con match.sessionID", checkArgs("opencode.event", { type: "session.*", match: { sessionID: "s" } }).ok)
    const missing = harness({ lookup: async () => null })
    stream(missing.events, 110, "opencode.event", { type: "session.execution.succeeded", sessionID: "ses_nope", project: OTHER })
    await new Promise((r) => setTimeout(r, 5))
    check("sessionID inexistente con project: el stream termina con un error claro", /does not exist/.test(missing.out.find((m) => m.id === 110 && m.error)?.error?.message ?? ""), missing.out)
  }

  console.log("\n13. Tipos de evento publicados")
  check("cuatro tipos con push", EVENT_TYPES.length === 4 && EVENT_TYPES.every((e: { delivery: string[] }) => e.delivery[0] === "push"))
}

await main()
console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)
