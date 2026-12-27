/**
 * The apex bridge inside the REAL daemon process: the key file, a stable port and key across restarts and upgrades, the
 * entry the plugin builds working without registering anything, a taken port (the entry follows it), and the daemon staying
 * alive while a project holds its stream and leaving when the last one goes. Fake OpenCode server, own state directory.
 */

import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"

process.env.APEX_BRIDGE_GRACE_MS = "300"
process.env.APEX_BRIDGE_HEARTBEAT_MS = "200"
process.env.APEX_DAEMON_SWEEP_MS = "100"
process.env.APEX_DAEMON_IDLE_MINUTES = "0.03" // 1.8 s
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { daemonPaths } = await import(`${APEX}/daemon/shared.ts`)
const { ensureDaemon } = await import(`${APEX}/core/daemon-client.ts`)
const { readBridgeInfo, bridgeRemoteEntry } = await import(`${APEX}/core/bridge-link.ts`)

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
const until = async (ok: () => boolean | Promise<boolean>, ms = 5000) => {
  for (let waited = 0; waited < ms && !(await ok()); waited += 25) await sleep(25)
  return await ok()
}

const EVENTS = "io.modelcontextprotocol/events"
const SUB = "io.modelcontextprotocol/subscriptionId"
type Note = { method: string; params: Record<string, any> }

const PASSWORD = "pw-daemon-test"
const basic = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`
let feeds = 0
let feedOpen = 0
const enc = new TextEncoder()
const controllers = new Set<ReadableStreamDefaultController<Uint8Array>>()
const opencode = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (request.headers.get("authorization") !== basic) return new Response("no", { status: 401 })
    if (url.pathname === "/api/event") {
      feeds++
      feedOpen++
      let c!: ReadableStreamDefaultController<Uint8Array>
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            c = controller
            controllers.add(controller)
          },
          cancel() {
            controllers.delete(c)
            feedOpen--
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    }
    if (url.pathname === "/api/rpc/apex/redact") {
      const input = ((await request.json()) as { input: { events: Array<{ id: string; data: unknown }> } }).input
      return Response.json({ output: { events: input.events.map((e) => ({ id: e.id, data: e.data, truncated: false })) } })
    }
    if (url.pathname === "/api/rpc/apex-ui/plan.view") return Response.json({ output: { rootID: "r", plan: { markdown: "daemon plan" } } })
    return new Response("nf", { status: 404 })
  },
})
const SERVER = `http://127.0.0.1:${opencode.port}`
const emit = (event: unknown) => {
  for (const c of controllers) c.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`))
}

async function connect(entry: { url: string; headers: { authorization: string } }, listen = true) {
  const client = new Client(
    { name: "test", version: "1" },
    { capabilities: { extensions: { [EVENTS]: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } } as never,
  )
  const notes: Note[] = []
  client.fallbackNotificationHandler = async (note) => void notes.push(note as Note)
  await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }))
  if (listen) await (client as unknown as { listen: (f: object) => Promise<unknown> }).listen({ toolsListChanged: true })
  const open = async (params: Record<string, unknown>) => {
    const controller = new AbortController()
    void client.request({ method: "events/stream", params } as never, z.any() as never, { signal: controller.signal, timeout: 1e9 } as never).catch(() => undefined)
    let id: unknown
    await until(() => notes.some((n) => n.method === "notifications/events/active" && n.params._meta[SUB] !== undefined))
    id = notes.find((n) => n.method === "notifications/events/active")!.params._meta[SUB]
    const mine = () => notes.filter((n) => n.params?._meta?.[SUB] === id)
    return { close: () => controller.abort(), mine, events: () => mine().filter((n) => n.method === "notifications/events/event") }
  }
  return { client, notes, open }
}

const home = mkdtempSync(join(tmpdir(), "apex-bridge-daemon-"))
process.env.XDG_DATA_HOME = join(home, "xdg-data")
process.env.OPENTUNNEL_API = "http://127.0.0.1:9"
const paths = daemonPaths(join(home, "state"))
type DaemonClient = { info: { pid: number; port: number }; request: <T = any>(method: string, path: string, body?: unknown) => Promise<T> }
const ensure = ensureDaemon as (options: unknown) => Promise<DaemonClient | null>
const DIR = "/proj/daemon-a"
const DIR2 = "/proj/daemon-b"
const identity = (directory: string) => ({ directory, server: SERVER, sources: "opencode,external" })
let daemon: DaemonClient | null = null
const blockers: Array<ReturnType<typeof createServer>> = []

try {
  daemon = await ensure({ version: "0.8.0", spawn: true, paths })
  console.log("arranque")
  check("el daemon crea bridge.json (0600) con una clave", existsSync(paths.bridge) && (statSync(paths.bridge).mode & 0o777) === 0o600 && String(JSON.parse(readFileSync(paths.bridge, "utf8")).key).length >= 32)
  const info = readBridgeInfo(paths)!
  check("el plugin puede construir la entrada solo con los ficheros (sin hablar con el daemon)", info !== null && info.port > 0)
  const mcp = await daemon!.request<{ port: number; bridge: boolean }>("GET", "/v1/mcp")
  check("/v1/mcp dice que el puente está y el puerto coincide", mcp.bridge === true && mcp.port === info.port, mcp)
  await daemon!.request("POST", "/v1/server", { directory: DIR, target: { baseUrl: SERVER, password: { kind: "value", value: PASSWORD } } })
  await daemon!.request("POST", "/v1/server", { directory: DIR2, target: { baseUrl: SERVER, password: { kind: "value", value: PASSWORD } } })

  console.log("dos proyectos por el mismo puente")
  const entryA = bridgeRemoteEntry(info, identity(DIR))
  const entryB = bridgeRemoteEntry(info, identity(DIR2))
  const a = await connect(entryA)
  const b = await connect(entryB)
  const plan = (await a.client.request({ method: "tools/call", params: { name: "plan_view", arguments: {}, _meta: { "ai.opencode/sessionID": "ses_1" } } } as never, z.any() as never)) as { content: Array<{ text: string }> }
  check("plan_view por el daemon, con el password que el daemon conoce", plan.content[0]?.text === "daemon plan", plan)
  const state0 = await daemon!.request<{ bridge: { projects: number; feeds: number; connections: number } }>("GET", "/v1/state")
  check("en reposo: 0 feeds hacia OpenCode, un stream HTTP por proyecto cargado", feeds === 0 && state0.bridge.feeds === 0 && state0.bridge.connections >= 2, { feeds, bridge: state0.bridge })
  const sa = await a.open({ name: "opencode.event", arguments: { type: "session.created" } })
  const sb = await b.open({ name: "opencode.event", arguments: { type: "session.created" } })
  check("una suscripción abre UN feed, compartido", (await until(() => feeds === 1)) && feedOpen === 1, { feeds })
  emit({ type: "session.created", location: { directory: DIR }, data: { sessionID: "x", who: "a" } })
  emit({ type: "session.created", location: { directory: DIR2 }, data: { sessionID: "y", who: "b" } })
  check("cada proyecto, solo lo suyo", (await until(() => sa.events().length === 1 && sb.events().length === 1)) && sa.events()[0]?.params.data.data.who === "a" && sb.events()[0]?.params.data.data.who === "b")
  const bad = await fetch(entryA.url, { method: "POST", headers: { authorization: entryB.headers.authorization, "content-type": "application/json" }, body: "{}" })
  check("el secreto de B en la ruta de A → 403", bad.status === 403)
  const noKey = await fetch(entryA.url.replace(/\/apex\/.*/, "/apex/AAAA"), { method: "POST", headers: { authorization: entryA.headers.authorization }, body: "{}" })
  check("una ruta inventada no abre nada", noKey.status === 404 || noKey.status === 403)

  console.log("el daemon sigue vivo mientras haya proyectos cargados")
  await sleep(3500)
  check("pasado el doble del tiempo de inactividad sigue arriba (los streams HTTP de los proyectos lo sostienen)", (await daemon!.request<{ pid: number }>("GET", "/v1/health")).pid === daemon!.info.pid)

  console.log("reinicio del daemon: misma clave, mismo puerto, sin registrar nada")
  const lastCursor = sa.events().at(-1)!.params.cursor as string
  const oldPid = daemon!.info.pid
  await daemon!.request("POST", "/v1/shutdown", {})
  check("al caer el daemon, el feed de OpenCode se cierra", await until(() => feedOpen === 0))
  daemon = await ensure({ version: "0.8.0", spawn: true, paths })
  const info2 = readBridgeInfo(paths)!
  check("proceso nuevo, mismo puerto y misma clave", daemon!.info.pid !== oldPid && info2.port === info.port && info2.key === info.key)
  const a2 = await connect(bridgeRemoteEntry(info2, identity(DIR)))
  const plan2 = (await a2.client.request({ method: "tools/call", params: { name: "plan_view", arguments: {}, _meta: { "ai.opencode/sessionID": "ses_1" } } } as never, z.any() as never)) as { content: Array<{ text: string }> }
  check("la entrada de antes sigue valiendo, y las vistas funcionan (el password salió del registro guardado)", plan2.content[0]?.text === "daemon plan", plan2)
  const resumed = await a2.open({ name: "opencode.event", arguments: { type: "session.created" }, cursor: lastCursor, maxAgeMs: 3_600_000 })
  check("reabre desde su último cursor: truncated (lo del hueco no se leyó)", resumed.mine().find((n) => n.method === "notifications/events/active")?.params.truncated === true)
  check("el feed vuelve a abrirse una vez", await until(() => feedOpen === 1))
  emit({ type: "session.created", location: { directory: DIR }, data: { sessionID: "z", who: "a2" } })
  check("y entrega", await until(() => resumed.events().length === 1))

  console.log("actualización de versión: el daemon nuevo toma el relevo con la misma entrada")
  const older = daemon!.info.pid
  resumed.close()
  await a2.client.close().catch(() => undefined)
  daemon = await ensure({ version: "0.8.1", spawn: true, paths })
  const info3 = readBridgeInfo(paths)!
  check("daemon más nuevo: otro pid, mismo puerto y clave", daemon!.info.pid !== older && info3.port === info.port && info3.key === info.key)
  const a3 = await connect(bridgeRemoteEntry(info3, identity(DIR)), false)
  check("la entrada sin cambios conecta", a3.client.getProtocolEra() === "modern")
  await a3.client.close().catch(() => undefined)

  console.log("el puerto está ocupado al arrancar: el daemon toma otro y la entrada se reconstruye con él")
  await daemon!.request("POST", "/v1/shutdown", {})
  await until(() => feedOpen === 0)
  await sleep(300)
  const squatter = createServer()
  blockers.push(squatter)
  await new Promise<void>((resolve, reject) => squatter.once("error", reject).listen(info.port, "127.0.0.1", resolve))
  daemon = await ensure({ version: "0.8.1", spawn: true, paths })
  const info4 = readBridgeInfo(paths)!
  check("puerto distinto, misma clave", info4.port !== info.port && info4.key === info.key, { old: info.port, now: info4.port })
  const a4 = await connect(bridgeRemoteEntry(info4, identity(DIR)), false)
  check("la entrada nueva (puerto nuevo) conecta", a4.client.getProtocolEra() === "modern")
  await a4.client.close().catch(() => undefined)
  squatter.close()

  console.log("al soltar el último proyecto, el daemon puede salir por inactividad")
  sa.close()
  sb.close()
  await a.client.close().catch(() => undefined)
  await b.client.close().catch(() => undefined)
  const gone = await until(async () => (await fetch(`http://127.0.0.1:${daemon!.info.port}/v1/health`).then(() => false, () => true)), 12_000)
  check("sin proyectos cargados ni nada que mantener, el daemon sale solo", gone)
} catch (error) {
  check(`sin excepciones: ${String((error as Error).stack ?? error)}`, false)
} finally {
  for (const blocker of blockers) blocker.close()
  await daemon?.request("POST", "/v1/shutdown", {}).catch(() => undefined)
  opencode.stop(true)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed) {
  try {
    console.log(readFileSync(paths.log, "utf8").split("\n").slice(-30).join("\n"))
  } catch {}
  process.exit(1)
}
process.exit(0)
