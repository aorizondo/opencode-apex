/**
 * Plugin side of the apex bridge (core/bridge-link.ts): the entry it registers, what it waits for, and the fallbacks.
 * Fake daemon client, fake files in a temp home. Nothing is started.
 */

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createBridgeLink, readBridgeInfo, bridgeRemoteEntry } = await import(`${APEX}/core/bridge-link.ts`)
const { daemonPaths } = await import(`${APEX}/daemon/shared.ts`)
const { parseBridgePath, bridgeMac } = await import(`${APEX}/daemon/bridge-id.ts`)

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

const KEY = "q".repeat(64)
const fresh = () => {
  const home = mkdtempSync(join(tmpdir(), "apex-link-"))
  return { home, paths: daemonPaths(home) }
}
const writeInfo = (paths: { mcp: string; bridge: string }, port = 4711) => {
  writeFileSync(paths.mcp, JSON.stringify({ port, token: "t".repeat(40) }))
  writeFileSync(paths.bridge, JSON.stringify({ key: KEY }))
}

function harness(options: { info?: boolean; forced?: "daemon" | "process"; ensure?: () => Promise<any>; mcpReply?: () => any; port?: number; reload?: null | (() => Promise<void>); retryMs?: number } = {}) {
  const { paths } = fresh()
  if (options.info !== false) writeInfo(paths, options.port)
  const calls = { ensure: 0, register: 0, reload: 0, requests: [] as string[], notices: [] as string[], logs: [] as string[] }
  let pid = 100
  const client = {
    info: { pid, port: 1, token: "x", version: "t", startedAt: 1 },
    request: async (_method: string, path: string) => {
      calls.requests.push(path)
      return options.mcpReply ? options.mcpReply() : { port: options.port ?? 4711, bridge: true }
    },
  }
  const link = createBridgeLink({
    paths,
    directory: "/proj/a",
    forced: options.forced ?? "daemon",
    sources: ["opencode", "external"],
    server: () => "http://127.0.0.1:4096",
    ensure: async () => {
      calls.ensure++
      return options.ensure ? options.ensure() : client
    },
    register: async () => void calls.register++,
    processEntry: () => ({ type: "local", command: ["x"] }),
    reload:
      options.reload === null
        ? null
        : async () => {
            calls.reload++
            await options.reload?.()
          },
    ...(options.retryMs !== undefined ? { retryMs: options.retryMs } : {}),
    notify: (text: string) => calls.notices.push(text),
    log: (text: string) => calls.logs.push(text),
    intervalMs: 50,
  })
  return { link, paths, calls, setPid: (value: number) => ((client.info as { pid: number }).pid = value) }
}

console.log("entrada remota")
{
  const h = harness()
  await h.link.start()
  const entry = h.link.entry() as any
  const parsed = parseBridgePath(new URL(entry.url).pathname)
  check("remota, 2026-07-28, sin oauth, sin pool", entry.type === "remote" && entry.protocol === "2026-07-28" && entry.oauth === false && entry.pool === false, entry)
  check("loopback y el puerto de mcp.json", entry.url.startsWith("http://127.0.0.1:4711/apex/"), entry.url)
  check("la ruta lleva carpeta, servidor y fuentes de ESTE proyecto", parsed?.identity.directory === "/proj/a" && parsed?.identity.server === "http://127.0.0.1:4096" && parsed?.identity.sources === "opencode,external")
  const secret = entry.headers.authorization.replace("Bearer ", "")
  check("el secreto va en la cabecera y no en la URL", secret === bridgeMac(KEY, parsed!.id) && !entry.url.includes(secret))
  check("ni la clave ni ningún password en la entrada", !JSON.stringify(entry).includes(KEY))
  check("no esperó al daemon (había ficheros)", h.calls.ensure === 0)
  check("readBridgeInfo lee puerto y clave", readBridgeInfo(h.paths)?.port === 4711 && readBridgeInfo(h.paths)?.key === KEY)
  const other = bridgeRemoteEntry({ port: 1, key: KEY }, { directory: "/proj/b", server: "http://127.0.0.1:4096", sources: "opencode,external" }) as any
  check("cada proyecto, su secreto", other.headers.authorization !== entry.headers.authorization)
}

console.log("primera vez en la máquina: espera al daemon una vez")
{
  const ref: { paths?: { mcp: string; bridge: string } } = {}
  // the fake daemon writes its files while it "starts"
  const ensure = async () => {
    await sleep(60)
    writeInfo(ref.paths!)
    return { info: { pid: 1, port: 1, token: "x", version: "t", startedAt: 1 }, request: async () => ({ port: 4711, bridge: true }) }
  }
  const slow = harness({ info: false, ensure })
  ref.paths = slow.paths
  const before = Date.now()
  await slow.link.start()
  check("espera a que el daemon escriba su clave y registra la entrada remota", (slow.link.entry() as any).type === "remote" && Date.now() - before >= 50, slow.link.mode())
  check("no hay aviso", slow.calls.notices.length === 0)
}

console.log("el daemon no arranca: respaldo por proceso, dicho una vez")
{
  const h = harness({ info: false, ensure: async () => null })
  await h.link.start()
  check("modo process y entrada local", h.link.mode() === "process" && (h.link.entry() as any).type === "local")
  check("un solo aviso, con el motivo", h.calls.notices.length === 1 && h.calls.notices[0]!.includes("local process per project"), h.calls.notices)
  const again = harness({ info: false, ensure: async () => { throw new Error("did not start") } })
  await again.link.start()
  check("si arrancar lanza, igual: respaldo y aviso", again.link.mode() === "process" && again.calls.notices.length === 1 && again.calls.notices[0]!.includes("did not start"))
}

console.log("ajuste interno: forzar el proceso")
{
  const h = harness({ forced: "process" })
  await h.link.start()
  const stop = h.link.watch()
  await sleep(80)
  check("entrada local, sin tocar el daemon ni avisar", (h.link.entry() as any).type === "local" && h.calls.ensure === 0 && h.calls.notices.length === 0)
  stop()
}

console.log("vigilancia")
{
  const h = harness()
  await h.link.start()
  h.link.entry()
  await h.link.tick()
  check("una ronda: daemon vivo, servidor registrado, /v1/mcp consultado", h.calls.ensure === 1 && h.calls.register === 1 && h.calls.requests.includes("/v1/mcp"))
  await h.link.tick()
  check("el servidor no se registra de nuevo si el daemon es el mismo", h.calls.register === 1)
  h.setPid(200)
  await h.link.tick()
  check("daemon nuevo (otro pid): se registra otra vez", h.calls.register === 2)
}
{
  const h = harness({ mcpReply: () => ({ port: 5555, bridge: true }) })
  await h.link.start()
  h.link.entry()
  await h.link.tick()
  check("el puerto cambió: recarga la config MCP una vez por ronda", h.calls.reload === 1 && h.calls.notices.length === 0, h.calls)
}
{
  const h = harness({ mcpReply: () => ({ port: 4711, bridge: false }) })
  await h.link.start()
  h.link.entry()
  await h.link.tick()
  check("una ronda fallida no cambia nada", h.link.mode() === "daemon")
  await h.link.tick()
  check("dos seguidas: respaldo por proceso, aviso único y la entrada remota se sustituye (recarga)", h.link.mode() === "process" && h.calls.notices.length === 1 && h.calls.reload === 1, h.calls)
  await h.link.tick()
  check("ya en respaldo no vuelve a avisar", h.calls.notices.length === 1)
}
{
  let up = false
  const h = harness({ ensure: async () => (up ? { info: { pid: 1, port: 1, token: "x", version: "t", startedAt: 1 }, request: async () => ({ port: 4711, bridge: true }) } : null) })
  await h.link.start()
  h.link.entry()
  await h.link.tick()
  up = true
  await h.link.tick()
  check("un tropiezo suelto (daemon que tarda) no provoca el respaldo", h.link.mode() === "daemon" && h.calls.notices.length === 0)
}
{
  const h = harness()
  await h.link.start()
  const stopA = h.link.watch()
  const h2 = harness()
  await h2.link.start()
  await sleep(180)
  check("la vigilancia corre sola mientras el plugin está cargado", h.calls.ensure >= 2, h.calls.ensure)
  stopA()
  const seen = h.calls.ensure
  await sleep(150)
  check("al descargar el plugin deja de vigilar", h.calls.ensure === seen, { seen, now: h.calls.ensure })
}

console.log("un arranque lento cuenta una vez, y se vuelve al daemon (P3)")
{
  let starts = 0
  let running: Promise<never> | null = null
  // As endpoints.ts does: whoever asks while the daemon starts shares that start.
  const start = async (): Promise<never> => {
    starts++
    await sleep(180)
    throw new Error("did not start")
  }
  const h = harness({ ensure: () => (running ??= start().finally(() => (running = null))) })
  await h.link.start()
  h.link.entry()
  const stop = h.link.watch() // a round every 50 ms, a start that hangs for 180 ms
  await sleep(230)
  check("un solo arranque fallido, con varias rondas encima, no pasa a process", h.link.mode() === "daemon" && h.calls.notices.length === 0, { starts, mode: h.link.mode() })
  await sleep(260)
  check("dos arranques seguidos, sí", h.link.mode() === "process" && starts >= 2 && h.calls.notices.length === 1, { starts, mode: h.link.mode() })
  stop()
}
{
  let up = false
  let tries = 0
  const h = harness({
    retryMs: 60,
    ensure: async () => {
      tries++
      return up ? { info: { pid: 1, port: 1, token: "x", version: "t", startedAt: 1 }, request: async () => ({ port: 4711, bridge: true }) } : null
    },
  })
  await h.link.start()
  h.link.entry()
  await h.link.tick()
  await h.link.tick()
  check("respaldo: la entrada es local", h.link.mode() === "process" && (h.link.entry() as any).type === "local")
  await h.link.tick()
  check("en respaldo no insiste antes de tiempo", tries === 2, tries)
  await sleep(80)
  await h.link.tick()
  check("prueba otra vez, falla y espera más", tries === 3 && h.link.mode() === "process", tries)
  up = true
  await sleep(140)
  await h.link.tick()
  check("el daemon vuelve: entrada remota otra vez, sin recargar OpenCode a mano ni otro aviso", h.link.mode() === "daemon" && (h.link.entry() as any).type === "remote" && h.calls.reload === 2 && h.calls.notices.length === 1, h.calls)
}
{
  let release!: () => void
  const h = harness({ ensure: () => new Promise((_, reject) => (release = () => reject(new Error("late")))) })
  await h.link.start()
  h.link.entry()
  const stop = h.link.watch()
  await sleep(10)
  stop()
  release()
  await sleep(10)
  check("una ronda que acaba tras descargar el proyecto no cambia nada", h.link.mode() === "daemon" && h.calls.reload === 0 && h.calls.notices.length === 0)
}

console.log("un OpenCode sin mcp.reload, o con uno que falla (P10)")
{
  const h = harness({ reload: null, mcpReply: () => ({ port: 5555, bridge: true }) })
  await h.link.start()
  h.link.entry()
  for (let i = 0; i < 3; i++) await h.link.tick()
  check("el puerto cambia: no cuenta como fallo del daemon y se dice qué hacer", h.link.mode() === "daemon" && h.calls.notices.every((n) => n.includes("Restart OpenCode")) && h.calls.notices.length > 0, h.calls.notices)
}
{
  const h = harness({ reload: null, ensure: async () => null })
  await h.link.start()
  h.link.entry()
  for (let i = 0; i < 3; i++) await h.link.tick()
  check("sin poder cambiar la entrada no dice que pasa a un proceso, y sigue vigilando", h.link.mode() === "daemon" && h.calls.ensure === 3 && !h.calls.notices.some((n) => n.includes("local process")), h.calls)
}
{
  const h = harness({ reload: async () => { throw new Error("reload failed") }, mcpReply: () => ({ port: 5555, bridge: true }) })
  await h.link.start()
  h.link.entry()
  for (let i = 0; i < 3; i++) await h.link.tick()
  check("una recarga que falla se reintenta y tampoco apaga el puente", h.link.mode() === "daemon" && h.calls.reload === 3 && h.calls.notices.length === 0, h.calls)
}

console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)
