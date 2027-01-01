#!/usr/bin/env bun
/**
 * End-to-end check of a call in the browser: an isolated OpenCode with this checkout as its plugin, the voice gateway with its mock backend
 * (nothing leaves this computer), a reverse proxy with a path as docs/WORKBENCH.md describes, and a headless Chromium with a fake microphone.
 *
 *   npm run build && CHROMIUM_BIN=/usr/bin/chromium GATEWAY_DIR=<acp-openai-gateway>/voice bun scripts/web-call-e2e.ts [--shots <folder>] [--headed] [--only page|room]
 *
 * `--headed` shows the browser on $DISPLAY (an Xvfb will do). `--only`: half of it, when a run may not take long (each is under five minutes).
 *
 * It asks for a call as the window does (`call.start` with `web`), opens the page, presses Start, talks, waits for the session to do what was
 * asked, uses the floating window, and hangs up. Then it does the same from OpenCode Web itself, with the real button: the call moves to its small
 * window, OpenCode is in front again, nobody talks, and the call asks twice before it hangs up. Last (`room`), OpenCode Web with the call in a bar, entered by the usual address: a call that goes
 * on while OpenCode navigates and reloads, the tab when the bar cannot make it, and a phone. Skipped (exit 0) without a Chromium or the gateway. Every
 * text it prints is cut at 200 characters, and no token, password or SDP is printed.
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
const HEADED = process.argv.includes("--headed")
/** Of this run: long enough for the call to do its work, short enough to wait for. */
const SILENCE_S = 10
const onlyAt = process.argv.indexOf("--only")
const ONLY = onlyAt >= 0 ? process.argv[onlyAt + 1] : undefined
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

/** What nginx or Caddy would do: https://host/apex-call/* → the port of the call page, path untouched; the rest → OpenCode. */
function startProxy(port: number, seen: string[], openCode: { port: number }, enter: { on: boolean; down?: boolean }): number {
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const call = url.pathname.startsWith("/apex-call/")
      // The optional rule: who opens the usual address goes in by the room, as the daemon says.
      const entry = enter.on && request.method === "GET" && request.headers.get("sec-fetch-mode") === "navigate" && url.pathname === "/" && /^(\?session=ses_[A-Za-z0-9_-]+)?$/.test(url.search)
      if (call) seen.push(`${request.method} ${url.pathname.split("/").slice(3).join("/") || "page"}${url.search}`)
      const body = request.method === "GET" || request.method === "HEAD" ? {} : { body: await request.arrayBuffer() }
      const ask = (to: number) => fetch(`http://127.0.0.1:${to}${url.pathname}${url.search}`, { method: request.method, headers: request.headers, ...body, signal: request.signal, redirect: "manual" }).catch(() => undefined)
      // The daemon first and OpenCode when it does not answer, as docs/WORKBENCH.md asks of the proxy. Port 9 is nobody's.
      const upstream = entry ? ((await ask(enter.down ? 9 : port)) ?? (await ask(openCode.port))) : await ask(call ? port : openCode.port)
      if (!upstream) return new Response("", { status: 502 })
      const headers = new Headers(upstream.headers)
      // `fetch` already undid the compression.
      for (const name of ["content-encoding", "content-length"]) headers.delete(name)
      return new Response(upstream.body, { status: upstream.status, headers })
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
  const options = { modules: { ui: true, advisor: false }, swarm: { safeDefaults: false }, workbench: { enabled: true }, voice: { enabled: true, call: { enabled: true, model: "gateway/gpt-live-1.1", mode: "direct", silenceSeconds: SILENCE_S, web: { enabled: true, ...web } } } }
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
  const other = (await fetch(`${base}/api/session?${at}`, { method: "POST", headers, body: JSON.stringify({ title: "another session", model: { providerID: "mock", id: "m" } }) }).then((r) => r.json())) as { data: { id: string } }
  return { rpc, project, session: made.data.id, other: other.data.id, voiceModels, port }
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
  const child = spawn(CHROMIUM, [...(HEADED ? ["--ozone-platform=x11", "--no-default-browser-check", "--password-store=basic"] : ["--headless=new"]), "--no-sandbox", "--disable-gpu", "--no-first-run", "--disable-extensions", "--disable-background-networking", "--mute-audio", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=900,700", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "about:blank"], { stdio: "ignore", env: { PATH: process.env.PATH, HOME: dir("home"), ...(HEADED ? { DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY } : {}) } })
  children.push(child)
  const portFile = join(profile, "DevToolsActivePort")
  if (!(await until(() => existsSync(portFile) && readFileSync(portFile, "utf8").includes("\n"), 20_000))) throw new Error("Chromium did not start")
  const [port, path] = readFileSync(portFile, "utf8").trim().split("\n")
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`)
  await new Promise<void>((done, fail) => ((socket.onopen = () => done()), (socket.onerror = () => fail(new Error("no CDP")))))
  let seq = 0
  const replies = new Map<number, (message: any) => void>()
  const problems: string[] = []
  const dialogs: string[] = []
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id) replies.get(message.id)?.(message)
    else if (message.method === "Page.javascriptDialogOpening") dialogs.push(message.params.type)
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
    dialogs,
    open: async (url: string) => attach((await send("Target.createTarget", { url })).targetId),
    pages: async () => ((await send("Target.getTargets")).targetInfos as Array<{ targetId: string; type: string; url: string }>).filter((t) => t.type === "page").map((t) => t.targetId),
    attach,
    /** The page whose address ends like this. */
    find: async (end: string) => ((await send("Target.getTargets")).targetInfos as Array<{ targetId: string; type: string; url: string }>).find((t) => t.type === "page" && t.url.endsWith(end))?.targetId,
    activate: (targetId: string) => send("Target.activateTarget", { targetId }),
  }
}

const words = (tab: Tab, selector: string) => tab.read(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`)
const shown = (tab: Tab, selector: string) => tab.read(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); return !!e && !e.hidden })()`)

/** The whole way from OpenCode Web and back, with its own button, and the two warnings of a call nobody talks in. */
async function fromOpenCode(browser: Awaited<ReturnType<typeof startBrowser>>, args: { url: string; state: () => Promise<{ active: boolean; snapshot: Record<string, any> | null }> }): Promise<void> {
  console.log("from OpenCode Web, with its call button")
  const snapshot = async () => (await args.state()).snapshot
  const web = await browser.open(args.url)
  const label = (e: string) => `((${e}.getAttribute('aria-label') || ${e}.textContent || '').trim())`
  const there = (name: string) => web.read(`[...document.querySelectorAll('button,[role=button]')].some((e) => ${label("e")} === ${JSON.stringify(name)})`)
  const press = async (name: string) => {
    // OpenCode draws itself: the marked element only says where.
    await web.read(`(() => { document.querySelector('[data-e2e]')?.removeAttribute('data-e2e'); [...document.querySelectorAll('button,[role=button]')].filter((e) => ${label("e")} === ${JSON.stringify(name)}).at(-1).setAttribute('data-e2e', '') })()`)
    await web.click("[data-e2e]")
  }
  const text = (tab: Tab) => tab.read("document.body.innerText")
  const front = (tab: Tab) => tab.read("document.visibilityState === 'visible'")
  await until(async () => (await there("Enable")) === true, 30_000)
  await press("Enable")
  check("OpenCode has the call button", await until(async () => (await there("Call")) === true, 20_000))
  await press("Call")
  let id: string | undefined
  await until(async () => (id = (await browser.pages()).at(0), (await snapshot())?.stage === "mic"), 15_000)
  for (const one of await browser.pages()) {
    const tab = await browser.attach(one)
    if ((await shown(tab, "#start")) === true && (await front(tab)) === true) id = one
  }
  const page = await browser.attach(id!)
  check("its page opens in front of OpenCode, with no way to reach it (noopener)", (await front(page)) === true && (await front(web)) === false && (await page.read("window.opener === null")) === true)
  await page.shot("5-start")
  await page.click("#start")
  let small: string | undefined
  check("Start opens the small window", await until(async () => (small = await browser.find("?window")) !== undefined, 10_000))
  const win = await browser.attach(small!)
  check("the call connects there", await until(async () => (await snapshot())?.elapsedMs > 0, 20_000), await snapshot())
  check("the page closes by itself", await until(async () => !(await browser.pages()).includes(id!), 10_000))
  check("and OpenCode is in front again", await until(async () => (await front(web)) === true, 5_000), await web.read("document.visibilityState"))
  check("the call goes on, with no press in its window", (await args.state()).active && (await win.read("(() => { const a = document.querySelector('audio'); return !a.paused })()")) === true && (await win.read("[...document.querySelectorAll('button')].some((b) => !b.hidden && b.textContent === 'Turn on sound')")) === false)
  await win.send("Emulation.setDeviceMetricsOverride", { width: 380, height: 430, deviceScaleFactor: 2, mobile: false })
  await until(async () => /Hay tres archivos/.test(String((await snapshot())?.said)), 40_000)
  await win.shot("6-small-window")
  await web.shot("7-back-in-opencode")

  console.log(`nobody talks (${SILENCE_S} s)`)
  const idle = async () => (await snapshot())?.idle as { last: boolean; leftMs: number } | undefined
  const asked = (last: boolean) => until(async () => (await idle())?.last === last, SILENCE_S * 1000 + 8_000)
  check("it asks", await asked(false), await snapshot())
  check("in its window", await until(async () => /Are you there\?/.test(String(await text(win)))), await text(win))
  check("and in the drawer of OpenCode", await until(async () => /Are you there\?/.test(String(await text(web)))))
  await win.shot("8-are-you-there")
  await web.shot("9-are-you-there-opencode")
  await win.click("#keep")
  check("the button of the window keeps the call", await until(async () => (await idle()) === undefined, 3_000))
  check("it asks again", await asked(false))
  check("then it counts down", await asked(true), await snapshot())
  check("in both", (await until(async () => /about to hang up[\s\S]*\d+ s/.test(String(await text(win))))) && (await until(async () => /hangs up in \d+ s/.test(String(await text(web))))))
  await win.shot("10-countdown")
  await web.shot("11-countdown-opencode")
  await press("Keep the call")
  check("the button of OpenCode keeps the call", await until(async () => (await idle()) === undefined, 3_000))
  const from = Date.now()
  check("left alone, it asks, counts down and hangs up", (await asked(false)) && (await asked(true)) && (await until(async () => (await snapshot())?.errorCode === "silence", SILENCE_S * 1000 + 8_000)), await snapshot())
  const took = (Date.now() - from) / 1000
  check("after the three times, not before", took >= SILENCE_S * 3 - 1, took)
  console.log(`    ${took.toFixed(1)} s from the button to the hang-up`)
  await wait(5_000)
  check("the window stays and says why", /nobody was talking/.test(String(await text(win))), await text(win))
  check("and so does OpenCode", /nobody was talking/.test(String(await text(web))))
  await win.shot("12-hung-up")
  await web.shot("13-hung-up-opencode")
}

/** OpenCode Web with the call in a bar (daemon/call-room.ts), entered by the usual address through the proxy. */
async function inTheRoom(browser: Awaited<ReturnType<typeof startBrowser>>, args: { base: string; session: string; other: string; enter: (on: boolean, down?: boolean) => void; state: () => Promise<{ active: boolean; snapshot: Record<string, any> | null }> }): Promise<void> {
  console.log("OpenCode Web with the call in a bar")
  const snapshot = async () => (await args.state()).snapshot
  const label = (e: string) => `((${e}.getAttribute('aria-label') || ${e}.textContent || '').trim())`
  const FRAME = "document.querySelector('iframe').contentDocument"
  const at = async (tab: Tab, name: string) => String((await tab.read(`(() => { const d = document.querySelector('iframe') && ${FRAME}; const e = d && [...d.querySelectorAll('button,[role=button]')].filter((e) => ${label("e")} === ${JSON.stringify(name)}).at(-1); if (!e) return ''; const f = document.querySelector('iframe').getBoundingClientRect(), b = e.getBoundingClientRect(); return b.width === 0 ? '' : (f.x + b.x + b.width / 2) + ',' + (f.y + b.y + b.height / 2) })()`)) ?? "")
  const there = async (tab: Tab, name: string) => (await at(tab, name)) !== ""
  const loaded = async (tab: Tab) => (await tab.read(`!!${FRAME}?.querySelector('#composer')`)) === true
  /** The buttons of the call that OpenCode draws below the bar: none, a moment after the bar has the call. */
  const onlyInBar = (tab: Tab) => until(async () => (await loaded(tab)) && (await tab.read(`[...${FRAME}.querySelectorAll('button,[role=button]')].filter((e) => ['Call', 'Hang up', 'Mute', 'Unmute', 'Keep the call'].includes(${label("e")})).length`)) === 0, 8_000)
  const press = async (tab: Tab, name: string, touch = false) => {
    const [x, y] = (await at(tab, name)).split(",").map(Number)
    if (touch) {
      await tab.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] })
      await tab.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    } else for (const type of ["mousePressed", "mouseReleased"]) await tab.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 })
  }
  const bar = async (tab: Tab) => String(await tab.read("document.querySelector('#bar')?.innerText ?? ''"))
  const address = (tab: Tab) => tab.read("location.pathname + location.search")
  const pages = async () => (await browser.pages()).length
  const connected = (tab: Tab) => until(async () => (await snapshot())?.elapsedMs > 0 && /Listening|Hearing you|Thinking|Speaking/.test(await bar(tab)), 25_000)
  const closed = (tab: Tab) => until(async () => (await tab.read("document.querySelector('#bar').hidden")) === true, 6_000)
  const close = (tab: Tab) => tab.send("Page.close").catch(() => undefined)
  // A tab that is signed in, with the plugin enabled: both stay in the browser, and the room asks for neither.
  const signedIn = async (phone = false) => {
    const tab = await browser.open("about:blank")
    if (phone) {
      await tab.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
      await tab.send("Emulation.setTouchEmulationEnabled", { enabled: true })
    }
    await tab.send("Page.enable")
    await tab.send("Page.navigate", { url: `${args.base}/?session=${args.session}&auth_token=${encodeURIComponent(btoa(`opencode:${PASSWORD}`))}` })
    const has = (name: string) => tab.read(`[...document.querySelectorAll('button,[role=button]')].some((e) => ${label("e")} === ${JSON.stringify(name)} && e.getBoundingClientRect().width > 0)`)
    await until(async () => (await has("Enable")) === true || (await has("Call")) === true, 40_000)
    if ((await has("Enable")) === true) {
      await tab.read(`[...document.querySelectorAll('button,[role=button]')].filter((e) => ${label("e")} === 'Enable').at(-1).setAttribute('data-e2e', ''), true`)
      await tab.click("[data-e2e]")
    }
    return { tab, button: await until(async () => (await has("Call")) === true, 30_000) }
  }
  const first = await signedIn()
  check("OpenCode at the plain address has the call button", first.button)
  const web = first.tab
  args.enter(true, true)
  await web.send("Page.navigate", { url: `${args.base}/?session=${args.session}` })
  check("with the daemon down, the usual address is OpenCode as always", (await until(async () => (await web.read(`[...document.querySelectorAll('button,[role=button]')].some((e) => ${label("e")} === 'Call')`)) === true, 30_000)) && (await web.read("!document.querySelector('#app')")) === true)
  args.enter(true)
  await web.send("Page.navigate", { url: `${args.base}/?session=${args.session}` })
  check("the usual address, with a session, opens the room", await until(async () => (await web.read("!!document.querySelector('#app')")) === true), await address(web))
  check("with OpenCode in it, once", (await until(() => there(web, "Call"), 30_000)) && (await web.read(`!${FRAME}.querySelector('#app')`)) === true)
  check("the address bar has the usual address, and the tab the name that OpenCode gives it", (await until(async () => (await address(web)) === `/?session=${args.session}`)) && (await web.read(`document.title === (${FRAME}.title || 'OpenCode')`)) === true, [await address(web), await web.read("document.title")])
  check("with no call there is no bar", (await web.read("document.querySelector('#bar').hidden && document.querySelector('iframe').getBoundingClientRect().top === 0")) === true)
  await web.shot("20-room-idle")
  const tabs = await pages()
  await press(web, "Call")
  check("the call button makes the call in the bar", await connected(web), [await bar(web), await snapshot()])
  check("with no tab and no window", (await pages()) === tabs)
  check("its sound plays, with no other press", (await until(async () => (await web.read("(() => { const a = document.querySelector('audio'); return !!a.srcObject && !a.paused })()")) === true)) && (await web.read("[...document.querySelectorAll('#bar button')].some((b) => !b.hidden && b.textContent === 'Turn on sound')")) === false)
  check("and its microphone is heard", await until(async () => /cuenta/.test(String((await snapshot())?.heard)), 20_000), await snapshot())
  check("mute and hang up are only in the bar", await onlyInBar(web))
  await until(async () => /Hearing you|Thinking|Speaking/.test(await bar(web)), 5_000)
  await web.shot("21-room-in-call")
  await web.click("#mute")
  check("mute, from the bar", await until(async () => (await snapshot())?.muted === true && /Unmute/.test(await bar(web))))
  check("and the keyboard stays in OpenCode", (await web.read("document.activeElement?.id")) === "app", await web.read("document.activeElement?.tagName"))
  await web.click("#mute")
  await until(async () => (await snapshot())?.muted === false)

  await web.read(`document.querySelector('iframe').contentWindow.location.assign('/?apex-room=1&session=${args.other}')`)
  check("OpenCode goes to another session: the call goes on, and the address follows", (await until(async () => (await address(web)) === `/?session=${args.other}` && (await loaded(web)), 30_000)) && (await args.state()).active, await address(web))
  await web.read(`${FRAME}.defaultView.marked = true`)
  await web.read("document.querySelector('iframe').contentWindow.location.reload()")
  check("OpenCode reloads: the call goes on", (await until(async () => (await web.read(`${FRAME}?.defaultView.marked !== true`)) === true && (await loaded(web)), 30_000)) && (await args.state()).active && /Mute/.test(await bar(web)), await snapshot())
  check("and its buttons are still only in the bar", await until(async () => (await snapshot())?.bar !== undefined && (await onlyInBar(web)), 15_000), await snapshot())
  args.enter(false)
  const aside = await browser.open(`${args.base}/?session=${args.session}`)
  check("another tab of OpenCode, with no bar, has them", await until(async () => (await aside.read(`[...document.querySelectorAll('button,[role=button]')].some((e) => ${label("e")} === 'Hang up')`)) === true, 30_000))
  await close(aside)
  args.enter(true)
  await web.read("history.back(), true")
  check("back goes to the session before", await until(async () => (await address(web)) === `/?session=${args.session}`, 15_000), await address(web))
  await until(() => loaded(web), 30_000)
  await web.read("history.forward(), true")
  check("and forward to the other", await until(async () => (await address(web)) === `/?session=${args.other}`, 15_000), await address(web))
  check("with the call on, and its room never left", (await args.state()).active && /Mute/.test(await bar(web)), await bar(web))

  await until(async () => /Hay tres archivos/.test(String((await snapshot())?.said)), 40_000)
  check("nobody talks: the bar asks", await until(async () => /Are you there\?/.test(await bar(web)), SILENCE_S * 1000 + 15_000), await bar(web))
  await web.shot("22-room-warning")
  check("then it counts down", await until(async () => /about to hang up[\s\S]*\d+ s/.test(await bar(web)), SILENCE_S * 1000 + 8_000), await bar(web))
  check("Keep the call is only in the bar, and what was said is still read in OpenCode", (await onlyInBar(web)) && (await web.read(`!!${FRAME}.querySelector('[id^="apex-call-drawer-"]')`)) === true)
  await web.shot("23-room-countdown")
  await web.click("#keep")
  check("Keep the call keeps it", (await until(async () => (await snapshot())?.idle === undefined, 3_000)) && (await args.state()).active)
  check("left alone, it hangs up and the bar says why", await until(async () => /nobody was talking/.test(await bar(web)), SILENCE_S * 4000), await bar(web))
  await web.shot("24-room-ended")
  await web.click("#dismiss")
  check("until it is closed", await closed(web))

  console.log("a reload of the room during a call")
  check("the button is back", await until(() => there(web, "Call")))
  await press(web, "Call")
  check("another call, in the document that OpenCode loaded again", await connected(web), await bar(web))
  browser.dialogs.length = 0
  void web.send("Page.reload").catch(() => undefined)
  check("the browser asks first", await until(() => browser.dialogs.includes("beforeunload"), 5_000), browser.dialogs)
  await web.send("Page.handleJavaScriptDialog", { accept: false })
  await wait(500)
  check("staying keeps the call", (await args.state()).active && /Mute/.test(await bar(web)))
  await web.click("#end")
  check("hung up in the bar, which goes away", (await until(async () => !(await args.state()).active)) && (await closed(web)))

  console.log("when the room cannot make the call")
  await until(() => there(web, "Call"))
  await web.read("window.RTCPeerConnection = undefined, true")
  const known = await browser.pages()
  await press(web, "Call")
  let id: string | undefined
  check("it opens its tab, as without the room", await until(async () => (id = (await browser.pages()).find((p) => !known.includes(p))) !== undefined, 10_000))
  const tab = await browser.attach(id!)
  check("which is the usual page of the call", await until(async () => (await shown(tab, "#start")) === true))
  await close(tab)
  check("and closing it ends the call", await until(async () => (await snapshot())?.errorCode === "page-closed", 15_000), await snapshot())
  await close(web)

  console.log("a phone")
  args.enter(false)
  const { tab: phone, button } = await signedIn(true)
  check("a touch screen has the call button, without the room", button)
  await phone.shot("25-phone-plain")
  args.enter(true)
  await phone.send("Page.navigate", { url: `${args.base}/?session=${args.session}` })
  check("and in it", await until(() => there(phone, "Call"), 30_000))
  await phone.shot("26-phone-room")
  await press(phone, "Call", true)
  check("a touch makes the call in the bar", await connected(phone), [await bar(phone), await snapshot()])
  check("which fits, with buttons for a finger", (await phone.read("document.documentElement.scrollWidth <= 390 && [...document.querySelectorAll('#bar button')].every((b) => b.hidden || b.closest('[hidden]') || b.getBoundingClientRect().right <= 390 && b.getBoundingClientRect().height >= 44)")) === true)
  check("pulling down does not reload", (await phone.read("getComputedStyle(document.documentElement).overscrollBehaviorY + getComputedStyle(document.body).overscrollBehaviorY")) === "nonenone")
  check("and is the only place with its buttons", await onlyInBar(phone))
  await phone.shot("27-phone-in-call")
  check("its warning", await until(async () => /Are you there\?/.test(await bar(phone)), SILENCE_S * 1000 + 50_000), await bar(phone))
  await phone.shot("28-phone-warning")
  await phone.click("#end")
  await until(async () => !(await args.state()).active)
  await close(phone)
  args.enter(false)
}
async function main(): Promise<void> {
  const wav = join(root, "voice.wav")
  voiceWav(wav)
  const gateway = await startGateway()
  const port = await freePort()
  const seen: string[] = []
  const openCode = { port: 0 }
  const enter = { on: false }
  const proxy = startProxy(port, seen, openCode, enter)
  const { rpc, project, session, other: otherSession, voiceModels, port: openCodePort } = await startOpenCode(gateway.port, { url: `http://localhost:${proxy}/apex-call`, port })
  openCode.port = openCodePort
  const start = () => rpc("call.start", { sessionID: session, directory: project, lang: "es", web: true })
  const state = async () => (await rpc("call.state", {})) as { active: boolean; snapshot: Record<string, any> | null }

  console.log("the link")
  // The plugin loads with the first request of its folder.
  await until(async () => (await rpc("call.status", {})).enabled !== undefined, 30_000)
  check("the page of the room is served before any call", await until(() => fetch(`http://localhost:${proxy}/apex-call/room`).then((r) => r.status === 200, () => false), 20_000))
  const room = (browser: Awaited<ReturnType<typeof startBrowser>>) => inTheRoom(browser, { base: `http://localhost:${proxy}`, session, other: otherSession, enter: (on, down = false) => void Object.assign(enter, { on, down }), state })
  if (ONLY === "room") return room(await startBrowser(wav))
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

  console.log("the call, in the page: the browser blocks the small window")
  await tab.read("window.open = () => null, true")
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
  if (float && SHOTS) {
    await until(async () => (await shown(float!, "#notice")) === true, SILENCE_S * 1000 + 3_000)
    await float.send("Emulation.setDeviceMetricsOverride", { width: 340, height: 260, deviceScaleFactor: 2, mobile: false })
    await float.shot("3b-floating-question")
    await float.send("Emulation.clearDeviceMetricsOverride")
    // The controls go back to their place before the next press.
    await wait(500)
  }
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

  await fromOpenCode(browser, { url: `http://localhost:${proxy}/?session=${session}&auth_token=${encodeURIComponent(btoa(`opencode:${PASSWORD}`))}`, state })

  console.log("the small window that does not come")
  const ready = async (url: string) => {
    const tab = await browser.open(url)
    await until(async () => (await shown(tab, "#start")) === true)
    return tab
  }
  await wait(1_000)
  const first = await ready(String(((await start()) as { url?: string }).url))
  await first.read("(() => { const open = window.open.bind(window); window.open = (...a) => { const w = open(...a); w.close(); return w } })(), true")
  await first.click("#start")
  check("closed before its page ran: the page offers Start at once, and says why", (await until(async () => /se cerró antes de abrir la llamada/.test(String(await words(first, ".help"))), 4_000)) && (await shown(first, "#start")) === true && (await state()).snapshot?.stage === "mic", await words(first, ".help"))
  await first.send("Page.navigate", { url: "about:blank" })
  check("leaving it ends the call", await until(async () => (await state()).snapshot?.errorCode === "page-closed", 8_000), (await state()).snapshot)
  const free = (await start()) as { url?: string; code?: string }
  check("another call can be made right then", typeof free.url === "string", free.code)
  const failing = await ready(String(free.url))
  // The page of a link that is not valid: no script runs in it.
  await failing.read("(() => { const open = window.open.bind(window); window.open = (url, ...a) => open(url.replace(/[^/]{43}\\?window$/, 'A'.repeat(43)), ...a) })(), true")
  await failing.click("#start")
  check("an error page in it: the page offers the call again", (await until(async () => (await shown(failing, "#start")) === false)) && (await until(async () => (await shown(failing, "#start")) === true, 15_000)), await words(failing, "#state"))
  check("the error page is gone", await until(async () => (await browser.find("A".repeat(43))) === undefined))
  await failing.shot("14-offered-again")
  await failing.click("#start")
  // Longer than the daemon waits: a call that does not begin says what was missing.
  check("and the call is made in the page", await until(async () => (await state()).snapshot?.elapsedMs > 0, 25_000), (await state()).snapshot)
  await failing.click("#end")
  await until(async () => !(await state()).active)

  console.log("a page that goes away")
  await wait(6_000)
  const again = (await start()) as { url: string; error?: string }
  const other = await browser.open(again.url)
  await until(async () => (await shown(other, "#start")) === true)
  await other.read("window.open = () => null, true")
  await other.click("#start")
  check("another call works", await until(async () => (await state()).snapshot?.elapsedMs > 0, 20_000), again.error ?? (await state()).snapshot)
  await other.send("Page.navigate", { url: "about:blank" }).catch(() => undefined)
  check("leaving the page ends the call, and OpenCode says why", await until(async () => (await state()).snapshot?.errorCode === "page-closed", 15_000), (await state()).snapshot)
  check("the page reached the daemon only through the proxy", ["GET page", "GET down", "POST up", "POST offer"].every((r) => seen.includes(r)), [...new Set(seen)])
  if (ONLY !== "page") {
    await wait(1_000)
    await room(browser)
  }
}

const limit = setTimeout(() => {
  console.log("  ✗ it took too long")
  void finish(1)
}, 600_000)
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