#!/usr/bin/env bun
/**
 * End-to-end check of a call in the browser: an isolated OpenCode with this checkout as its plugin, the voice gateway with its mock backend
 * (nothing leaves this computer), a reverse proxy with a path as docs/WORKBENCH.md describes, and a headless Chromium with a fake microphone.
 *
 *   npm run build && CHROMIUM_BIN=/usr/bin/chromium GATEWAY_DIR=<acp-openai-gateway>/voice bun scripts/web-call-e2e.ts [--shots <folder>]
 *
 * It asks for a call as the window does (`call.start` with `web`), opens the page, presses Start, talks, waits for the session to do what was
 * asked, uses the floating window, and hangs up. Skipped (exit 0) without a Chromium or the gateway. Every text it prints is cut at 200
 * characters, and no token, password or SDP is printed.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { stopPreviewProcesses } from "./web-serve-machines.js"

const CHROMIUM = process.env.CHROMIUM_BIN ?? ""
const GATEWAY = process.env.GATEWAY_DIR ?? ""
const CLI = process.env.OPENCODE_BIN ?? "/usr/share/opencode/opencode-cli"
if (!existsSync(CHROMIUM) || !existsSync(join(GATEWAY, "src/live/server.js")) || !existsSync(CLI)) {
  console.log("skipped: set CHROMIUM_BIN and GATEWAY_DIR (and OPENCODE_BIN when its CLI is not in /usr/share/opencode)")
  process.exit(0)
}
const shotsAt = process.argv.indexOf("--shots")
const SHOTS = shotsAt >= 0 ? resolve(process.argv[shotsAt + 1]!) : undefined
const PLUGIN = resolve(new URL("..", import.meta.url).pathname)
const PASSWORD = "web-call-e2e-only"
const VOICE_KEY = "voice-key-e2e-only"

let failed = 0
const cut = (value: unknown): string => String(typeof value === "string" ? value : JSON.stringify(value)).slice(0, 200)
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${!ok && detail !== undefined ? ` — ${cut(detail)}` : ""}`)
}
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
async function until(what: () => Promise<boolean> | boolean, ms = 15_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await what()) return true
  return what()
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

const root = mkdtempSync(join(tmpdir(), "apex-web-call-"))
const dir = (name: string): string => {
  mkdirSync(join(root, name), { recursive: true })
  return join(root, name)
}
const children: ChildProcess[] = []
const servers: Array<{ stop(force?: boolean): unknown }> = []

/** Two seconds of a voice-like tone and one of silence, again and again: enough for the gateway to hear somebody. */
function voiceWav(path: string): void {
  const rate = 48_000
  const pcm = new Int16Array(rate * 3)
  for (let i = 0; i < rate * 2; i++) pcm[i] = Math.round(Math.sin((2 * Math.PI * 180 * i) / rate) * Math.abs(Math.sin((Math.PI * 4 * i) / rate)) * 9000)
  const head = Buffer.alloc(44)
  head.write("RIFF", 0)
  head.writeUInt32LE(36 + pcm.byteLength, 4)
  head.write("WAVEfmt ", 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(1, 22)
  head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * 2, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write("data", 36)
  head.writeUInt32LE(pcm.byteLength, 40)
  writeFileSync(path, Buffer.concat([head, Buffer.from(pcm.buffer)]))
}

/** The gateway in a node of its own. It prints its port, and what its mock backend heard when asked (one line on stdin). */
async function startGateway(): Promise<{ port: number; heard: () => Promise<{ voiced: number; results: string[]; sessions: number }> }> {
  const from = (path: string) => JSON.stringify(pathToFileURL(join(GATEWAY, path)).href)
  const script = {
    startAfterPackets: 60,
    interims: ["cuenta", "cuenta los archivos"],
    userText: "cuenta los archivos",
    reply: "Voy a mirarlo.",
    toneSeconds: 1.2,
    task: { text: "Count the files", afterMs: 300, resultTimeoutMs: 40_000 },
    secondReply: "Hay tres archivos.",
    secondToneSeconds: 1.5,
  }
  const code = `
    import { createInterface } from "node:readline"
    const { startMockServer } = await import(${from("src/mock-server.js")})
    const { startLiveServer } = await import(${from("src/live/server.js")})
    const mock = await startMockServer({ script: ${JSON.stringify(script)} })
    const live = await startLiveServer({ port: 0, apiKey: ${JSON.stringify(VOICE_KEY)}, backend: { wsBase: mock.urlBase, bearer: "mock", orgId: "00000000-0000-0000-0000-000000000000" }, rtc: { publicIp: "127.0.0.1", ports: [50100, 50103] } })
    const port = live.port ?? live.address?.().port ?? live.server?.address().port
    console.log(JSON.stringify({ port }))
    createInterface({ input: process.stdin }).on("line", async () => {
      const health = await fetch("http://127.0.0.1:" + port + "/healthz").then((r) => r.json())
      console.log(JSON.stringify({ voiced: mock.state.clientVoicedFrames, results: mock.state.agentResults.map((r) => String(r.text ?? r.result ?? "").slice(0, 200)), sessions: health.sessions }))
    })
  `
  const child = spawn("node", ["--input-type=module", "-e", code], { stdio: ["pipe", "pipe", "inherit"], cwd: root, env: { PATH: process.env.PATH, HOME: dir("gateway-home") } })
  children.push(child)
  const waiting: Array<(line: string) => void> = []
  let rest = ""
  child.stdout!.on("data", (data: Buffer) => {
    const lines = (rest + data.toString()).split("\n")
    rest = lines.pop()!
    for (const line of lines) waiting.shift()?.(line)
  })
  const line = () => new Promise<string>((done, fail) => (waiting.push(done), setTimeout(() => fail(new Error("the gateway did not answer")), 10_000)))
  const { port } = JSON.parse(await line()) as { port: number }
  return { port, heard: async () => (child.stdin!.write("\n"), JSON.parse(await line())) }
}

/** The model of the session: it always answers the same. */
function startModel(): number {
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 })
      await request.text()
      const send = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      return new Response(`${send({ role: "assistant", content: "Hay tres archivos." })}${send({}, "stop")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    },
  })
  servers.push(model)
  return model.port!
}

/** What nginx or Caddy would do: https://host/apex-call/* → the port of the call page, path untouched. */
function startProxy(port: number, seen: string[]): number {
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (!url.pathname.startsWith("/apex-call/")) return new Response("not here", { status: 404 })
      seen.push(`${request.method} ${url.pathname.split("/").slice(3).join("/") || "page"}`)
      const upstream = await fetch(`http://127.0.0.1:${port}${url.pathname}`, { method: request.method, headers: request.headers, ...(request.method === "POST" ? { body: await request.arrayBuffer() } : {}), signal: request.signal })
      return new Response(upstream.body, { status: upstream.status, headers: upstream.headers })
    },
  })
  servers.push(proxy)
  return proxy.port!
}

async function startOpenCode(voicePort: number, web: { url: string; port: number }) {
  const model = startModel()
  const port = await freePort()
  const provider = (name: string, base: string, key: string) => ({ name, package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: base, apiKey: key } })
  const providers = {
    mock: { ...provider("Mock", `http://127.0.0.1:${model}/v1`, "x"), models: { m: { name: "m", capabilities: { tools: true }, limit: { context: 100_000, output: 4_000 } } } },
    gateway: { ...provider("Gateway", `http://127.0.0.1:${voicePort}/v1`, VOICE_KEY), models: { "gpt-live-1.1": { name: "Live", type: "realtime", realtime: { protocol: "openai-live", auth: "direct" } } } },
  }
  const options = { modules: { ui: true, advisor: false }, swarm: { safeDefaults: false }, workbench: { enabled: true }, voice: { enabled: true, call: { enabled: true, model: "gateway/gpt-live-1.1", mode: "direct", web: { enabled: true, ...web } } } }
  const config = dir("config")
  mkdirSync(join(config, "opencode"), { recursive: true })
  writeFileSync(join(config, "opencode", "opencode.json"), JSON.stringify({ providers, plugins: [{ package: PLUGIN, options }], permission: { "*": "allow" } }))
  const child = spawn(CLI, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: root,
    stdio: ["ignore", "ignore", "inherit"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir("home"), XDG_CONFIG_HOME: config, XDG_DATA_HOME: dir("data"), XDG_STATE_HOME: dir("state"), XDG_CACHE_HOME: dir("cache"), APEX_DAEMON_HOME: dir("daemon"), TMPDIR: dir("tmp"), OPENCODE_SERVER_PASSWORD: PASSWORD, OPENTUNNEL_API: "http://127.0.0.1:9" },
  })
  children.push(child)
  const base = `http://127.0.0.1:${port}`
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`, "content-type": "application/json" }
  if (!(await until(() => fetch(`${base}/api/info`, { headers }).then((r) => r.ok, () => false), 40_000))) throw new Error("opencode serve did not start")
  const project = dir("project")
  const at = `location%5Bdirectory%5D=${encodeURIComponent(project)}`
  const made = (await fetch(`${base}/api/session?${at}`, { method: "POST", headers, body: JSON.stringify({ title: "web call", model: { providerID: "mock", id: "m" } }) }).then((r) => r.json())) as { data: { id: string } }
  const rpc = async (method: string, input: object): Promise<Record<string, any>> => {
    const reply = (await fetch(`${base}/api/rpc/apex-ui/${method}?${at}`, { method: "POST", headers, body: JSON.stringify({ input }) }).then((r) => r.json())) as { output?: Record<string, any>; data?: { output?: Record<string, any> } }
    return reply.output ?? reply.data?.output ?? { reply }
  }
  const voiceModels = async () => ((await fetch(`${base}/api/experimental/voice/models?${at}`, { headers }).then((r) => r.json(), () => null)) as { data?: { models?: Array<{ model: string }> } } | null)?.data?.models?.map((m) => m.model)
  return { rpc, project, session: made.data.id, voiceModels }
}

// ---- Chromium over CDP ----------------------------------------------------------------------------------------------

interface Tab {
  /** A string, number or boolean. */
  read(expression: string): Promise<string | number | boolean | undefined>
  /** A real press: the browser counts it as the person's. */
  click(selector: string): Promise<void>
  shot(name: string): Promise<void>
  send(method: string, params?: object): Promise<any>
}

async function startBrowser(wav: string) {
  const profile = dir("chromium")
  const child = spawn(CHROMIUM, ["--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--disable-extensions", "--disable-background-networking", "--mute-audio", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=900,700", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "about:blank"], { stdio: "ignore", env: { PATH: process.env.PATH, HOME: dir("home") } })
  children.push(child)
  const portFile = join(profile, "DevToolsActivePort")
  if (!(await until(() => existsSync(portFile) && readFileSync(portFile, "utf8").includes("\n"), 20_000))) throw new Error("Chromium did not start")
  const [port, path] = readFileSync(portFile, "utf8").trim().split("\n")
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`)
  await new Promise<void>((done, fail) => ((socket.onopen = () => done()), (socket.onerror = () => fail(new Error("no CDP")))))
  let seq = 0
  const replies = new Map<number, (message: any) => void>()
  const problems: string[] = []
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id) replies.get(message.id)?.(message)
    else if (message.method === "Runtime.exceptionThrown") problems.push(cut(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text))
    else if (message.method === "Log.entryAdded" && message.params.entry.level === "error") problems.push(cut(message.params.entry.text))
  }
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((done, fail) => {
      const id = ++seq
      const timer = setTimeout(() => fail(new Error(`CDP ${method} did not answer`)), 10_000)
      replies.set(id, (message) => (clearTimeout(timer), replies.delete(id), message.error ? fail(new Error(cut(message.error.message))) : done(message.result)))
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  const attach = async (targetId: string): Promise<Tab> => {
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true })
    const on = (method: string, params?: object) => send(method, params, sessionId)
    await on("Runtime.enable")
    await on("Log.enable")
    const read: Tab["read"] = async (expression) => (await on("Runtime.evaluate", { expression, returnByValue: true })).result.value
    return {
      read,
      send: on,
      async click(selector) {
        const at = String(await read(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return (b.x + b.width / 2) + ',' + (b.y + b.height / 2) })()`)).split(",").map(Number)
        for (const type of ["mousePressed", "mouseReleased"]) await on("Input.dispatchMouseEvent", { type, x: at[0], y: at[1], button: "left", clickCount: 1 })
      },
      async shot(name) {
        if (!SHOTS) return
        mkdirSync(SHOTS, { recursive: true })
        writeFileSync(join(SHOTS, `${name}.png`), Buffer.from((await on("Page.captureScreenshot", { format: "png" })).data, "base64"))
      },
    }
  }
  return {
    problems,
    open: async (url: string) => attach((await send("Target.createTarget", { url })).targetId),
    pages: async () => ((await send("Target.getTargets")).targetInfos as Array<{ targetId: string; type: string; url: string }>).filter((t) => t.type === "page").map((t) => t.targetId),
    attach,
  }
}

const words = (tab: Tab, selector: string) => tab.read(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`)
const shown = (tab: Tab, selector: string) => tab.read(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); return !!e && !e.hidden })()`)

async function main(): Promise<void> {
  const wav = join(root, "voice.wav")
  voiceWav(wav)
  const gateway = await startGateway()
  const port = await freePort()
  const seen: string[] = []
  const proxy = startProxy(port, seen)
  const { rpc, project, session, voiceModels } = await startOpenCode(gateway.port, { url: `http://localhost:${proxy}/apex-call`, port })
  const start = () => rpc("call.start", { sessionID: session, directory: project, lang: "es", web: true })
  const state = async () => (await rpc("call.state", {})) as { active: boolean; snapshot: Record<string, any> | null }

  console.log("the link")
  // The plugin loads with the first request of its folder.
  await until(async () => (await rpc("call.status", {})).enabled !== undefined, 30_000)
  const status = await rpc("call.status", {})
  check("the window is told that it can", status.web === true, status)
  const { url, error } = (await start()) as { url: string; error?: string }
  check("the server gives a link at the public address", typeof url === "string" && url.startsWith(`http://localhost:${proxy}/apex-call/`), error)
  if (!url) return console.log(`    OpenCode lists: ${cut(await voiceModels())}`)
  check("the window waits for the page", await until(async () => (await state()).snapshot?.stage === "page"))
  const browser = await startBrowser(wav)
  const before = await browser.pages()
  const tab = await browser.open(url)
  check("the page is ready, with a button to start", await until(async () => (await shown(tab, "#start")) === true), await words(tab, "#state"))
  check("the browser gives it the microphone (a secure context)", (await tab.read("window.isSecureContext && !!navigator.mediaDevices")) === true)
  check("the window sees that the page is open", await until(async () => (await state()).snapshot?.stage === "mic"))
  await tab.shot("1-ready")
  const second = await browser.open(url)
  check("the same link in another tab is no longer valid", await until(async () => /no longer valid|ya no vale/.test(String(await words(second, "h1")))), await words(second, "h1"))
  await second.shot("2-invalid-link")

  console.log("the call")
  const pressed = Date.now()
  await tab.click("#start")
  check("connected and listening", await until(async () => (await state()).snapshot?.elapsedMs > 0, 20_000), (await state()).snapshot)
  console.log(`    ${Date.now() - pressed} ms from the press to listening`)
  let float: Tab | undefined
  await until(async () => {
    const all = await browser.pages()
    for (const id of all) if (!before.includes(id)) {
      const one = await browser.attach(id)
      if ((await one.read("document.documentElement.className")) === "float") float = one
    }
    return float !== undefined
  }, 5_000)
  check("the floating window opened with the press", float !== undefined)
  check("the page shows what was heard", await until(async () => /cuenta los archivos/.test(String(await words(tab, "dd"))), 20_000), await words(tab, "dl"))
  check("so does the floating window", float !== undefined && (await until(async () => /cuenta los archivos/.test(String(await words(float!, "dd"))))))
  const loud = () => tab.read("(() => { const l = document.querySelector('.line'); return Number(l.getAttribute('aria-valuenow')) })()")
  check("the level moves", await until(async () => Number(await loud()) > 5), await loud())
  // Headless ignores the size the page asks for.
  await float?.send("Emulation.setDeviceMetricsOverride", { width: 340, height: 260, deviceScaleFactor: 2, mobile: false })
  await float?.shot("3-floating")
  await float?.send("Emulation.clearDeviceMetricsOverride")
  await tab.shot("4-call")
  check("the voice reached the voice server", (await gateway.heard()).voiced > 20, await gateway.heard())
  check("the voice of the server plays in the page", await until(async () => (await tab.read("(() => { const a = document.querySelector('audio'); return !a.paused && a.currentTime > 0 })()")) === true))
  check("the session did what was asked, and the voice server got its answer", await until(async () => (await gateway.heard()).results.some((r) => /tres archivos/.test(r)), 40_000), (await gateway.heard()).results)
  check("the answer was not a line of progress", !(await gateway.heard()).results.some((r) => /Status update|momento/i.test(r)))
  check("and it is read out", await until(async () => /Hay tres archivos/.test(String((await state()).snapshot?.said)), 15_000), (await state()).snapshot?.said)
  check("then it listens again", await until(async () => (await state()).snapshot?.phase === "listening", 15_000), (await state()).snapshot?.phase)

  console.log("the controls")
  const hand = float ?? tab
  await hand.click("#mute")
  check("muted in the floating window: the window of OpenCode shows it", await until(async () => (await state()).snapshot?.muted === true))
  check("and the page", /silenciado/i.test(String(await words(tab, "#state"))), await words(tab, "#state"))
  await rpc("call.mute", { muted: false })
  check("unmuted in OpenCode: the page follows", await until(async () => !/silenciado/i.test(String(await words(tab, "#state")))))
  if (float) {
    await float.read("setTimeout(() => window.close(), 0), true")
    check("closing the floating window does not hang up", (await until(async () => (await tab.read("window.documentPictureInPicture.window === null")) === true)) && (await wait(1500), (await state()).active))
    check("and the page can open it again", await until(async () => (await tab.read("[...document.querySelectorAll('button')].some((b) => !b.hidden && b.textContent.includes('ventana flotante'))")) === true))
  }
  const storage = await tab.read("localStorage.length + sessionStorage.length + document.cookie.length")
  check("the page left nothing in the browser", storage === 0, storage)

  await tab.click("#end")
  check("hung up in the page: the call is over in OpenCode, with no error", await until(async () => { const s = await state(); return !s.active && !s.snapshot?.error }), (await state()).snapshot?.error)
  check("and in the voice server", await until(async () => (await gateway.heard()).sessions === 0, 15_000))
  // The link that is no longer valid is a 410, and there is no icon.
  const bad = browser.problems.filter((p) => !/\b(404|410)\b/.test(p))
  check("no error in the page's console (its policy allows all it does)", bad.length === 0, bad)

  console.log("a page that goes away")
  await wait(6_000)
  const again = (await start()) as { url: string; error?: string }
  const other = await browser.open(again.url)
  await until(async () => (await shown(other, "#start")) === true)
  await other.click("#start")
  check("another call works", await until(async () => (await state()).snapshot?.elapsedMs > 0, 20_000), again.error ?? (await state()).snapshot)
  await other.send("Page.navigate", { url: "about:blank" }).catch(() => undefined)
  check("leaving the page ends the call, and OpenCode says why", await until(async () => (await state()).snapshot?.errorCode === "page-closed", 15_000), (await state()).snapshot)
  check("the page reached the daemon only through the proxy", ["GET page", "GET down", "POST up", "POST offer"].every((r) => seen.includes(r)), [...new Set(seen)])
}

const limit = setTimeout(() => {
  console.log("  ✗ it took too long")
  void finish(1)
}, 200_000)
async function finish(code: number): Promise<never> {
  clearTimeout(limit)
  for (const child of children) child.kill("SIGKILL")
  for (const server of servers) server.stop(true)
  await stopPreviewProcesses({ root, plugin: PLUGIN, env: { XDG_STATE_HOME: join(root, "state"), APEX_DAEMON_HOME: join(root, "daemon") } as NodeJS.ProcessEnv }).catch(() => [])
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  process.exit(code)
}
try {
  await main()
} catch (error) {
  failed++
  console.log(`  ✗ ${cut((error as Error).message)}`)
}
console.log(failed === 0 ? "all good" : `${failed} failed`)
await finish(failed === 0 ? 0 : 1)