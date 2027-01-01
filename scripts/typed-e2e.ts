#!/usr/bin/env bun
/**
 * End-to-end check of how apex recognises what the person types (core/typed-ledger.ts, gui/typed.ts) and their own answers to a prompt
 * (core/own-answers.ts): an isolated OpenCode with this checkout as its plugin and a fake model, and its web page in a headless Chromium
 * with real key presses and clicks. Nothing of a running OpenCode is touched and nothing leaves this computer.
 *
 *   npm run build && CHROMIUM_BIN=/usr/bin/chromium bun scripts/typed-e2e.ts [--shots <folder>]
 *
 * Skipped (exit 0) without a Chromium or an OpenCode CLI. Limit its memory when the computer is busy:
 * `systemd-run --user --scope -p MemoryMax=3G bun scripts/typed-e2e.ts`.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { stopPreviewProcesses } from "./web-serve-machines.js"

const CHROMIUM = process.env.CHROMIUM_BIN ?? ""
const CLI = process.env.OPENCODE_BIN ?? "/usr/share/opencode/opencode-cli"
if (!existsSync(CHROMIUM) || !existsSync(CLI)) {
  console.log("skipped: set CHROMIUM_BIN (and OPENCODE_BIN when its CLI is not in /usr/share/opencode)")
  process.exit(0)
}
const shotsAt = process.argv.indexOf("--shots")
const SHOTS = shotsAt >= 0 ? resolve(process.argv[shotsAt + 1]!) : undefined
const PLUGIN = resolve(new URL("..", import.meta.url).pathname)
const PASSWORD = "typed-e2e-only"

let failed = 0
const cut = (value: unknown): string => String(typeof value === "string" ? value : JSON.stringify(value)).slice(0, 400)
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${!ok && detail !== undefined ? ` — ${cut(detail)}` : ""}`)
}
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
async function until(what: () => Promise<boolean> | boolean, ms = 15_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await what()) return true
  return what()
}

const root = mkdtempSync(join(tmpdir(), "apex-typed-"))
const dir = (name: string): string => {
  mkdirSync(join(root, name), { recursive: true })
  return join(root, name)
}
const children: ChildProcess[] = []

/** The fake model. `run: <JavaScript>` makes it call Code Mode's `execute`; the advisor's request gets the decision in ADVICE. */
const advice: { value: Record<string, unknown>; asked: string[] } = { value: { decision: "defer", reason: "e2e" }, asked: [] }
const model = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 })
    const messages = ((await request.json()) as { messages?: { role: string; content: unknown }[] }).messages ?? []
    const last = messages.at(-1)
    const text = typeof last?.content === "string" ? last.content : Array.isArray(last?.content) ? last.content.map((part: { text?: string }) => part?.text ?? "").join("\n") : ""
    const permission = last?.role === "user" ? /Permission (\S+)\nTool:/.exec(text)?.[1] : undefined
    if (permission) advice.asked.push(text)
    const code = permission
      ? `return await tools.apex_advisor_decide(${JSON.stringify({ requestID: permission, ...advice.value })})`
      : last?.role === "user" ? /(?:^|\n)run:\s*([\s\S]+)$/.exec(text)?.[1] : undefined
    const send = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const body = code
      ? send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: "execute", arguments: JSON.stringify({ code }) } }] }) + send({}, "tool_calls")
      : send({ role: "assistant", content: last?.role === "tool" ? `Result: ${text.slice(0, 200)}` : "This is a fixed answer." }) + send({}, "stop")
    return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  },
})

async function startOpenCode() {
  const port = await new Promise<number>((done, fail) => {
    const probe = createServer()
    probe.once("error", fail)
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number }
      probe.close(() => done(free))
    })
  })
  const providers = { mock: { name: "Mock", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: `http://127.0.0.1:${model.port}/v1`, apiKey: "x" }, models: { m: { name: "m", capabilities: { tools: true }, limit: { context: 100_000, output: 4_000 } } } } }
  const options = { modules: { ui: true, advisor: true, swarm: false }, advisor: { model: "mock/m", timeoutMs: 15_000, learn: { enabled: false }, hints: { enabled: false }, related: { enabled: false } } }
  const config = dir("config")
  mkdirSync(join(config, "opencode"), { recursive: true })
  writeFileSync(join(config, "opencode", "opencode.json"), JSON.stringify({ providers, model: "mock/m", plugins: [{ package: PLUGIN, options }], permission: { "*": "allow" } }))
  const child = spawn(CLI, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: root,
    stdio: ["ignore", "ignore", "inherit"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir("home"), XDG_CONFIG_HOME: config, XDG_DATA_HOME: dir("data"), XDG_STATE_HOME: dir("state"), XDG_CACHE_HOME: dir("cache"), APEX_DAEMON_HOME: dir("daemon"), TMPDIR: dir("tmp"), OPENCODE_SERVER_PASSWORD: PASSWORD, OPENTUNNEL_API: "http://127.0.0.1:9" },
  })
  children.push(child)
  const base = `http://127.0.0.1:${port}`
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`, "content-type": "application/json" }
  const project = dir("project")
  const at = `location%5Bdirectory%5D=${encodeURIComponent(project)}`
  const api = async (method: string, path: string, body?: object): Promise<any> => {
    const reply = await fetch(`${base}${path}${path.includes("?") ? "&" : "?"}${at}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) })
    return reply.json().catch(() => null)
  }
  if (!(await until(() => fetch(`${base}/api/info`, { headers }).then((r) => r.ok, () => false), 40_000))) throw new Error("opencode serve did not start")
  const session = (await api("POST", "/api/session", { title: "typed e2e", model: { providerID: "mock", id: "m" } })).data.id as string
  return { api, base, project, session }
}

interface Tab {
  read(expression: string): Promise<any>
  send(method: string, params?: object): Promise<any>
  /** A real press in the middle of the element. */
  click(selector: string): Promise<void>
  press(name: string): Promise<void>
  has(name: string): Promise<boolean>
  /** Real key presses. `gap`: milliseconds between them. */
  type(text: string, gap?: number): Promise<void>
  enter(): Promise<void>
  shot(name: string): Promise<void>
}

async function openPage(url: string): Promise<Tab> {
  const profile = dir("chromium")
  const child = spawn(CHROMIUM, ["--headless=new", "--no-sandbox", "--no-first-run", "--disable-extensions", "--disable-background-networking", "--mute-audio", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1100,800", "about:blank"], { stdio: "ignore", env: { PATH: process.env.PATH, HOME: dir("home") } })
  children.push(child)
  const portFile = join(profile, "DevToolsActivePort")
  if (!(await until(() => existsSync(portFile) && readFileSync(portFile, "utf8").includes("\n"), 20_000))) throw new Error("Chromium did not start")
  const [port, path] = readFileSync(portFile, "utf8").trim().split("\n")
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`)
  await new Promise<void>((done, fail) => ((socket.onopen = () => done()), (socket.onerror = () => fail(new Error("no CDP")))))
  let seq = 0
  const replies = new Map<number, (message: any) => void>()
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id) replies.get(message.id)?.(message)
  }
  const raw = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((done, fail) => {
      const id = ++seq
      const timer = setTimeout(() => fail(new Error(`CDP ${method} did not answer`)), 20_000)
      replies.set(id, (message) => (clearTimeout(timer), replies.delete(id), message.error ? fail(new Error(cut(message.error.message))) : done(message.result)))
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  const { targetId } = await raw("Target.createTarget", { url })
  const { sessionId } = await raw("Target.attachToTarget", { targetId, flatten: true })
  const send = (method: string, params?: object) => raw(method, params, sessionId)
  const read: Tab["read"] = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value
  const click: Tab["click"] = async (selector) => {
    const at = String(await read(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return (b.x + b.width / 2) + ',' + (b.y + b.height / 2) })()`)).split(",").map(Number)
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: at[0], y: at[1], button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 })
  }
  const label = "((e.getAttribute('aria-label') || e.textContent || '').trim())"
  const named = (name: string) => `[...document.querySelectorAll('button,[role=button]')].filter((e) => ${label}.startsWith(${JSON.stringify(name)}))`
  return {
    read,
    send,
    click,
    has: async (name) => (await read(`${named(name)}.length > 0`)) === true,
    async press(name) {
      await read(`(() => { document.querySelector('[data-e2e]')?.removeAttribute('data-e2e'); ${named(name)}.at(-1).setAttribute('data-e2e', '') })()`)
      await click("[data-e2e]")
    },
    async type(text, gap = 30) {
      for (const key of text) {
        await send("Input.dispatchKeyEvent", { type: "keyDown", text: key, key, unmodifiedText: key })
        await send("Input.dispatchKeyEvent", { type: "keyUp", key })
        if (gap > 0) await wait(gap)
      }
    },
    async enter() {
      for (const type of ["rawKeyDown", "char", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "char" ? { text: "\r" } : {}) })
    },
    async shot(name) {
      if (!SHOTS) return
      mkdirSync(SHOTS, { recursive: true })
      writeFileSync(join(SHOTS, `${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"))
    },
  }
}

interface Message { id: string; type: string; text?: string; metadata?: Record<string, unknown> }

async function main(): Promise<void> {
  const { api, base, project, session } = await startOpenCode()
  const users = async (id = session): Promise<Message[]> => ((await api("GET", `/api/session/${id}/message?limit=50`))?.data ?? []).filter((m: Message) => m.type === "user")
  const find = async (text: string, id = session) => (await users(id)).find((m) => m.text === text)
  const ledger = (): Set<string> => {
    const out = new Set<string>()
    for (const found of new Bun.Glob("**/apex-typed.json").scanSync({ cwd: join(root, "state") })) for (const entry of JSON.parse(readFileSync(join(root, "state", found), "utf8")) as { id: string }[]) out.add(entry.id)
    return out
  }
  const page = await openPage(`${base.replace("127.0.0.1", "localhost")}/?session=${session}&auth_token=${encodeURIComponent(btoa(`opencode:${PASSWORD}`))}`)
  await until(async () => page.has("Enable"), 60_000)
  await page.shot("1-enable")
  await page.press("Enable")
  await wait(4_000)
  await page.shot("2-enabled")
  const BOX = "textarea"
  const sendText = async (text: string, gap?: number) => {
    await page.click(BOX)
    await page.type(text, gap)
    await page.enter()
    await until(async () => (await find(text)) !== undefined, 10_000)
    await wait(1_500)
    return find(text)
  }
  console.log("what is typed in the page")
  const first = await sendText("arregla el lint del panel")
  await page.shot("3-first")
  check("the first message is recognised", first !== undefined && ledger().has(first.id), { first, ledger: [...ledger()] })
  const second = await sendText("sube la rama main cuando pasen los tests")
  check("so is a plain follow-up, which carries no metadata", second !== undefined && second.metadata === undefined && ledger().has(second.id), second)
  const quick = await sendText("procede", 0)
  check("so is one typed and sent at once", quick !== undefined && ledger().has(quick.id), quick)
  let fast = 0
  for (let i = 0; i < 8; i++) {
    const text = `mensaje rápido número ${i}`
    await page.click(BOX)
    // In one go: the last letters and Enter with no wait between them.
    const keys = [...text].flatMap((key) => [page.send("Input.dispatchKeyEvent", { type: "keyDown", text: key, key, unmodifiedText: key }), page.send("Input.dispatchKeyEvent", { type: "keyUp", key })])
    await Promise.all([...keys, page.enter()])
    await until(async () => (await find(text)) !== undefined, 6_000)
    await wait(1_200)
    const message = await find(text)
    if (message && ledger().has(message.id)) fast++
    else console.log(`    missed ${i}: ${cut(message ?? (await users()).at(-1))}`)
  }
  check("eight sent with no pause between the last letter and Enter", fast === 8, fast)
  await api("POST", `/api/session/${session}/prompt`, { text: "publica la versión nueva", metadata: { agent: "build", model: { providerID: "mock", modelID: "m" } } })
  await until(async () => (await find("publica la versión nueva")) !== undefined)
  await wait(1_500)
  const forged = await find("publica la versión nueva")
  check("a message of the API with Desktop's keys is not", forged !== undefined && !ledger().has(forged.id), forged)
  const earlier = new Set((await users()).map((m) => m.id))
  // An invented value. There is no credentials file here, so OpenCode stores the message as it is: apex's record leaves it out all the same.
  await page.click(BOX)
  await page.type("usa demo=[secret:placeholder-value] en la prueba")
  await page.enter()
  await wait(3_000)
  const written = [...new Bun.Glob("**/apex-typed*").scanSync({ cwd: join(root, "state") })].map((name) => readFileSync(join(root, "state", name), "utf8")).join("\n")
  const captured = (await users()).filter((m) => !earlier.has(m.id))
  check("one with a credential for apex to capture leaves nothing in the record", captured.length === 1 && captured.every((m) => !ledger().has(m.id)) && !/"(?:hash|length)"/.test(written), captured)
  await page.shot("3b-credential")
  const typedIn = async (text: string, id = session) => {
    await until(async () => (await find(text, id)) !== undefined, 10_000)
    await wait(1_200)
    const message = await find(text, id)
    return message !== undefined && ledger().has(message.id)
  }

  console.log("other ways to send")
  await page.click(BOX)
  await page.send("Input.insertText", { text: "esto viene pegado\ncon dos líneas" })
  await page.enter()
  check("a pasted text", await typedIn("esto viene pegado\ncon dos líneas"), (await users()).at(-1))
  await api("POST", `/api/session/${session}/prompt`, { text: "run: for (let i = 0; i < 40; i++) await tools.shell({ command: 'sleep 0.2' }); return 1" })
  await wait(1_500)
  await page.click(BOX)
  await page.type("espera, antes mira el log")
  await page.enter()
  await wait(500)
  const queue = ((await api("GET", `/api/session/${session}/inbox`))?.data ?? []) as { id: string; type: string; payload?: { text?: string } }[]
  const waiting = queue.find((item) => item.payload?.text === "espera, antes mira el log")
  check("OpenCode's inbox tells of one that waits (core/inbox.ts reads it)", waiting?.type === "user", queue)
  await page.shot("4-queued")
  check("one sent while the agent works", await until(() => typedIn("espera, antes mira el log"), 25_000), (await users()).at(-1))
  check("… under the ID it has afterwards", waiting?.id === (await find("espera, antes mira el log"))?.id)
  const sessions = async (): Promise<string[]> => ((await api("GET", "/api/session?limit=50"))?.data ?? []).map((one: { id: string }) => one.id)
  const known = new Set(await sessions())
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "t", code: "KeyT", windowsVirtualKeyCode: 84, modifiers: 2 })
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "t", code: "KeyT", windowsVirtualKeyCode: 84, modifiers: 2 })
  if (!(await page.has("New session")) && !(await page.has("New chat"))) await page.read("history.pushState({}, '', '/')")
  for (const name of ["New session", "New chat", "New tab"]) if (await page.has(name)) { await page.press(name); break }
  await wait(1_500)
  await page.shot("5-draft")
  await page.click(BOX)
  await page.type("primer mensaje de una sesión nueva")
  await page.enter()
  let fresh: string | undefined
  await until(async () => (fresh = (await sessions()).find((id) => !known.has(id))) !== undefined && (await find("primer mensaje de una sesión nueva", fresh)) !== undefined, 10_000)
  check("the first message of a new session", fresh !== undefined && (await typedIn("primer mensaje de una sesión nueva", fresh)), { fresh, buttons: await page.read("[...document.querySelectorAll('button,[role=button]')].map((e) => e.getAttribute('aria-label') || e.textContent).join('|').slice(0, 300)") })
  await page.shot("6-new-session")

  console.log("his own answer to a prompt")
  const at = fresh ?? session
  const { location } = (await api("GET", `/api/session/${at}`)).data as { location?: { directory?: string } }
  const folder = (name: string) => join(location?.directory ?? project, name)
  mkdirSync(folder("a"), { recursive: true })
  mkdirSync(folder("b"), { recursive: true })
  advice.value = { decision: "allow", reason: "e2e" }
  const runs = (name: string) => api("POST", `/api/session/${at}/prompt`, { text: `run: return (await tools.shell({ command: 'rm -rf ${name}' })).output`, metadata: { automation: { id: "e2e", run: 1 } } })
  const pending = async () => ((await api("GET", `/api/session/${at}/permission`))?.data ?? []) as { id: string }[]
  await runs("a")
  check("with no order of his, rm -rf is left to him", await until(async () => (await pending()).length === 1, 20_000), advice.asked.at(-1))
  await wait(1_500)
  await page.shot("7-prompt")
  await page.press("Allow")
  check("he presses Allow, and it runs", await until(() => !existsSync(folder("a")), 10_000))
  await wait(1_500)
  await runs("b")
  check("the next one runs by the advisor's allow, which was told of his", (await until(() => !existsSync(folder("b")), 20_000)) && /allowed «rm -rf a»/.test(advice.asked.at(-1) ?? ""), { asked: advice.asked.at(-1), pending: await pending() })
  await page.shot("8-after")
  mkdirSync(folder("b"), { recursive: true })
  await page.click(BOX)
  await page.type("para un momento")
  await page.enter()
  await wait(2_500)
  await runs("b")
  check("after his next message, it asks him again", (await until(async () => (await pending()).length === 1, 20_000)) && existsSync(folder("b")), advice.asked.at(-1))
  await until(() => page.has("Deny"), 10_000)
  await page.shot("9-asked-again")
  await page.press("Deny")
  check("he presses Deny, and it does not run", (await until(async () => (await pending()).length === 0, 10_000)) && existsSync(folder("b")))
  await wait(1_000)
  const order = "borra la carpeta b cuando acabes"
  await page.click(BOX)
  await page.type(order)
  await page.enter()
  await wait(2_500)
  advice.value = { decision: "allow", reason: "e2e", quote: order }
  await runs("b")
  check("with an order he typed, the advisor's allow stands", await until(() => !existsSync(folder("b")), 20_000), { asked: advice.asked.at(-1), pending: await pending() })
  check("nothing in the log but ids and fingerprints", !readFileSync(join(root, "state", new Bun.Glob("**/apex-typed.json").scanSync({ cwd: join(root, "state") }).next().value!), "utf8").includes("momento"))
}

const stop = async (code: number) => {
  for (const child of children) child.kill("SIGTERM")
  await wait(1_500)
  for (const child of children) child.kill("SIGKILL")
  model.stop(true)
  await stopPreviewProcesses({ root, plugin: PLUGIN, env: { XDG_STATE_HOME: join(root, "state") } as NodeJS.ProcessEnv }).catch(() => undefined)
  rmSync(root, { recursive: true, force: true })
  process.exit(code)
}
process.on("SIGINT", () => void stop(1))
process.on("SIGTERM", () => void stop(1))
try {
  await main()
} catch (error) {
  failed++
  console.error(`failed: ${cut(error instanceof Error ? error.stack : error)}`)
}
console.log(failed === 0 ? "all passed" : `${failed} failed`)
await stop(failed === 0 ? 0 : 1)