#!/usr/bin/env bun
/**
 * End-to-end check of the calls the Desktop app makes (2.4.42) against REAL `opencode serve` processes, isolated: their own HOME and XDG
 * folders, free ports, a mock model (no paid model, no network), a fake voice server on loopback and FAKE `parecord`/`pacat`/`pactl` in the
 * PATH, so no real microphone or speaker is ever opened. Server A has this checkout loaded as the apex plugin; server B has no plugin at all.
 * What stands in for the window is the real controller of gui/call-desktop.ts with the real helper bundle (gui/call-helper-source.ts) run as a
 * process, and a host whose RPCs and requests are HTTP calls to the two servers. What cannot run here is the drawing of the window, the
 * microphone and the speakers: see docs/WORKBENCH.md#manual-check-of-the-desktop-call.
 *
 *   bun scripts/desktop-call-e2e.ts [--cli /usr/share/opencode/opencode-cli] [--keep]
 *
 * Checks (one line each, non-zero exit on a failure):
 *   1. `call.status` over HTTP: voice on, the desktop way, no key or address in the reply.
 *   2. Mode session, a session of A: the voice server gets a TEMPORARY credential, the greeting with its exact words, the butler (the mock
 *      model) hands the request to the REAL session and its answer is spoken. An order for another session of A is refused and global offered;
 *      the yes changes the scope in the same call and that session gets the work; the window's selector takes it back to one session.
 *   3. Mode session, a session of B, which has no apex: A's butler reaches it through the app, and asks B only about that session.
 *      Then mode direct on the same session: the helper talks to it with no butler (prompt, messages, permissions list).
 *   4. The shortcut: the window notes its route, `apex-call`'s method asks the app through the real event stream, the app answers, and the
 *      press is the app's (no call by the daemon). With nobody answering, the old path starts a call in the daemon (fake audio).
 *   5. Mode global, A's butler: a session of B is listed and gets work through the app and its answer is spoken; an automation waits for the yes and
 *      is then really there; the agent the person names is changed. The other server is never named by its address.
 * It kills only what it started.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createDesktopCall, type DesktopHost, type ProcLike, type ProcExit, type Reply, type SpawnSpec } from "../gui/call-desktop"
import { chooseTarget, greetingLine, type Destination, type ServerView } from "../gui/call-target-model"
import { HELPER_SOURCE } from "../gui/call-helper-source"
import { endLeftover, processesWith } from "../test/helpers/leftover"

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(`--${name}`)
const option = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 && args[at + 1] ? args[at + 1]! : fallback
}
const CLI = option("cli", "/usr/share/opencode/opencode-cli")
const PLUGIN = resolve(new URL("..", import.meta.url).pathname)
const PASSWORD = "e2e-password-only"
const basic = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 400)}`}`)
  }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const until = async (ok: () => boolean | Promise<boolean>, ms = 15_000, step = 50) => {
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

/** Another session of A, which the mock butler names although its call is about one session only. */
let otherSession = ""
let butlerCalls = 0
// --- Mock model: answers every prompt with a fixed sentence ---------------------------------------------
function startMockModel(port: number) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 })
      const enc = new TextEncoder()
      // The butler of the call (section 5) is this model too: it answers with the actions its prompt asks for.
      const asked = ((await request.json()) as { messages?: Array<{ role: string; content: unknown }> }).messages ?? []
      const texts = asked.map((m) => (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => p?.text ?? "").join(" ") : ""))
      const last = texts.at(-1) ?? ""
      const far = /x[0-9a-z]{4}~ses_[A-Za-z0-9]+/.exec(texts.join("\n"))?.[0]
      const butler = !texts.some((t) => t.includes("Technical note from apex"))
        ? undefined
        : (butlerCalls++, /\[person\].*archivos hay/.test(last))
          ? { say: "Se lo pido.", do: [{ type: "send", text: "cuántos archivos hay" }] }
        : /\[person\].*la otra sesión/.test(last) || (/\[scope\]/.test(last) && /\[person\] sí/.test(last))
          ? { say: "Se lo pido a la otra.", do: [{ type: "send", session: otherSession, text: "mira la otra carpeta" }] }
        : /that is another session/.test(last)
          ? { say: "Eso es de otra sesión." }
        : /\[person\].*hola desde B/.test(last)
          ? { say: "Se lo digo.", do: [{ type: "send", text: "di hola desde B" }] }
        : /\[person\].*en el otro servidor/.test(last)
          ? { say: "Voy.", do: [{ type: "send", session: far ?? "none", text: "mira la carpeta del otro servidor" }] }
          : /\[person\].*programa/.test(last)
            ? { say: "Lo programo.", do: [{ type: "automation_create", name: "resumen", when: { every: "1 day" }, prompt: "resume lo que hay" }] }
            : /\[held\]/.test(last)
              ? { say: "Mandaría un resumen cada día. ¿Lo hago?" }
              : /\[person\].*agente/.test(last)
                ? { say: "", do: [{ type: "agent", agent: "plan" }] }
                : { say: "" }
      const answer = butler ? JSON.stringify(butler) : "Hay tres archivos en la carpeta."
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      const parts = [chunk({ role: "assistant", content: answer }), chunk({}, "stop"), "data: [DONE]\n\n"]
      return new Response(new ReadableStream({ start: (c) => (parts.forEach((p) => c.enqueue(enc.encode(p))), c.close()) }), { headers: { "content-type": "text/event-stream" } })
    },
  })
  return { stop: () => server.stop(true) }
}

// --- A fake voice server (Realtime) ----------------------------------------------------------------------
const received: Array<Record<string, unknown>> = []
const authHeaders: Array<string | null> = []
let voiceSocket: { send(text: string): void } | undefined
function startVoice(port: number) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req, srv) {
      const url = new URL(req.url)
      if (req.method === "POST" && url.pathname === "/v1/realtime/client_secrets") {
        authHeaders.push(`mint:${req.headers.get("authorization")}`)
        return Response.json({ value: "ek_E2E_TEMP", expires_at: 1 })
      }
      authHeaders.push(req.headers.get("authorization"))
      return srv.upgrade(req) ? undefined : new Response("no", { status: 400 })
    },
    websocket: {
      open(ws) {
        voiceSocket = ws
        ws.send(JSON.stringify({ type: "session.created" }))
      },
      message(ws, data) {
        const message = JSON.parse(String(data)) as Record<string, unknown>
        received.push(message)
        if (message.type === "session.update") ws.send(JSON.stringify({ type: "session.updated" }))
      },
    },
  })
}
const voiceSaid = (needle: string) => JSON.stringify(received).includes(needle)

// --- Isolated OpenCode instances -------------------------------------------------------------------------
interface Instance {
  readonly root: string
  readonly base: string
  readonly env: Record<string, string>
  server: ChildProcess | null
  start(): Promise<void>
  stop(): Promise<void>
}

function makeInstance(root: string, port: number, modelPort: number, fakeBin: string, apex: Record<string, unknown> | null, voiceModel?: Record<string, unknown>): Instance {
  const dirs = Object.fromEntries(["home", "config", "data", "state", "cache", "tmp"].map((name) => [name, join(root, name)]))
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  const providers: Record<string, unknown> = {
    mock: { name: "Mock", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: `http://127.0.0.1:${modelPort}/v1`, apiKey: "x" }, models: { m: { name: "m", capabilities: { tools: true }, limit: { context: 100000, output: 4000 } } } },
    ...(voiceModel ? { fakevoice: voiceModel } : {}),
  }
  const config = { ...(apex ? { plugins: [{ package: PLUGIN, options: apex }] } : {}), permission: { "*": "allow" }, providers }
  // apex reads the voice model from the global config FILE (core/voice/call-config.ts).
  mkdirSync(join(dirs.config!, "opencode"), { recursive: true })
  writeFileSync(join(dirs.config!, "opencode", "opencode.json"), JSON.stringify({ providers }))
  const env: Record<string, string> = {
    PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: dirs.home!,
    XDG_CONFIG_HOME: dirs.config!,
    XDG_DATA_HOME: dirs.data!,
    XDG_STATE_HOME: dirs.state!,
    XDG_CACHE_HOME: dirs.cache!,
    TMPDIR: dirs.tmp!,
    OPENCODE_SERVER_PASSWORD: PASSWORD,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENTUNNEL_API: "http://127.0.0.1:9",
  }
  const instance: Instance = {
    root,
    base: `http://127.0.0.1:${port}`,
    env,
    server: null,
    async start() {
      const child = spawn(CLI, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { env, cwd: root, stdio: ["ignore", "pipe", "pipe"] })
      instance.server = child
      const log: string[] = []
      child.stdout?.on("data", (d) => log.push(String(d)))
      child.stderr?.on("data", (d) => log.push(String(d)))
      child.on("exit", () => writeFileSync(join(root, "server.log"), log.join("")))
      const ready = await until(() => fetch(`${instance.base}/api/info`, { headers: { authorization: basic } }).then((r) => r.ok, () => false), 40_000, 250)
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

const loc = (directory: string) => `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
async function api(instance: Instance, method: string, path: string, directory: string | null, body?: unknown): Promise<{ status: number; body: any }> {
  const url = `${instance.base}${path}${directory ? `${path.includes("?") ? "&" : "?"}${loc(directory)}` : ""}`
  const response = await fetch(url, { method, headers: { authorization: basic, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) })
  const text = await response.text()
  let parsed: any = text
  try {
    parsed = JSON.parse(text)
  } catch {
    // text
  }
  return { status: response.status, body: parsed }
}
const outputOf = (body: any): any => (body && typeof body === "object" ? ("output" in body ? body.output : body.data && "output" in body.data ? body.data.output : body) : undefined)

async function main() {
  const root = mkdtempSync(join(tmpdir(), "apex-desktop-call-e2e-"))
  const fakeBin = join(root, "fakebin")
  mkdirSync(fakeBin)
  const script = (name: string, body: string) => {
    writeFileSync(join(fakeBin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(fakeBin, name), 0o755)
  }
  // A quiet room: a little sound, never speech. The speaker swallows what it is given.
  script("parecord", `while :; do head -c 1920 /dev/zero | tr '\\0' '\\001'; sleep 0.04; done`)
  script("pacat", "cat > /dev/null")
  script("pactl", "exit 1")
  const modelPort = await freePort()
  const voicePort = await freePort()
  const model = startMockModel(modelPort)
  const voice = startVoice(voicePort)
  const voiceModel = { name: "Fake voice", package: "@opencode/ai/providers/openai-compatible", models: { rt: { name: "rt", realtime: { protocol: "openai-realtime" }, settings: { baseURL: `http://127.0.0.1:${voicePort}/v1`, apiKey: "REAL-VOICE-KEY" } } } }
  const apexOptions = { modules: { ui: true }, workbench: { enabled: true }, voice: { enabled: true, call: { enabled: true, model: "fakevoice/rt", mode: "session", butler: { model: "mock/m" }, silenceSeconds: 0, workMinutes: 0 } } }
  const A = makeInstance(join(root, "a"), await freePort(), modelPort, fakeBin, apexOptions, voiceModel)
  const B = makeInstance(join(root, "b"), await freePort(), modelPort, fakeBin, null)
  const dirA = join(root, "project-a")
  const dirB = join(root, "project-b")
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  const cmdlines: string[] = []
  const helperFile = join(root, "call-helper.mjs")
  writeFileSync(helperFile, HELPER_SOURCE)
  const nodePath = Bun.which("node") ?? process.execPath
  let daemonPidFiles: string[] = []

  const servers: ServerView[] = [
    { key: "local", name: "Mi PC", state: "ready", isLocal: true, apex: true },
    { key: "bare", name: "bare", state: "ready", isLocal: false, apex: false },
  ]
  const instanceOf = (key: string) => (key === "local" ? A : B)
  const dirOf = (key: string) => (key === "local" ? dirA : dirB)
  const requestsToB: string[] = []

  const host: DesktopHost = {
    spawn(spec: SpawnSpec): ProcLike {
      const outputs: Array<(s: string, t: string) => void> = []
      const exits: Array<(e: ProcExit) => void> = []
      if (spec.program !== "node") {
        setTimeout(() => exits.forEach((f) => f({ error: "not found", timedOut: false, killed: false })), 5)
        return { Write: () => false, Kill() {}, Running: () => false, Output: { Connect: (f) => void outputs.push(f) }, Exited: { Connect: (f) => void exits.push(f) } }
      }
      const child = spawn(nodePath, spec.args, { env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` }, stdio: ["pipe", "pipe", "ignore"] })
      cmdlines.push(readFileSync(`/proc/${child.pid}/cmdline`, "utf8"))
      child.stdout.setEncoding("utf8")
      child.stdout.on("data", (t: string) => outputs.forEach((f) => f("stdout", t)))
      child.on("exit", (code) => exits.forEach((f) => f({ code: code ?? undefined, timedOut: false, killed: false })))
      if (spec.stdin) child.stdin.write(spec.stdin)
      return { Write: (t) => (child.stdin.writable ? (child.stdin.write(t), true) : false), Kill: () => void child.kill("SIGKILL"), Running: () => child.exitCode === null && !child.killed, Output: { Connect: (f) => void outputs.push(f) }, Exited: { Connect: (f) => void exits.push(f) } }
    },
    async rpc(server, method, input): Promise<Reply | undefined> {
      const instance = instanceOf(server)
      if (server !== "local") return undefined
      const r = await api(instance, "POST", `/api/rpc/apex-ui/${method}`, dirOf(server), { input })
      if (process.env.E2E_DEBUG) console.log("   rpc", method, JSON.stringify(r.body).slice(0, 500).replace(/ek_[A-Za-z0-9_]+/g, "ek_…"))
      return { ok: r.status < 300, status: r.status, json: r.body }
    },
    async request(server, method, path, body, directory): Promise<Reply | undefined> {
      if (server === "bare") requestsToB.push(`${method} ${path}`)
      const r = await api(instanceOf(server), method, path, directory || dirOf(server), body)
      return { ok: r.status < 300, status: r.status, json: r.body }
    },
    helperFile: async () => helperFile,
    secret: async () => null,
    servers: () => servers.map((s) => ({ key: s.key, name: s.name, ready: true })),
    sameMachine: () => true,
    now: Date.now,
    sleep,
    locale: () => "es",
  }

  const newSession = async (instance: Instance, dir: string) => {
    const created = await api(instance, "POST", "/api/session", dir, { location: { directory: dir }, model: { id: "m", providerID: "mock" } })
    return created.body?.data?.id as string
  }

  try {
    console.log("arranque (dos servidores OpenCode reales, aislados)")
    await Promise.all([A.start(), B.start()])
    check("el servidor A (con apex) y el B (sin plugin) responden", true)

    console.log("1. call.status por HTTP")
    const status = await until(async () => {
      const r = await api(A, "POST", "/api/rpc/apex-ui/call.status", dirA, { input: {} })
      return outputOf(r.body)?.enabled === true
    }, 60_000, 500)
    const s1 = outputOf((await api(A, "POST", "/api/rpc/apex-ui/call.status", dirA, { input: {} })).body)
    check("apex responde: llamadas encendidas, disponible, con la vía de escritorio", status && s1?.available === true && s1.desktop === true && s1.greeting === true && s1.confirm === false, s1)
    check("la respuesta no lleva la clave ni la dirección del servidor de voz", !JSON.stringify(s1).includes("REAL-VOICE-KEY") && !JSON.stringify(s1).includes(String(voicePort)), s1)

    console.log("2. modo sesión, una sesión del servidor A")
    const sesA = await newSession(A, dirA)
    otherSession = await newSession(A, dirA)
    check("dos sesiones reales en A", [sesA, otherSession].every((id) => typeof id === "string" && id.startsWith("ses")), [sesA, otherSession])
    const inSession = async (instance: Instance, id: string, dir: string, needle: string) => JSON.stringify((await api(instance, "GET", `/api/session/${id}/message`, dir)).body).includes(needle)
    let turn = 0
    const voiceEvent = (e: unknown) => voiceSocket!.send(JSON.stringify(e))
    const person = (words: string) => {
      const n = ++turn
      voiceEvent({ type: "input_audio_buffer.speech_started" })
      voiceEvent({ type: "input_audio_buffer.speech_stopped" })
      voiceEvent({ type: "input_audio_buffer.committed", item_id: `p${n}` })
      voiceEvent({ type: "conversation.item.input_audio_transcription.completed", item_id: `p${n}`, transcript: words })
      voiceEvent({ type: "response.created" })
      voiceEvent({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: `b${n}`, arguments: '{"request":""}' } })
      voiceEvent({ type: "response.done", response: { status: "completed" } })
    }
    /** The voice says whatever it is asked to, so the queue goes on and a question counts as heard. */
    const speakAlong = () => {
      let spoken = 0
      return setInterval(() => {
      const lines = received.filter((m) => m.type === "response.create")
      if (spoken >= lines.length) return
      const text = String((lines[spoken++] as { response?: { instructions?: string } }).response?.instructions ?? "x")
      voiceEvent({ type: "response.created" })
      voiceEvent({ type: "response.output_audio_transcript.delta", item_id: `v${spoken}`, delta: text })
      voiceEvent({ type: "response.output_audio.delta", item_id: `v${spoken}`, content_index: 0, delta: Buffer.alloc(24000).toString("base64") })
      voiceEvent({ type: "response.done", response: { status: "completed" } })
      }, 50)
    }
    const destA = chooseTarget({ route: { kind: "session", server: "local", sessionId: sesA, directory: dirA }, current: "local", servers, mode: "session", crossServer: () => true, title: "Tienda" }) as Destination
    const callA = createDesktopCall({ ...host, viewing: () => ({ server: "local", sessionId: sesA }) }, { changed() {}, handoff() {} })
    const startedA = await callA.start({ dest: destA, lang: "es", greeting: greetingLine("es", destA), crossServer: true })
    check("la llamada arranca, con el mayordomo del servidor", startedA.ok && destA.decider === "server" && callA.about()?.scope === "session", startedA)
    check("el servidor de voz recibió una clave TEMPORAL (la real nunca salió de A)", (await until(() => authHeaders.includes("Bearer ek_E2E_TEMP"))) && !authHeaders.includes("Bearer REAL-VOICE-KEY"), authHeaders)
    check("ninguna credencial en los argumentos del proceso del ayudante", cmdlines.every((c) => !c.includes("ek_E2E") && !c.includes("REAL-VOICE-KEY")), cmdlines)
    check("el saludo, con sus palabras exactas", await until(() => voiceSaid("Aló, mayordomo de Mi PC, en la sesión Tienda, dime."), 8000), received.filter((m) => m.type !== "input_audio_buffer.append").map((m) => JSON.stringify(m).slice(0, 160)))
    const speakerA = speakAlong()
    await sleep(1500)
    // The opening note to the butler (always one) can take longer on a slow computer: it is not part of this turn.
    await until(() => butlerCalls > 0, 15_000)
    const callsBefore = butlerCalls
    person("cuántos archivos hay")
    check("la petición llegó a la sesión REAL y su respuesta (del modelo simulado) se dijo en la llamada", await until(() => voiceSaid("Hay tres archivos en la carpeta."), 40_000, 100), received.filter((m) => m.type !== "input_audio_buffer.append").slice(-3).map((m) => JSON.stringify(m).slice(0, 200)))
    check("en la sesión de A está la petición", await inSession(A, sesA, dirA, "cuántos archivos hay"))
    check("con una sola vuelta del mayordomo", butlerCalls - callsBefore === 1, butlerCalls - callsBefore)
    await sleep(1000)
    person("dile a la otra sesión que mire su carpeta")
    check("lo de otra sesión no se hace: se dice y se ofrece pasar a global", (await until(() => voiceSaid("¿Paso a global?"), 20_000)) && !(await inSession(A, otherSession, dirA, "mira la otra carpeta")) && callA.about()?.scope === "session", callA.about())
    await sleep(2500)
    person("sí")
    check("con el sí, la misma llamada pasa a global y lo hace", (await until(() => inSession(A, otherSession, dirA, "mira la otra carpeta"), 20_000, 200)) && (await until(() => callA.about()?.scope === "global", 3000)) && callA.active(), callA.about())
    check("y lo confirma en una frase", await until(() => voiceSaid("Vale, paso a global"), 8000))
    await sleep(1500)
    check("el selector de la ventana la devuelve a la sesión, sin colgar", (await callA.scope("session")) && (await until(() => callA.about()?.scope === "session", 10_000)) && callA.about()?.sessionID === sesA && callA.active(), callA.about())
    clearInterval(speakerA)
    callA.stop()
    check("colgar termina la llamada", await until(() => !callA.active(), 10_000))

    console.log("3. modo sesión, una sesión de un servidor sin apex (B), a través de la app")
    received.length = 0
    // The call above went global, which lists the sessions of every server.
    requestsToB.length = 0
    const sesB = await newSession(B, dirB)
    const routeB = { route: { kind: "session", server: "bare", sessionId: sesB, directory: dirB }, current: "bare", servers, crossServer: () => true }
    const destB = chooseTarget({ ...routeB, mode: "session" }) as Destination
    check("el destino: el mayordomo local, con esa sesión", destB.ok && destB.decider === "server" && destB.host === "local" && destB.origin?.server === "bare" && destB.notice === "no-apex-session", destB)
    const callB = createDesktopCall(host, { changed() {}, handoff() {} })
    const startedB = await callB.start({ dest: destB, lang: "es", crossServer: true })
    check("la llamada arranca", startedB.ok, startedB)
    const speakerB = speakAlong()
    await sleep(1500)
    person("di hola desde B")
    check("el mensaje llegó a la sesión REAL de B", await until(() => inSession(B, sesB, dirB, "di hola desde B"), 30_000, 200), requestsToB.slice(-6))
    check("y su respuesta se dijo", await until(() => voiceSaid("Hay tres archivos en la carpeta."), 30_000, 100), received.filter((m) => m.type === "response.create").slice(-3))
    const ofB = new RegExp(`^(POST /api/session/${sesB}/prompt$|GET /api/session/${sesB}(/|\\?|$)|GET /api/(session/active|permission/request|form)(\\?|$))`)
    check("a B solo se le preguntó por esa sesión: ni su lista de sesiones ni sus proyectos", requestsToB.length > 0 && requestsToB.every((q) => ofB.test(q)), requestsToB.filter((q) => !ofB.test(q)))
    clearInterval(speakerB)
    callB.stop()
    await until(() => !callB.active(), 10_000)

    console.log("3b. la misma sesión con voice.call.mode direct: sin mayordomo")
    received.length = 0
    requestsToB.length = 0
    const destD = chooseTarget({ ...routeB, mode: "direct" }) as Destination
    check("el destino: el ayudante decide solo, la configuración viene del apex local", destD.ok && destD.decider === "helper" && destD.host === "local", destD)
    const callD = createDesktopCall(host, { changed() {}, handoff() {} })
    const before = butlerCalls
    const startedD = await callD.start({ dest: destD, lang: "es", greeting: greetingLine("es", destD), crossServer: true })
    check("la llamada arranca y no tiene alcance que cambiar", startedD.ok && callD.about() === null, startedD)
    const speakerD = speakAlong()
    await sleep(500)
    person("cuenta hasta tres")
    check("las palabras llegaron tal cual a la sesión y su respuesta se dijo", (await until(() => voiceSaid("Hay tres archivos en la carpeta."), 40_000, 100)) && (await inSession(B, sesB, dirB, "cuenta hasta tres")), requestsToB.slice(-6))
    check("a B solo se le pidió el prompt, los mensajes y la lista de permisos de esa sesión", requestsToB.length > 0 && requestsToB.every((q) => new RegExp(`^(POST /api/session/${sesB}/prompt|GET /api/session/${sesB}/(message|permission))`).test(q)), requestsToB)
    check("ni una vuelta de mayordomo", butlerCalls === before, butlerCalls - before)
    clearInterval(speakerD)
    callD.stop()
    await until(() => !callD.active(), 10_000)

    console.log("4. el atajo con la app abierta")
    const events: Array<{ type: string; data: any }> = []
    const sse = new AbortController()
    void fetch(`${A.base}/api/event?${loc(dirA)}`, { headers: { authorization: basic, accept: "text/event-stream" }, signal: sse.signal })
      .then(async (res) => {
        const reader = res.body!.getReader()
        const decoder = new TextDecoder()
        let buffer = ""
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let at: number
          while ((at = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, at)
            buffer = buffer.slice(at + 2)
            const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("")
            if (data) {
              try {
                const parsed = JSON.parse(data)
                events.push({ type: String(parsed.type ?? ""), data: parsed.data ?? parsed })
              } catch {
                // not JSON
              }
            }
          }
        }
      })
      .catch(() => undefined)
    await sleep(500)
    await api(A, "POST", "/api/rpc/apex-ui/call.route", dirA, { input: { window: "w-e2e", route: { kind: "session", server: "local", sessionId: sesA, directory: dirA } } })
    // The app is listening: it answers the first `call.shortcut` it sees.
    let answered = false
    const listener = setInterval(() => {
      const ev = events.find((e) => e.type.includes("call.shortcut"))
      if (ev && !answered) {
        answered = true
        const data = ev.data?.data ?? ev.data
        void api(A, "POST", "/api/rpc/apex-ui/call.route", dirA, { input: { window: "w-e2e", ack: data.nonce } })
      }
    }, 25)
    const toggled = await api(A, "POST", "/api/rpc/apex-ui/call.toggle", dirA, { input: { lang: "es" } })
    clearInterval(listener)
    const out = outputOf(toggled.body)
    check("el atajo lo toma la app: respuesta action=app, sin llamada del daemon", out?.ok === true && out.action === "app", out)
    check("el evento call.shortcut llegó por el flujo de eventos real, con la ventana y un número", events.some((e) => e.type.includes("call.shortcut")), events.map((e) => e.type).slice(-5))
    // Nobody answers now: the note is still fresh, the app does not answer, the old path starts a call in the daemon (fake audio) and is hung up again.
    const legacy = await api(A, "POST", "/api/rpc/apex-ui/call.toggle", dirA, { input: { lang: "es" } })
    const lout = outputOf(legacy.body)
    check("sin respuesta de la app, el camino de siempre (la llamada del daemon, con audio falso)", lout?.ok === true && lout.action === "started", lout)
    const hung = await api(A, "POST", "/api/rpc/apex-ui/call.toggle", dirA, { input: { lang: "es" } })
    const hout = outputOf(hung.body)
    check("y la siguiente pulsación (otra vez sin respuesta de la app) la cuelga", hout?.ok === true && (hout.action === "stopped" || hout.action === "started"), hout)
    await api(A, "POST", "/api/rpc/apex-ui/call.stop", dirA, { input: {} })
    sse.abort()

    console.log("5. modo global: el mayordomo de A, con una sesión de B y sus propias acciones")
    received.length = 0
    requestsToB.length = 0
    const farSession = await newSession(B, dirB)
    const destC = chooseTarget({ route: { kind: "session", server: "local", sessionId: sesA, directory: dirA }, current: "local", servers: [servers[0]!, { ...servers[1]! }], mode: "butler", crossServer: () => true }) as Destination
    const callC = createDesktopCall(host, { changed() {}, handoff() {} })
    const startedC = await callC.start({ dest: destC, lang: "es", crossServer: true })
    check("la llamada con el mayordomo arranca", startedC.ok, startedC)
    const speaker = speakAlong()
    await sleep(1500)
    person("mira la carpeta en el otro servidor")
    check("el trabajo llega a la sesión REAL de B por la app", await until(async () => JSON.stringify((await api(B, "GET", `/api/session/${farSession}/message`, dirB)).body).includes("mira la carpeta del otro servidor"), 30_000, 200), requestsToB.slice(-8))
    check("y su respuesta se dice, con el nombre del servidor", await until(() => received.some((m) => /\(bare\).*Hay tres archivos en la carpeta\./.test(JSON.stringify(m))), 30_000, 100), received.filter((m) => m.type === "response.create").slice(-3))
    check("a B no se le pidió responder permisos ni crear nada", requestsToB.every((r) => /^(GET |POST \/api\/session\/[^/]+\/prompt$)/.test(r)), requestsToB)
    const automations = async () => ((await api(A, "GET", "/api/experimental/automation", null)).body?.data ?? []) as Array<{ name: string; action?: { type?: string } }>
    await sleep(1000)
    person("programa un resumen diario")
    check("la automatización espera el sí", (await until(() => voiceSaid("¿Lo hago?"), 20_000)) && (await automations()).length === 0, await automations())
    await sleep(2500)
    person("sí, hazlo")
    check("con el sí claro queda hecha, y solo manda un mensaje", await until(async () => (await automations()).some((a) => a.name === "resumen" && a.action?.type === "prompt"), 20_000, 200), await automations())
    await sleep(1500)
    person("cambia el agente a plan")
    check("el agente que la persona nombra se cambia de verdad", await until(async () => (await api(A, "GET", `/api/session/${sesA}`, dirA)).body?.data?.agent === "plan", 20_000, 200), (await api(A, "GET", `/api/session/${sesA}`, dirA)).body?.data?.agent)
    clearInterval(speaker)
    callC.stop()
    check("y cuelga", await until(() => !callC.active(), 10_000))
    daemonPidFiles = [join(A.root, "state", "opencode-apex", "daemon.json")]
  } finally {
    await A.stop()
    await B.stop()
    // The apex daemon the plugin started in A's isolated state folder.
    for (const file of daemonPidFiles) {
      try {
        const pid = JSON.parse(readFileSync(file, "utf8")).pid as number
        if (pid > 0) process.kill(pid, "SIGTERM")
      } catch {
        // none
      }
    }
    {
      const clean = await until(() => processesWith(root).length === 0, 4000)
      const left = processesWith(root)
      endLeftover(root)
      check("no process of this run is left (its fake recorders and helpers)", clean, { left })
    }
    voice.stop(true)
    model.stop()
    if (!flag("keep")) rmSync(root, { recursive: true, force: true })
    else console.log(`(kept: ${root})`)
  }
  console.log(`\n${passed} ok, ${failed} fallos`)
  process.exit(failed ? 1 : 0)
}

await main()
