/**
 * Servidor MCP Events del daemon (daemon/mcp.ts) en proceso, con el cliente MCP oficial en
 * 2026-07-28, y luego el daemon de verdad (/v1/mcp, /v1/events). Desde 2.1 OpenCode no usa
 * esta ruta para las automations (lo sirve mcp/apex-events.ts por stdio, ver mcp-feed.test.ts);
 * se prueba aquí mientras el daemon la conserva. Como endpoints.test.ts, el túnel apunta a
 * una API inalcanzable: nunca toca el real.
 */

import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"

process.env.APEX_MCP_HEARTBEAT_MS = "200"
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createEventsServer, mcpPath, EVENT_NAME } = await import(`${APEX}/daemon/mcp.ts`)
/** Entrada remota del daemon (la que OpenCode usaba hasta 2.1; ya no la registra el plugin). */
const mcpConfig = (info: { port: number; token: string }, directory: string) => ({
  type: "remote" as const,
  url: `http://127.0.0.1:${info.port}${mcpPath(directory)}`,
  headers: { authorization: `Bearer ${info.token}` },
  oauth: false as const,
  codemode: false,
  protocol: "2026-07-28" as const,
})
const { daemonPaths } = await import(`${APEX}/daemon/shared.ts`)
const { ensureDaemon } = await import(`${APEX}/core/daemon-client.ts`)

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
const until = async (ok: () => boolean, ms = 3000) => {
  for (let waited = 0; waited < ms && !ok(); waited += 25) await sleep(25)
  return ok()
}

const EVENTS = "io.modelcontextprotocol/events"
const SUB = "io.modelcontextprotocol/subscriptionId"
type Note = { method: string; params: Record<string, any> }

/** Cliente MCP como el de OpenCode: era moderna fijada y la extensión Events declarada. */
async function connect(url: string, token: string) {
  const client = new Client(
    { name: "test", version: "1" },
    { capabilities: { extensions: { [EVENTS]: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } } as never,
  )
  const notes: Note[] = []
  client.fallbackNotificationHandler = async (note) => void notes.push(note as Note)
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  // El SDK oficial no expone el id de la petición (OpenCode lo parchea con onRequestId): el
  // stream es el del primer `active` con un subscriptionId nuevo (se abren de uno en uno).
  const known = new Set<unknown>()
  const open = async (params: Record<string, unknown>, expectActive = true) => {
    const controller = new AbortController()
    let id: unknown
    const done = client
      .request({ method: "events/stream", params } as never, z.any() as never, {
        signal: controller.signal,
        timeout: 1e9,
      } as never)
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
  return { client, notes, open }
}

console.log("servidor MCP Events (en proceso)")
const TOKEN = "t".repeat(48)
const DIR = "/proyecto/demo"
const events = createEventsServer({ version: "test", token: TOKEN, epoch: 111 })
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (request) => events.fetch(request) })
const base = `http://127.0.0.1:${server.port}`
try {
  const unauthorized = await fetch(`${base}${mcpPath(DIR)}`, { method: "POST", body: "{}" })
  check("sin token → 401", unauthorized.status === 401)
  const noDir = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{}" })
  check("sin directorio en la ruta → 404", noDir.status === 404)

  const mcp = await connect(`${base}${mcpPath(DIR)}`, TOKEN)
  check("negocia 2026-07-28 y anuncia Events", mcp.client.getProtocolEra() === "modern" && Boolean(mcp.client.getServerCapabilities()?.extensions?.[EVENTS]))
  const list = (await mcp.client.request({ method: "events/list", params: {} } as never, z.any() as never)) as { events: any[] }
  check("events/list: apex.event, push", list.events.length === 1 && list.events[0].name === EVENT_NAME && list.events[0].delivery.join() === "push", list)

  const all = await mcp.open({ name: EVENT_NAME, arguments: {} })
  const github = await mcp.open({ name: EVENT_NAME, arguments: { source: "github", type: "push" } })
  check("dos streams abiertos", await until(() => events.streams() === 2), events.streams())
  const active = all.mine().find((n) => n.method === "notifications/events/active")
  check("active con heartbeatMs y cursor del arranque", active?.params.heartbeatMs === 200 && String(active?.params.cursor).startsWith("111."), active)

  events.publish(DIR, { id: "gh-1", source: "github", type: "push", payload: { ref: "main" } })
  events.publish(DIR, { id: "st-1", source: "stripe", type: "charge.succeeded", payload: { amount: 1 } })
  events.publish("/otro/proyecto", { id: "x-1", source: "github", type: "push", payload: {} })
  check("sin filtro: los dos de este proyecto, en orden", await until(() => all.events().length === 2) && all.events().map((n) => n.params.eventId).join() === "gh-1,st-1", all.events())
  check("filtro source+type: solo gh-1", await until(() => github.events().length === 1) && github.events()[0]?.params.eventId === "gh-1", github.events())
  const first: Record<string, any> = all.events()[0]?.params ?? {}
  check(
    "evento: data {id, source, type, payload, receivedAt} y timestamp ISO",
    first.name === EVENT_NAME &&
      first.data.id === "gh-1" &&
      first.data.payload.ref === "main" &&
      first.data.receivedAt === first.timestamp &&
      /^\d{4}-\d\d-\d\dT/.test(first.timestamp),
    first,
  )
  check("otro proyecto no se cuela", !all.events().some((n) => n.params.eventId === "x-1"))
  check("heartbeats", await until(() => all.mine().some((n) => n.method === "notifications/events/heartbeat")))

  // Replay desde el cursor del primer evento: llega lo posterior.
  const cursor = first.cursor as string
  const resumed = await mcp.open({ name: EVENT_NAME, arguments: {}, cursor })
  check("replay desde cursor: solo st-1", await until(() => resumed.events().length === 1) && resumed.events()[0]?.params.eventId === "st-1", resumed.events())
  const foreign = await mcp.open({ name: EVENT_NAME, arguments: {}, cursor: "999.1" })
  await until(() => foreign.events().length === 2)
  const foreignActive = foreign.mine().find((n) => n.method === "notifications/events/active")
  check("cursor de otro arranque → truncated + lo que hay", foreignActive?.params.truncated === true && foreign.events().length === 2, foreign.mine())

  const unknown = await (await mcp.open({ name: "otro.evento" }, false)).done
  check("tipo desconocido → -32023", !unknown.ok && unknown.code === -32023, unknown)
  const badArgs = await (await mcp.open({ name: EVENT_NAME, arguments: { repo: "x" } }, false)).done
  check("argumento desconocido → -32602", !badArgs.ok && badArgs.code === -32602, badArgs)

  for (const stream of [all, github, resumed, foreign]) stream.close()
  check("cerrar los streams libera los listeners", await until(() => events.streams() === 0), events.streams())
  await mcp.client.close()
} catch (error) {
  check(`sin excepciones: ${String((error as Error).stack ?? error)}`, false)
} finally {
  await events.close()
  server.stop(true)
}

console.log("piezas")
{
  const config = mcpConfig({ port: 4321, token: "abc" }, DIR)
  check(
    "entrada remota del daemon: 2026-07-28, sin oauth ni codemode, URL del proyecto",
    config.type === "remote" &&
      config.protocol === "2026-07-28" &&
      config.oauth === false &&
      config.codemode === false &&
      config.url === `http://127.0.0.1:4321${mcpPath(DIR)}` &&
      config.headers.authorization === "Bearer abc",
    config,
  )
}

console.log("daemon (proceso real)")
const home = mkdtempSync(join(tmpdir(), "apex-mcp-test-"))
process.env.XDG_DATA_HOME = join(home, "xdg-data")
process.env.OPENTUNNEL_API = "http://127.0.0.1:9"
const paths = daemonPaths(join(home, "state"))
type DaemonClient = { info: { pid: number }; request: <T = any>(method: string, path: string, body?: unknown) => Promise<T> }
const ensure = ensureDaemon as (options: unknown) => Promise<DaemonClient | null>
let daemon: DaemonClient | null = null
try {
  daemon = await ensure({ version: "0.7.0", spawn: true, paths })
  const info = await daemon!.request<{ port: number; token: string }>("GET", "/v1/mcp")
  check("/v1/mcp: puerto y token", info.port > 0 && info.token.length >= 32, info)
  const stored = JSON.parse(readFileSync(paths.mcp, "utf8"))
  check("mcp.json guarda lo mismo", stored.port === info.port && stored.token === info.token)

  const config = mcpConfig(info, DIR)
  const mcp = await connect(config.url, info.token)
  const stream = await mcp.open({ name: EVENT_NAME, arguments: { source: "custom" } })
  const state = async () => daemon!.request<{ mcp: { streams: number }; ports: { mcp: number } }>("GET", "/v1/state")
  let streams = 0
  for (let i = 0; i < 40 && streams === 0; i++) {
    streams = (await state()).mcp.streams
    if (!streams) await sleep(50)
  }
  check("el daemon ve el stream", streams === 1)
  const posted = await daemon!.request<{ ok: boolean; streams: number }>("POST", "/v1/events", {
    directory: DIR,
    event: { id: "c-1", source: "custom", type: "build.done", payload: { ok: true } },
  })
  check("/v1/events → 202", posted.ok && posted.streams === 1, posted)
  check("…y llega al stream", await until(() => stream.events().length === 1) && stream.events()[0]?.params.data.type === "build.done", stream.events())
  const rejected = await daemon!.request("POST", "/v1/events", { directory: DIR, event: { source: "x" } }).then(() => false, () => true)
  check("/v1/events sin id/payload → 400", rejected)
  stream.close()
  await mcp.client.close()

  // Un daemon nuevo (plugin actualizado) reutiliza puerto y token: la entrada MCP sigue valiendo.
  const newer = await ensure({ version: "0.7.1", spawn: true, paths })
  const again = await newer!.request<{ port: number; token: string }>("GET", "/v1/mcp")
  check("tras reiniciar: mismo puerto y token", newer!.info.pid !== daemon!.info.pid && again.port === info.port && again.token === info.token, again)
  daemon = newer
} catch (error) {
  check(`sin excepciones: ${String((error as Error).stack ?? error)}`, false)
} finally {
  await daemon?.request("POST", "/v1/shutdown", {}).catch(() => undefined)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed) {
  try {
    console.log(readFileSync(paths.log, "utf8").split("\n").slice(-30).join("\n"))
  } catch {}
  process.exit(1)
}
process.exit(0)
