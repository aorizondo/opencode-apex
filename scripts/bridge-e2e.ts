#!/usr/bin/env bun
/**
 * End-to-end check of the apex MCP bridge against a REAL OpenCode server (`opencode serve`), isolated: its own HOME, XDG
 * folders and apex daemon home, a free port, and a mock OpenAI-compatible model (no paid model, no network). The plugin is
 * this checkout. Automations are created the way OpenCode requires, from a model tool call (Code Mode `execute`), by a mock
 * model that answers the first prompt with that tool call; the actions are of type `code` (no model runs when they fire).
 *
 *   bun scripts/bridge-e2e.ts [--cli /usr/share/opencode/opencode-cli] [--projects 3] [--quick] [--measure] [--keep]
 *   (--only-evict, --only-fallback, --only-off, --only-port and --only-callbacks run one of the last scenarios alone; --quick skips them)
 *
 * Checks (printed one per line, non-zero exit on a failure):
 *   - the apex MCP server of every project is REMOTE to the daemon, and no per-project process exists;
 *   - an OpenCode event fires only its own project's automation; a webhook (daemon → events.ingest → bus) fires its own;
 *   - the daemon is killed in the middle: the plugin starts it again and the same automations keep firing;
 *   - the OpenCode server is restarted in the middle: the watchers resume and keep firing;
 *   - the daemon is down when OpenCode starts; a folder OpenCode unloads (location_idle_timeout); a daemon that cannot start
 *     (fallback to one process per project, said once); the module off with automations on `apex` (one notice);
 *   - callbacks that arrive while the daemon comes back, with an event automation reconnecting before the callback one: none is lost.
 * `--measure` instead loads 8 projects in both modes (daemon bridge, one process per project) and prints memory and load time.
 * It kills only what it started.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(`--${name}`)
const option = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 && args[at + 1] ? args[at + 1]! : fallback
}
const CLI = option("cli", "/usr/share/opencode/opencode-cli")
const PROJECTS = Number(option("projects", "3"))
const PLUGIN = resolve(new URL("..", import.meta.url).pathname)
const PASSWORD = "e2e-password-only"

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
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const until = async (ok: () => boolean | Promise<boolean>, ms = 15_000, step = 100) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await ok()) return true
    await sleep(step)
  }
  return await ok()
}
const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createServer()
    probe.once("error", fail)
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => done(port))
    })
  })

// --- Mock model --------------------------------------------------------------------------
function startMockModel(port: number) {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (!url.pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 })
      const body = (await request.json()) as { messages: Array<{ role: string; content: unknown }> }
      const text = (message: { content: unknown }) =>
        typeof message.content === "string" ? message.content : Array.isArray(message.content) ? message.content.map((part: { text?: string }) => part.text ?? "").join("") : ""
      const last = body.messages[body.messages.length - 1]!
      const user = [...body.messages].reverse().find((message) => message.role === "user")
      const marker = /APEXCODE:([A-Za-z0-9+/=]+)/.exec(user ? text(user) : "")
      const enc = new TextEncoder()
      const chunk = (delta: object, finish: string | null = null) =>
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      const parts: string[] = []
      if (marker && last.role !== "tool" && !text(body.messages[0]!).includes("name conversations")) {
        requests.push("tool-call")
        const code = Buffer.from(marker[1]!, "base64").toString("utf8")
        parts.push(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_e2e", type: "function", function: { name: "execute", arguments: JSON.stringify({ code }) } }] }))
        parts.push(chunk({}, "tool_calls"))
      } else {
        parts.push(chunk({ role: "assistant", content: "ok" }))
        parts.push(chunk({}, "stop"))
      }
      parts.push("data: [DONE]\n\n")
      return new Response(new ReadableStream({ start: (c) => (parts.forEach((part) => c.enqueue(enc.encode(part))), c.close()) }), { headers: { "content-type": "text/event-stream" } })
    },
  })
  return { requests, port: server.port as number, stop: () => server.stop(true) }
}

// --- One isolated OpenCode instance ---------------------------------------------------------
interface Instance {
  readonly root: string
  readonly home: string
  readonly env: Record<string, string>
  readonly port: number
  readonly base: string
  readonly daemonHome: string
  server: ChildProcess | null
  start(): Promise<void>
  stop(): Promise<void>
}

function makeInstance(root: string, port: number, modelPort: number, apexOptions: Record<string, unknown>, extraConfig: Record<string, unknown> = {}): Instance {
  const dirs = Object.fromEntries(["home", "config", "data", "state", "cache", "tmp"].map((name) => [name, join(root, name)]))
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  const config = {
    ...extraConfig,
    plugins: [{ package: PLUGIN, options: apexOptions }],
    permission: { "*": "allow" },
    providers: {
      mock: {
        name: "Mock",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${modelPort}/v1`, apiKey: "x" },
        models: { m: { name: "m", capabilities: { tools: true }, limit: { context: 100000, output: 4000 } } },
      },
    },
  }
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dirs.home!,
    XDG_CONFIG_HOME: dirs.config!,
    XDG_DATA_HOME: dirs.data!,
    XDG_STATE_HOME: dirs.state!,
    XDG_CACHE_HOME: dirs.cache!,
    TMPDIR: dirs.tmp!,
    OPENCODE_SERVER_PASSWORD: PASSWORD,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    APEX_BRIDGE_WATCH_MS: "1000",
    OPENTUNNEL_API: "http://127.0.0.1:9",
  }
  const instance: Instance = {
    root,
    home: dirs.home!,
    env,
    port,
    base: `http://127.0.0.1:${port}`,
    daemonHome: join(dirs.state!, "opencode-apex"),
    server: null,
    async start() {
      const child = spawn(CLI, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { env, cwd: root, stdio: ["ignore", "pipe", "pipe"] })
      instance.server = child
      const log: string[] = []
      child.stdout?.on("data", (data) => log.push(String(data)))
      child.stderr?.on("data", (data) => log.push(String(data)))
      writeFileSync(join(root, "server.log"), "")
      child.on("exit", () => writeFileSync(join(root, "server.log"), log.join("")))
      const ready = await until(async () => fetch(`${instance.base}/api/info`, { headers: { authorization: basic } }).then((r) => r.ok, () => false), 30_000)
      if (!ready) throw new Error(`opencode serve did not start on ${port}`)
    },
    async stop() {
      const child = instance.server
      instance.server = null
      if (!child || child.exitCode !== null) return
      child.kill("SIGTERM")
      await until(() => child.exitCode !== null || child.signalCode !== null, 10_000)
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    },
  }
  return instance
}

const basic = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`
const loc = (directory: string) => `location%5Bdirectory%5D=${encodeURIComponent(directory)}`

async function api<T = any>(instance: Instance, method: string, path: string, directory: string | null, body?: unknown): Promise<T> {
  const url = `${instance.base}${path}${directory ? `${path.includes("?") ? "&" : "?"}${loc(directory)}` : ""}`
  const response = await fetch(url, { method, headers: { authorization: basic, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) })
  const text = await response.text()
  try {
    return JSON.parse(text) as T
  } catch {
    return { error: text, status: response.status } as T
  }
}

function daemonOf(instance: Instance): { pid: number; port: number; token: string } | null {
  try {
    return JSON.parse(readFileSync(join(instance.daemonHome, "daemon.json"), "utf8"))
  } catch {
    return null
  }
}
async function daemonCall<T = any>(instance: Instance, method: string, path: string, body?: unknown): Promise<T | null> {
  const info = daemonOf(instance)
  if (!info) return null
  return fetch(`http://127.0.0.1:${info.port}${path}`, { method, headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000) }).then(
    (r) => r.json() as Promise<T>,
    () => null,
  )
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const rssKb = (pid: number) => {
  try {
    return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0)
  } catch {
    return 0
  }
}
/** Processes (any user's) whose command line mentions this instance's folders: only ours, never the person's. */
function ownProcesses(root: string): Array<{ pid: number; cmd: string; rss: number }> {
  const found: Array<{ pid: number; cmd: string; rss: number }> = []
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const environ = readFileSync(`/proc/${name}/environ`, "utf8")
      if (!environ.includes(`HOME=${join(root, "home")}\0`)) continue
      const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8").replaceAll("\0", " ").trim()
      found.push({ pid: Number(name), cmd, rss: rssKb(Number(name)) })
    } catch {
      // not ours or gone
    }
  }
  return found
}

const b64 = (text: string) => Buffer.from(text).toString("base64")

/** A session whose first prompt makes the mock model call Code Mode `execute` with `code`. */
async function runCode(instance: Instance, directory: string, code: string): Promise<any> {
  const created = await api(instance, "POST", "/api/session", null, { location: { directory }, model: { id: "m", providerID: "mock" } })
  const id = created?.data?.id as string
  await api(instance, "POST", `/api/session/${id}/prompt`, null, { text: `APEXCODE:${b64(code)}` })
  await until(async () => {
    const messages = await api(instance, "GET", `/api/session/${id}/message`, null)
    return (messages?.data ?? []).some((item: any) => item.type === "idle")
  }, 30_000)
  return api(instance, "GET", `/api/session/${id}/message`, null)
}

const automationCode = (name: string, trigger: object) =>
  `return await tools.automation.create({ name: ${JSON.stringify(name)}, trigger: ${JSON.stringify(trigger)}, action: { type: "code", code: "return { state: { n: (input.state && input.state.n || 0) + 1, last: input.event && input.event.data } }" } })`

async function automations(instance: Instance, directory: string): Promise<any[]> {
  const list = await api(instance, "GET", "/api/experimental/automation", directory)
  return Array.isArray(list?.data) ? list.data : []
}
const countOf = (automation: any): number => Number(automation?.state?.n ?? automation?.schedule?.state?.n ?? 0)

async function main() {
  const root = mkdtempSync(join(tmpdir(), "apex-bridge-e2e-"))
  const modelPort = await freePort()
  const model = startMockModel(modelPort)
  const instance = makeInstance(join(root, "a"), await freePort(), modelPort, {})
  const projects = Array.from({ length: PROJECTS }, (_, index) => {
    const dir = join(root, `project-${index + 1}`)
    mkdirSync(dir, { recursive: true })
    return dir
  })
  let daemonPid = 0
  try {
    if (flag("measure")) return await measure(root, modelPort)
    if (flag("only-fallback")) {
      await fallback(root, modelPort)
      console.log(`\n${passed} ok, ${failed} fallos`)
      process.exit(failed ? 1 : 0)
    }
    if (flag("only-port")) {
      await portMoved(root, modelPort)
      console.log(`\n${passed} ok, ${failed} fallos`)
      process.exit(failed ? 1 : 0)
    }
    if (flag("only-off")) {
      await moduleOff(root, modelPort)
      console.log(`\n${passed} ok, ${failed} fallos`)
      process.exit(failed ? 1 : 0)
    }
    if (flag("only-callbacks")) {
      await callbacksAfterRestart(root, modelPort)
      console.log(`\n${passed} ok, ${failed} fallos`)
      process.exit(failed ? 1 : 0)
    }
    if (flag("only-evict")) {
      await eviction(root, modelPort)
      console.log(`\n${passed} ok, ${failed} fallos`)
      process.exit(failed ? 1 : 0)
    }

    console.log("1. arranque y proyectos")
    const t0 = Date.now()
    await instance.start()
    console.log(`  (servidor listo en ${Date.now() - t0} ms)`)
    for (const dir of projects) await api(instance, "GET", "/api/mcp", dir)
    const connected = async (dir: string) => {
      const mcp = await api(instance, "GET", "/api/mcp", dir)
      return (mcp?.data ?? []).some((item: any) => JSON.stringify(item).includes("apex") && JSON.stringify(item).includes("connected"))
    }
    const allConnected = await until(async () => (await Promise.all(projects.map(connected))).every(Boolean), 60_000, 250)
    console.log(`  (apex conectado en los ${PROJECTS} proyectos a los ${Date.now() - t0} ms de arrancar)`)
    check("el servidor MCP apex de cada proyecto está conectado", allConnected, await api(instance, "GET", "/api/mcp", projects[0]!))
    const entry = JSON.stringify(await api(instance, "GET", "/api/mcp", projects[0]!))
    check("el listado de MCP no muestra ningún secreto del puente (ni cabeceras, ni claves)", !/authorization|bearer|secret|[0-9a-f]{64}/i.test(entry), entry.slice(0, 200))
    check("sin proceso por proyecto: ninguna child mcp/apex-events.ts", !ownProcesses(instance.root).some((p) => p.cmd.includes("apex-events.ts")), ownProcesses(instance.root).map((p) => p.cmd.slice(-60)))
    const upAndBridged = await until(async () => (await daemonCall(instance, "GET", "/v1/state"))?.bridge?.projects >= PROJECTS, 30_000)
    const state0 = await daemonCall(instance, "GET", "/v1/state")
    daemonPid = daemonOf(instance)?.pid ?? 0
    check("el daemon está arriba, con el puente y un proyecto por carpeta", upAndBridged && state0?.bridge?.ready === true && daemonPid > 0, state0?.bridge)
    check("en reposo: ninguna conexión al feed de OpenCode", state0?.bridge?.feeds === 0, state0?.bridge)

    console.log("2. automatizaciones creadas por una llamada de herramienta del modelo (Code Mode)")
    for (const [index, dir] of projects.entries()) {
      const n = index + 1
      await runCode(instance, dir, automationCode(`ev-${n}`, { type: "event", server: "apex", event: "opencode.event", args: { type: "session.created" } }))
      await runCode(instance, dir, automationCode(`wh-${n}`, { type: "event", server: "apex", event: "apex.event", args: { source: `e2e-${n}` } }))
    }
    for (const [index, dir] of projects.entries()) {
      const list = await automations(instance, dir)
      check(`proyecto ${index + 1}: 2 automatizaciones de evento sobre el servidor apex`, list.filter((a) => a.trigger?.server === "apex" || a.schedule?.trigger?.server === "apex").length >= 2, list.map((a) => a.name))
    }
    check("el modelo simulado hizo las llamadas a execute", model.requests.filter((r) => r === "tool-call").length === projects.length * 2, model.requests)
    const subscribed = await until(async () => ((await daemonCall(instance, "GET", "/v1/state"))?.bridge?.streams ?? 0) >= projects.length * 2, 20_000)
    const state1 = await daemonCall(instance, "GET", "/v1/state")
    check("el daemon tiene una suscripción por automatización y UN feed hacia este servidor", subscribed && state1.bridge.feeds === 1 && state1.bridge.servers.length === 1, state1?.bridge)

    console.log("3. evento de OpenCode → automatización (solo la del proyecto)")
    const before = await Promise.all(projects.map(async (dir) => (await automations(instance, dir)).map(countOf)))
    void before
    const countFor = async (dir: string, name: string) => countOf((await automations(instance, dir)).find((a) => a.name === name))
    const base = await Promise.all(projects.map((dir, i) => countFor(dir, `ev-${i + 1}`)))
    await api(instance, "POST", "/api/session", null, { location: { directory: projects[0]! }, title: "trigger p1" })
    check("la del proyecto 1 se dispara", await until(async () => (await countFor(projects[0]!, "ev-1")) > base[0]!, 20_000), await countFor(projects[0]!, "ev-1"))
    await sleep(1500)
    const others = await Promise.all(projects.slice(1).map((dir, i) => countFor(dir, `ev-${i + 2}`)))
    check("las de los demás proyectos no", others.every((count, i) => count === base[i + 1]), { others, base })

    console.log("4. webhook → automatización")
    const hook = await daemonCall<{ route: string; secretFile: string }>(instance, "POST", "/v1/webhooks", { directory: projects[1]!, name: "e2e-hook", provider: "token", source: "e2e-2" })
    const secret = readFileSync(hook!.secretFile, "utf8").trim()
    const hooksPort = (await daemonCall(instance, "GET", "/v1/state"))!.ports.hooks as number
    const baseWh = await countFor(projects[1]!, "wh-2")
    const post = await fetch(`http://127.0.0.1:${hooksPort}/`, { method: "POST", headers: { host: `${hook!.route}.local`, "x-apex-token": secret, "content-type": "application/json" }, body: JSON.stringify({ event: "build.done", ok: true }) })
    check("el webhook verificado se acepta (202)", post.status === 202, post.status)
    check("dispara la automatización apex.event de su proyecto", await until(async () => (await countFor(projects[1]!, "wh-2")) > baseWh, 20_000), await countFor(projects[1]!, "wh-2"))
    const noToken = await fetch(`http://127.0.0.1:${hooksPort}/`, { method: "POST", headers: { host: `${hook!.route}.local`, "content-type": "application/json" }, body: "{}" })
    check("sin token el webhook se rechaza (401) y no dispara", noToken.status === 401)

    console.log("5. el daemon cae en medio")
    const killedAt = Date.now()
    if (!(daemonPid > 1)) throw new Error("no daemon pid to kill")
    process.kill(daemonPid, "SIGKILL")
    check("el daemon ya no está", await until(() => !alive(daemonPid), 5000))
    const back = await until(async () => {
      const info = daemonOf(instance)
      return Boolean(info && info.pid !== daemonPid && alive(info.pid) && (await daemonCall(instance, "GET", "/v1/health")))
    }, 30_000, 200)
    console.log(`  (el plugin lo arrancó otra vez en ${Date.now() - killedAt} ms)`)
    check("el plugin lo arranca otra vez solo (vigilancia)", back)
    daemonPid = daemonOf(instance)?.pid ?? 0
    const reconnected = await until(async () => ((await daemonCall(instance, "GET", "/v1/state"))?.bridge?.streams ?? 0) >= projects.length * 2, 60_000, 250)
    console.log(`  (suscripciones restablecidas en ${Date.now() - killedAt} ms desde la caída)`)
    check("OpenCode reconecta y reabre cada suscripción desde su cursor", reconnected, (await daemonCall(instance, "GET", "/v1/state"))?.bridge)
    const afterDaemon = await Promise.all(projects.map((dir, i) => countFor(dir, `ev-${i + 1}`)))
    await api(instance, "POST", "/api/session", null, { location: { directory: projects[2] ?? projects[0]! }, title: "after daemon restart" })
    const idx = projects[2] ? 2 : 0
    check("un evento nuevo dispara la automatización tras el reinicio del daemon", await until(async () => (await countFor(projects[idx]!, `ev-${idx + 1}`)) > afterDaemon[idx]!, 30_000), await countFor(projects[idx]!, `ev-${idx + 1}`))
    const hook2Base = await countFor(projects[1]!, "wh-2")
    const post2 = await fetch(`http://127.0.0.1:${(await daemonCall(instance, "GET", "/v1/state"))!.ports.hooks}/`, { method: "POST", headers: { host: `${hook!.route}.local`, "x-apex-token": secret, "content-type": "application/json" }, body: JSON.stringify({ again: true }) })
    check("el webhook sigue funcionando tras el reinicio (registro guardado)", post2.status === 202 && (await until(async () => (await countFor(projects[1]!, "wh-2")) > hook2Base, 30_000)))

    console.log("6. el servidor de OpenCode se reinicia en medio")
    const restartAt = Date.now()
    await instance.stop()
    check("el servidor paró", instance.server === null)
    await instance.start()
    console.log(`  (servidor otra vez listo en ${Date.now() - restartAt} ms)`)
    for (const dir of projects) await api(instance, "GET", "/api/mcp", dir)
    const resumed = await until(async () => ((await daemonCall(instance, "GET", "/v1/state"))?.bridge?.streams ?? 0) >= projects.length * 2, 90_000, 500)
    console.log(`  (suscripciones restablecidas en ${Date.now() - restartAt} ms desde la parada)`)
    check("las automatizaciones se reabren solas (vigilantes retomados)", resumed, (await daemonCall(instance, "GET", "/v1/state"))?.bridge)
    const afterRestart = await countFor(projects[0]!, "ev-1")
    await api(instance, "POST", "/api/session", null, { location: { directory: projects[0]! }, title: "after server restart" })
    check("un evento nuevo dispara la automatización tras reiniciar OpenCode", await until(async () => (await countFor(projects[0]!, "ev-1")) > afterRestart, 30_000), await countFor(projects[0]!, "ev-1"))
    const state2 = await daemonCall(instance, "GET", "/v1/state")
    check("sigue siendo UN feed (el de la conexión nueva) y sin procesos por proyecto", state2?.bridge?.feeds === 1 && !ownProcesses(instance.root).some((p) => p.cmd.includes("apex-events.ts")), state2?.bridge)

    console.log("7. el daemon NO está arriba cuando OpenCode arranca")
    await instance.stop()
    const lastDaemon = daemonOf(instance)?.pid ?? 0
    if (lastDaemon > 1) process.kill(lastDaemon, "SIGKILL")
    check("sin daemon", await until(() => !alive(lastDaemon), 5000))
    const coldAt = Date.now()
    await instance.start()
    for (const dir of projects) await api(instance, "GET", "/api/mcp", dir)
    const coldConnected = await until(async () => (await Promise.all(projects.map(connected))).every(Boolean), 90_000, 250)
    console.log(`  (apex conectado en los ${PROJECTS} proyectos a los ${Date.now() - coldAt} ms, con el daemon arrancado por el plugin en segundo plano)`)
    check("OpenCode conecta solo: el plugin arrancó el daemon sin retrasar su carga y el cliente MCP reintentó", coldConnected)
    const coldSubs = await until(async () => ((await daemonCall(instance, "GET", "/v1/state"))?.bridge?.streams ?? 0) >= projects.length * 2, 90_000, 500)
    console.log(`  (suscripciones restablecidas a los ${Date.now() - coldAt} ms)`)
    check("y las automatizaciones retoman sus suscripciones", coldSubs, (await daemonCall(instance, "GET", "/v1/state"))?.bridge)
    const coldBase = await countFor(projects[0]!, "ev-1")
    await api(instance, "POST", "/api/session", null, { location: { directory: projects[0]! }, title: "after cold start" })
    check("un evento nuevo dispara la automatización", await until(async () => (await countFor(projects[0]!, "ev-1")) > coldBase, 30_000))
  } catch (error) {
    check(`sin excepciones: ${String((error as Error).stack ?? error)}`, false)
  } finally {
    await instance.stop()
    const info = daemonOf(instance)
    if (info && alive(info.pid)) process.kill(info.pid, "SIGTERM")
    model.stop()
    if (!flag("keep")) rmSync(root, { recursive: true, force: true })
    else console.log(`(carpeta conservada: ${root})`)
  }
  if (!flag("quick")) {
    const extraRoot = mkdtempSync(join(tmpdir(), "apex-bridge-e2e-"))
    const extraModel = startMockModel(await freePort())
    try {
      await eviction(extraRoot, extraModel.port)
      await fallback(extraRoot, extraModel.port)
      await moduleOff(extraRoot, extraModel.port)
      await portMoved(extraRoot, extraModel.port)
      await callbacksAfterRestart(extraRoot, extraModel.port)
    } finally {
      extraModel.stop()
      rmSync(extraRoot, { recursive: true, force: true })
    }
  }
  console.log(`\n${passed} ok, ${failed} fallos`)
  process.exit(failed ? 1 : 0)
}

// --- A project's plugins are unloaded after a while idle (60 min in OpenCode; 5 s here) ---------------------------------
async function eviction(root: string, modelPort: number) {
  console.log("8. OpenCode descarga la carpeta tras un rato inactiva (location_idle_timeout 5 s; barrido de OpenCode cada minuto)")
  const instance = makeInstance(join(root, "evict"), await freePort(), modelPort, {}, { experimental: { location_idle_timeout: "5 seconds" } })
  const idle = join(root, "idle-project")
  const watched = join(root, "watched-project")
  mkdirSync(idle, { recursive: true })
  mkdirSync(watched, { recursive: true })
  try {
    await instance.start()
    await api(instance, "GET", "/api/mcp", idle)
    await api(instance, "GET", "/api/mcp", watched)
    await runCode(instance, watched, automationCode("ev-w", { type: "event", server: "apex", event: "opencode.event", args: { type: "session.created" } }))
    const connections = async () => (await daemonCall(instance, "GET", "/v1/state"))?.bridge?.connections as number | undefined
    await until(async () => ((await connections()) ?? 0) >= 2, 30_000)
    const before = (await connections()) ?? 0
    check("dos carpetas cargadas con su stream HTTP abierto en el daemon", before >= 2, before)
    const dropped = await until(async () => ((await connections()) ?? before) < before, 150_000, 1000)
    check("la carpeta inactiva sin automatizaciones se descarga: su conexión desaparece del daemon", dropped, await connections())
    const kept = await daemonCall(instance, "GET", "/v1/state")
    check("la carpeta con una automatización activa NO se descarga (OpenCode la retiene) y conserva su suscripción", (kept?.bridge?.streams ?? 0) >= 1 && (kept?.bridge?.connections ?? 0) >= 1, kept?.bridge)
    await api(instance, "GET", "/api/mcp", idle)
    const back = await until(async () => ((await connections()) ?? 0) >= before, 60_000, 500)
    check("al volver a usar la carpeta descargada se recarga el plugin y el puente reconecta", back, await connections())
    const baseW = Number(((await automations(instance, watched)).find((a) => a.name === "ev-w") as any)?.state?.n ?? 0)
    await api(instance, "POST", "/api/session", null, { location: { directory: watched }, title: "after eviction" })
    check("y la automatización de la carpeta retenida sigue disparando", await until(async () => Number(((await automations(instance, watched)).find((a) => a.name === "ev-w") as any)?.state?.n ?? 0) > baseW, 30_000))
  } catch (error) {
    check(`sin excepciones: ${String((error as Error).stack ?? error)}`, false)
  } finally {
    await instance.stop()
    const info = daemonOf(instance)
    if (info && alive(info.pid)) process.kill(info.pid, "SIGTERM")
  }
}

// --- The daemon cannot start: the project falls back to one process, and automations still work ----------------------
async function fallback(root: string, modelPort: number) {
  console.log("9. el daemon no puede arrancar: respaldo por proceso, dicho una vez")
  const instance = makeInstance(join(root, "fb"), await freePort(), modelPort, {})
  const project = join(root, "fb-project")
  mkdirSync(project, { recursive: true })
  // The daemon's home is a regular file: it cannot be created, so no daemon can ever start here.
  mkdirSync(join(instance.env.XDG_STATE_HOME!), { recursive: true })
  writeFileSync(instance.daemonHome, "not a directory")
  try {
    await instance.start()
    await api(instance, "GET", "/api/mcp", project)
    const isConnected = async () => JSON.stringify(await api(instance, "GET", "/api/mcp", project)).includes("connected")
    check("apex se conecta igualmente (entrada local por stdio)", await until(isConnected, 60_000, 250))
    check("hay un proceso del puente para el proyecto (respaldo)", await until(() => ownProcesses(instance.root).some((p) => p.cmd.includes("apex-events.ts")), 20_000))
    await runCode(instance, project, automationCode("ev-fb", { type: "event", server: "apex", event: "opencode.event", args: { type: "session.created" } }))
    const countFb = async () => countOf((await automations(instance, project)).find((a) => a.name === "ev-fb"))
    const base = await countFb()
    await api(instance, "POST", "/api/session", null, { location: { directory: project }, title: "fallback trigger" })
    check("la automatización dispara con el respaldo", await until(async () => (await countFb()) > base, 30_000), await countFb())
    await instance.stop()
    await sleep(500)
    const said = readFileSync(join(instance.root, "server.log"), "utf8").split("local process per project instead").length - 1
    check("el aviso sale UNA vez en el log (hay dos carpetas cargadas: la del servidor y el proyecto)", said === 1, said)
  } catch (error) {
    check(`sin excepciones: ${String((error as Error).stack ?? error)}`, false)
  } finally {
    await instance.stop()
    for (const proc of ownProcesses(instance.root)) {
      try {
        process.kill(proc.pid, "SIGTERM")
      } catch {}
    }
  }
}

// --- The module is off but automations on the apex server exist: one notice, nothing registered -------------------------
async function moduleOff(root: string, modelPort: number) {
  console.log("10. modules.automations apagado con automatizaciones sobre apex: un aviso, nada registrado")
  const dir = join(root, "off")
  const project = join(root, "off-project")
  mkdirSync(project, { recursive: true })
  const on = makeInstance(dir, await freePort(), modelPort, {})
  try {
    await on.start()
    await api(on, "GET", "/api/mcp", project)
    await until(async () => JSON.stringify(await api(on, "GET", "/api/mcp", project)).includes("connected"), 60_000, 250)
    await runCode(on, project, automationCode("ev-off", { type: "event", server: "apex", event: "opencode.event", args: { type: "session.created" } }))
    await on.stop()
    const daemon = daemonOf(on)
    if (daemon && alive(daemon.pid)) process.kill(daemon.pid, "SIGTERM")
    await until(() => !daemon || !alive(daemon.pid), 8000)
    rmSync(join(on.daemonHome), { recursive: true, force: true })
    const off = makeInstance(dir, await freePort(), modelPort, { modules: { automations: false } })
    await off.start()
    await api(off, "GET", "/api/mcp", project)
    await sleep(6000)
    const mcp = JSON.stringify(await api(off, "GET", "/api/mcp", project))
    check("sin entrada apex en el MCP de OpenCode", !mcp.includes('"apex"'), mcp)
    check("ni daemon arrancado para ello", daemonOf(off) === null || !alive(daemonOf(off)!.pid))
    await off.stop()
    await sleep(500)
    const log = readFileSync(join(dir, "server.log"), "utf8")
    const said = log.split("never fire").length - 1
    check("el aviso (automatizaciones sobre apex que nunca disparan + cómo encenderlo) sale una vez", said === 1 && log.includes("modules.automations"), said)
  } catch (error) {
    check(`sin excepciones: ${String((error as Error).stack ?? error)}`, false)
  } finally {
    await on.stop()
  }
}

// --- Callbacks while the daemon comes back, with an event automation reconnecting first --------------------------------------
async function callbacksAfterRestart(root: string, modelPort: number) {
  console.log("12. callbacks durante el reinicio del daemon, con una automatización de eventos que reconecta antes")
  const instance = makeInstance(join(root, "cb"), await freePort(), modelPort, {})
  const project = join(root, "cb-project")
  mkdirSync(project, { recursive: true })
  // Several event automations and one for callbacks: each reconnects after its own random delay, so an event one is usually first.
  const EVENT_AUTOMATIONS = 4
  try {
    await instance.start()
    await api(instance, "GET", "/api/mcp", project)
    await until(async () => JSON.stringify(await api(instance, "GET", "/api/mcp", project)).includes("connected"), 60_000, 250)
    const created = await daemonCall<{ id: string; localUrl?: string; url?: string }>(instance, "POST", "/v1/callbacks", { directory: project, name: "e2e-cb", verify: "none" })
    const post = async (n: number) => {
      const port = (await daemonCall(instance, "GET", "/v1/state"))?.ports?.callbacks as number
      return (await fetch(`http://127.0.0.1:${port}/cb/${created!.id}`, { method: "POST", body: JSON.stringify({ n }) })).status
    }
    for (let i = 0; i < EVENT_AUTOMATIONS; i++) await runCode(instance, project, automationCode(`ev-cb-${i}`, { type: "event", server: "apex", event: "opencode.event", args: { type: "session.created" } }))
    // By name: the event carries it.
    await runCode(instance, project, automationCode("cb", { type: "event", server: "apex", event: "callback.received", args: { callback: "e2e-cb" } }))
    const bridge = async () => (await daemonCall(instance, "GET", "/v1/state"))?.bridge as { streams: number; callbackStreams: number } | undefined
    await until(async () => (await bridge())?.streams === EVENT_AUTOMATIONS + 1, 30_000)
    const count = async () => countOf((await automations(instance, project)).find((a) => a.name === "cb"))
    let sent = 0
    const send = async () => {
      sent++
      return post(sent)
    }
    check("un callback en vivo dispara la automatización que lo nombra", (await send()) === 200 && (await until(async () => (await count()) === 1, 20_000)), await count())
    let forced = false
    for (let round = 1; round <= 4 && !forced; round++) {
      const pid = daemonOf(instance)!.pid
      process.kill(pid, "SIGKILL")
      await until(async () => daemonOf(instance)?.pid !== pid && Boolean(await daemonCall(instance, "GET", "/v1/health")), 30_000, 50)
      await send() // nobody is back yet
      // The order that lost callbacks: an event stream is back and the callback one is not.
      await until(async () => {
        const now = await bridge()
        forced = (now?.streams ?? 0) >= 1 && now?.callbackStreams === 0
        return forced || (now?.callbackStreams ?? 0) >= 1
      }, 60_000, 20)
      await send()
      await until(async () => (await bridge())?.callbackStreams === 1, 60_000)
      await send()
      check(`reinicio ${round}${forced ? " (los eventos reconectaron antes que los callbacks)" : ""}: llegan los tres, ni uno menos ni uno más`, (await until(async () => (await count()) >= sent, 30_000)) && (await sleep(1500), (await count()) === sent), { sent, received: await count() })
    }
    check("se dio el orden de reconexión que perdía callbacks", forced)
  } catch (error) {
    check(`sin excepciones: ${String((error as Error).stack ?? error)}`, false)
  } finally {
    await instance.stop()
    const info = daemonOf(instance)
    if (info && alive(info.pid)) process.kill(info.pid, "SIGTERM")
  }
}

// --- The daemon's port is taken when it comes back: the plugin reloads the MCP config with the new address ---------------------
async function portMoved(root: string, modelPort: number) {
  console.log("11. el puerto del daemon está ocupado al volver: el plugin recarga la config MCP con el puerto nuevo")
  const instance = makeInstance(join(root, "port"), await freePort(), modelPort, {})
  const project = join(root, "port-project")
  mkdirSync(project, { recursive: true })
  let squatter: ReturnType<typeof createServer> | null = null
  try {
    await instance.start()
    await api(instance, "GET", "/api/mcp", project)
    const isConnected = async () => JSON.stringify(await api(instance, "GET", "/api/mcp", project)).includes("connected")
    await until(isConnected, 60_000, 250)
    await runCode(instance, project, automationCode("ev-port", { type: "event", server: "apex", event: "opencode.event", args: { type: "session.created" } }))
    const countP = async () => countOf((await automations(instance, project)).find((a) => a.name === "ev-port"))
    await until(async () => ((await daemonCall(instance, "GET", "/v1/state"))?.bridge?.streams ?? 0) >= 1, 30_000)
    const portBefore = JSON.parse(readFileSync(join(instance.daemonHome, "mcp.json"), "utf8")).port as number
    const pid = daemonOf(instance)!.pid
    process.kill(pid, "SIGKILL")
    await until(() => !alive(pid), 5000)
    // Take its port before the plugin starts it again (the watch runs every second here).
    squatter = createServer()
    await new Promise<void>((resolve, reject) => squatter!.once("error", reject).listen(portBefore, "127.0.0.1", resolve))
    const at = Date.now()
    const moved = await until(() => {
      try {
        return JSON.parse(readFileSync(join(instance.daemonHome, "mcp.json"), "utf8")).port !== portBefore && Boolean(daemonOf(instance)) && daemonOf(instance)!.pid !== pid
      } catch {
        return false
      }
    }, 30_000, 100)
    check("el daemon vuelve con otro puerto (el suyo estaba ocupado)", moved)
    const resubscribed = await until(async () => ((await daemonCall(instance, "GET", "/v1/state"))?.bridge?.streams ?? 0) >= 1, 90_000, 250)
    console.log(`  (suscripción restablecida a los ${Date.now() - at} ms)`)
    check("OpenCode usa la entrada nueva: la suscripción vuelve", resubscribed, (await daemonCall(instance, "GET", "/v1/state"))?.bridge)
    const base = await countP()
    await api(instance, "POST", "/api/session", null, { location: { directory: project }, title: "after port move" })
    check("y la automatización dispara", await until(async () => (await countP()) > base, 30_000), await countP())
  } catch (error) {
    check(`sin excepciones: ${String((error as Error).stack ?? error)}`, false)
  } finally {
    squatter?.close()
    await instance.stop()
    const info = daemonOf(instance)
    if (info && alive(info.pid)) process.kill(info.pid, "SIGTERM")
  }
}

// --- Memory and load time, 8 projects, both modes ----------------------------------------------------
async function measure(root: string, modelPort: number) {
  const N = 8
  const rows: Array<Record<string, unknown>> = []
  for (const mode of ["process", "daemon"] as const) {
    const instance = makeInstance(join(root, mode), await freePort(), modelPort, { events: { bridge: mode } })
    const dirs = Array.from({ length: N }, (_, index) => {
      const dir = join(root, `m-${mode}-${index + 1}`)
      mkdirSync(dir, { recursive: true })
      return dir
    })
    try {
      await instance.start()
      const times: number[] = []
      for (const dir of dirs) {
        const at = Date.now()
        await api(instance, "GET", "/api/mcp", dir)
        times.push(Date.now() - at)
      }
      await sleep(4000)
      const procs = ownProcesses(instance.root)
      const server = instance.server?.pid ?? 0
      const children = procs.filter((p) => p.pid !== server && p.cmd.includes("apex-events.ts"))
      const daemon = daemonOf(instance)
      const state = await daemonCall(instance, "GET", "/v1/state")
      const idle = { children: children.length, childrenKb: children.reduce((n, p) => n + p.rss, 0), daemonKb: daemon && alive(daemon.pid) ? rssKb(daemon.pid) : 0, serverKb: rssKb(server) }
      // One subscription: a code automation in the first project.
      await runCode(instance, dirs[0]!, automationCode("ev-m", { type: "event", server: "apex", event: "opencode.event", args: { type: "session.created" } }))
      await sleep(4000)
      const procs2 = ownProcesses(instance.root)
      const children2 = procs2.filter((p) => p.pid !== server && p.cmd.includes("apex-events.ts"))
      const daemon2 = daemonOf(instance)
      const sub = { childrenKb: children2.reduce((n, p) => n + p.rss, 0), daemonKb: daemon2 && alive(daemon2.pid) ? rssKb(daemon2.pid) : 0, serverKb: rssKb(server) }
      rows.push({ mode, loadMs: times, firstMs: times[0], restMedianMs: [...times.slice(1)].sort((a, b) => a - b)[Math.floor((N - 1) / 2)], idle, withSubscription: sub, bridge: state?.bridge ?? null })
    } finally {
      await instance.stop()
      const info = daemonOf(instance)
      if (info && alive(info.pid)) process.kill(info.pid, "SIGTERM")
    }
  }
  console.log(JSON.stringify(rows, null, 2))
  rmSync(root, { recursive: true, force: true })
  process.exit(0)
}

await main()
