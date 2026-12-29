/**
 * The desktop call end to end without a window (gui/call-desktop.ts): the REAL helper bundle (gui/call-helper-source.ts) runs as a separate
 * process with fake `parecord`/`pacat`/`pactl` and a fake voice server on loopback; the server side is the real call handlers
 * (core/wb-voice-call-rpc.ts) with a fake session. Checks the credential path (stdin only, never in the process's arguments), a request of the
 * voice reaching a server's session and its answer being spoken, the helper's own decider through the app for a server with no apex, the relay
 * policy, a runtime that is missing (the next one is tried), a server that does not answer, and that the copy of the protocol parser in gui/
 * agrees with core/. The real microphone is never opened.
 * Run: bun test/call-desktop.test.ts
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { endLeftover, isAlive, processesWith } from "./helpers/leftover"
import { createDesktopCall, type DesktopHost, type ProcLike, type ProcExit, type Reply, type SpawnSpec } from "../gui/call-desktop"
import { chooseTarget, greetingLine, type Destination, type ServerView } from "../gui/call-target-model"
import { HELPER_SOURCE } from "../gui/call-helper-source"
import { lineSplitter as guiSplit, parseEvent as guiParse } from "../gui/call-helper-link"
import { lineSplitter as coreSplit, parseEvent as coreParse } from "../core/voice/helper-protocol"
import { createCallHandlers, type SessionPort } from "../core/wb-voice-call-rpc"
import { apexConfigSchema } from "../core/config"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await wait(25)
  }
  return cond()
}

console.log("the parser in gui/ agrees with core/")
{
  const samples = ['{"ev":"started"}', '{"ev":"failed","code":"mic","error":"x"}', '{"ev":"state","snapshot":{"phase":"listening","muted":false,"elapsedMs":1,"heard":"","said":"","model":"M"},"delegations":[{"id":"a","request":"r"}]}', '{"ev":"state","snapshot":null,"delegations":[]}', '{"ev":"request","id":"r1","method":"GET","path":"/api/session/s/message"}', '{"ev":"request","id":"r1","method":"DELETE","path":"/x"}', '{"ev":"ended"}', '{"ev":"nope"}', "not json", "[]", '{"ev":"state","snapshot":{"phase":"weird"},"delegations":[]}']
  check("the same events, the same refusals", samples.every((s) => JSON.stringify(guiParse(s)) === JSON.stringify(coreParse(s))), samples.filter((s) => JSON.stringify(guiParse(s)) !== JSON.stringify(coreParse(s))))
  const a = guiSplit()
  const b = coreSplit()
  const chunks = ["ab\nc", "d\n\r\n", "e"]
  check("the line splitters agree", JSON.stringify(chunks.flatMap((c) => a.push(c))) === JSON.stringify(chunks.flatMap((c) => b.push(c))) && a.rest() === b.rest())
}

const root = mkdtempSync(join(tmpdir(), "apex-desk-"))
const bin = join(root, "bin")
process.env.APEX_FAKE_DIR = root
mkdirSync(bin)
const script = (name: string, body: string) => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}
// A quiet room: a little sound (the call counts the microphone as alive) but not speech, so the greeting is not skipped.
script("parecord", "echo $$ >> \"$APEX_FAKE_DIR/parecord.pids\"\nwhile :; do head -c 1920 /dev/zero | tr '\\0' '\\001'; sleep 0.04; done")
script("pacat", "cat > /dev/null")
script("pactl", "exit 1")
const helperFile = join(root, "call-helper.mjs")
writeFileSync(helperFile, HELPER_SOURCE)

const received: Array<Record<string, unknown>> = []
const headers: Array<string | null> = []
let socket: { send(text: string): void } | undefined
const voice = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req, srv) {
    headers.push(req.headers.get("authorization"))
    return srv.upgrade(req) ? undefined : new Response("no", { status: 400 })
  },
  websocket: {
    open(ws) {
      socket = ws
      ws.send(JSON.stringify({ type: "session.created" }))
    },
    message(ws, data) {
      const message = JSON.parse(String(data)) as Record<string, unknown>
      received.push(message)
      if (message.type === "session.update") ws.send(JSON.stringify({ type: "session.updated" }))
    },
  },
})

const nodePath = Bun.which("node") ?? process.execPath
const helpers: Array<ReturnType<typeof spawn>> = []
const recorderPids = (): number[] => (existsSync(join(root, "parecord.pids")) ? readFileSync(join(root, "parecord.pids"), "utf8").split("\n").map(Number).filter((n) => n > 0) : [])
const cmdlines: string[] = []
const seen = { programs: [] as string[] }

/** A ProcLike over a real child process. `missing`: programs that do not exist on this fake computer. */
function realSpawn(missing: string[] = [], oldNode = false) {
  return (spec: SpawnSpec): ProcLike => {
    seen.programs.push(spec.program)
    const outputs: Array<(stream: string, text: string) => void> = []
    const exits: Array<(exit: ProcExit) => void> = []
    if (missing.includes(spec.program) || !["node", "bun"].includes(spec.program)) {
      setTimeout(() => exits.forEach((f) => f({ error: `${spec.program}: not found`, timedOut: false, killed: false })), 5)
      return { Write: () => false, Kill() {}, Running: () => false, Output: { Connect: (f) => void outputs.push(f) }, Exited: { Connect: (f) => void exits.push(f) } }
    }
    // `oldNode`: a Node with no WebSocket, whatever flag it is given.
    const args = oldNode && spec.program === "node" ? ["--no-experimental-websocket", ...spec.args.filter((a) => !a.startsWith("--"))] : spec.args
    const child = spawn(spec.program === "node" ? nodePath : process.execPath, args, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ["pipe", "pipe", "ignore"] })
    helpers.push(child)
    cmdlines.push(readFileSync(`/proc/${child.pid}/cmdline`, "utf8"))
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (text: string) => outputs.forEach((f) => f("stdout", text)))
    child.on("exit", (code) => exits.forEach((f) => f({ code: code ?? undefined, timedOut: false, killed: false })))
    if (spec.stdin) child.stdin.write(spec.stdin)
    return {
      Write: (text) => (child.stdin.writable ? (child.stdin.write(text), true) : false),
      Kill: () => void child.kill("SIGKILL"),
      Running: () => child.exitCode === null && !child.killed,
      Output: { Connect: (f) => void outputs.push(f) },
      Exited: { Connect: (f) => void exits.push(f) },
    }
  }
}

const local: ServerView = { key: "local", name: "Mi PC", state: "ready", isLocal: true, apex: true }
const bare: ServerView = { key: "http://bare:4096", name: "bare", state: "ready", isLocal: false, apex: false }

function world(options: { voiceUrl?: string } = {}) {
  const prompts: Array<{ sessionID: string; text: string }> = []
  const session: SessionPort = {
    async prompt(sessionID, _d, text) {
      prompts.push({ sessionID, text })
      return true
    },
    async messages() {
      const sent = prompts.at(-1)?.text ?? ""
      return { data: [{ type: "user", text: sent, time: { created: 5 } }, { type: "assistant", time: { created: 6 }, content: [{ type: "text", text: "Hay tres archivos." }] }, { type: "idle", time: { created: 7 } }] }
    },
  }
  const base = apexConfigSchema.parse({ voice: { enabled: true, call: { enabled: true, model: "p/m", mode: "direct" } } })
  const handlers = createCallHandlers({
    config: () => base.voice,
    daemon: { async post() { throw new Error("the daemon is not used") } },
    session,
    resolve: () => ({ ok: true, target: { ref: "p/m", name: "Fake", protocol: "openai-realtime", model: "m", url: options.voiceUrl ?? `ws://127.0.0.1:${voice.port}/v1/realtime?model=m`, authorization: "Bearer REAL-KEY" } }),
    fetch: (async () => new Response(JSON.stringify({ value: "ek_TEMP" }), { status: 200 })) as unknown as typeof fetch,
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  })
  return { handlers, prompts }
}

function makeHost(w: ReturnType<typeof world>, extra: Partial<DesktopHost> & { servers?: DesktopHost["servers"] } = {}) {
  const requests: Array<{ server: string; method: string; path: string }> = []
  let lastPrompt = ""
  const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null
  const rpcs: string[] = []
  const host: DesktopHost = {
    spawn: realSpawn(),
    async rpc(server, method, input) {
      rpcs.push(`${server}:${method}`)
      const handler = w.handlers[method]
      if (!handler) return undefined
      return { ok: true, json: { output: await handler(input as never) } }
    },
    async request(server, method, path, body) {
      requests.push({ server, method, path })
      if (method === "POST" && isRecord(body) && typeof body.text === "string") lastPrompt = body.text
      if (path.includes("/message")) return { ok: true, status: 200, json: { data: [{ type: "user", text: lastPrompt, time: { created: 5 } }, { type: "assistant", time: { created: 6 }, content: [{ type: "text", text: "Respuesta desde bare." }] }, { type: "idle", time: { created: 7 } }] } }
      return { ok: true, status: 204 }
    },
    helperFile: async () => helperFile,
    secret: async () => null,
    servers: () => [local, bare].map((s) => ({ key: s.key, name: s.name, ready: s.state === "ready" })),
    sameMachine: (key) => key === "local",
    now: Date.now,
    sleep: wait,
    locale: () => "es",
    ...extra,
  }
  return { host, requests, rpcs }
}

const flow = async () => {
  received.length = 0
  headers.length = 0
  await wait(10)
}

console.log("decider server: the session of a server with apex")
{
  await flow()
  const w = world()
  const { host, rpcs } = makeHost(w)
  let changes = 0
  const call = createDesktopCall(host, { changed: () => void changes++, handoff() {} })
  const target = chooseTarget({ route: { kind: "session", server: "local", sessionId: "ses_1", directory: "/p" }, current: "local", servers: [local, bare], mode: "direct", crossServer: () => true })
  const dest = target as Destination
  const greeting = greetingLine("es", dest)
  const started = await call.start({ dest, lang: "es", greeting, crossServer: true })
  check("it starts", started.ok, started)
  // `started` comes before the helper's socket opens (its engine does not wait for it): wait for the first request to the voice server.
  await until(() => headers.length > 0, 5000)
  check("the voice server got the temporary credential, not the key", headers[0] === "Bearer ek_TEMP", headers)
  check("the process was started with no credential in its arguments", cmdlines.length > 0 && cmdlines.every((c) => !c.includes("ek_TEMP") && !c.includes("REAL-KEY") && !c.includes("Bearer")), cmdlines)
  check("the program used was node, the first of the list", seen.programs[0] === "node")
  check("the call has a destination", call.destination()?.mode === "direct")
  check("the greeting is said with its exact words, a moment after it connects", await until(() => JSON.stringify(received).includes("Aló, sesión de Mi PC, dime.")), received.filter((m) => m.type !== "input_audio_buffer.append").map((m) => JSON.stringify(m).slice(0, 200)))
  socket!.send(JSON.stringify({ type: "response.created" }))
  socket!.send(JSON.stringify({ type: "response.done" }))
  await until(() => received.some((m) => m.type === "session.update"))
  check("the helper's session is configured and the microphone feeds it", await until(() => received.some((m) => m.type === "input_audio_buffer.append")))
  check("the call listens (state reached the window)", await until(() => call.snapshot()?.phase === "listening"), call.snapshot())
  socket!.send(JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", transcript: "lista los archivos" }))
  socket!.send(JSON.stringify({ type: "response.created" }))
  socket!.send(JSON.stringify({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c1", arguments: '{"request":"lista los archivos"}' } }))
  check("the request reaches the session of the server", await until(() => w.prompts.length === 1), w.prompts)
  socket!.send(JSON.stringify({ type: "response.done" }))
  socket!.send(JSON.stringify({ type: "response.created" }))
  socket!.send(JSON.stringify({ type: "response.done" }))
  check("and its answer is spoken by the voice", await until(() => JSON.stringify(received).includes("Hay tres archivos."), 20000), received.filter((m) => m.type !== "input_audio_buffer.append").map((m) => JSON.stringify(m).slice(0, 300)))
  check("the window syncs through the server's RPC", await until(() => rpcs.includes("local:call.remote.start") && rpcs.filter((r) => r === "local:call.remote.sync").length >= 2, 10000))
  call.mute(true)
  check("mute shows at once and reaches the helper", call.snapshot()?.muted === true)
  call.stop()
  check("hanging up ends the call and tells the server", await until(() => !call.active() && rpcs.includes("local:call.stop")), { rpcs: rpcs.slice(-3) })
  check("the snapshot ends as ended", call.snapshot()?.phase === "ended")
}

console.log("decider helper: a session of a server with no apex, through the app")
{
  await flow()
  const w = world()
  const { host, requests, rpcs } = makeHost(w)
  const call = createDesktopCall(host, { changed() {}, handoff() {} })
  const dest = chooseTarget({ route: { kind: "session", server: bare.key, sessionId: "ses_b", directory: "/b" }, current: bare.key, servers: [local, bare], mode: "direct", crossServer: () => true }) as Destination
  check("the destination is the helper's own decider with the local settings", dest.decider === "helper" && dest.host === "local" && dest.notice === "no-apex-session")
  const started = await call.start({ dest, lang: "es", greeting: greetingLine("es", dest), crossServer: true })
  check("it starts", started.ok, started)
  check("no pump on the server: it was asked for the settings only", rpcs.includes("local:call.remote.start") && !rpcs.includes("local:call.remote.sync"))
  await until(() => received.some((m) => m.type === "session.update"))
  socket!.send(JSON.stringify({ type: "response.created" }))
  socket!.send(JSON.stringify({ type: "response.done" }))
  socket!.send(JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", transcript: "di hola" }))
  socket!.send(JSON.stringify({ type: "response.created" }))
  socket!.send(JSON.stringify({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c2", arguments: '{"request":"di hola"}' } }))
  check("the helper's request goes to the session's own server by the app", await until(() => requests.some((r) => r.server === bare.key && r.method === "POST" && r.path === "/api/session/ses_b/prompt")), requests)
  socket!.send(JSON.stringify({ type: "response.done" }))
  socket!.send(JSON.stringify({ type: "response.created" }))
  socket!.send(JSON.stringify({ type: "response.done" }))
  check("the local server's session was not touched", w.prompts.length === 0)
  check("the answer of that session is spoken", await until(() => JSON.stringify(received).includes("Respuesta desde bare"), 25000), received.filter((m) => m.type !== "input_audio_buffer.append").map((m) => JSON.stringify(m).slice(0, 300)))
  check("only that session's prompt and messages were asked of the server", requests.every((r) => r.server === bare.key && /^\/api\/session\/ses_b\/(prompt|message|permission)/.test(r.path)), requests)
  call.stop()
  await until(() => !call.active())
}

console.log("failures")
{
  await flow()
  const w = world()
  const dest = chooseTarget({ route: { kind: "session", server: "local", sessionId: "ses_1" }, current: "local", servers: [local, bare], mode: "direct", crossServer: () => true }) as Destination
  const silent = createDesktopCall(makeHost(w, { rpc: async () => undefined }).host, { changed() {}, handoff() {} })
  const r1 = await silent.start({ dest, lang: "en", crossServer: true })
  check("a server that does not answer: a clear code, nothing running", !r1.ok && r1.code === "daemon" && !silent.active(), r1)
  const refused = createDesktopCall(makeHost(w, { rpc: async () => ({ ok: true, json: { output: { error: "Voice calls are off.", code: "off" } } }) }).host, { changed() {}, handoff() {} })
  const r2 = await refused.start({ dest, lang: "en", crossServer: true })
  check("a refusal of the server keeps its code", !r2.ok && r2.code === "off")
  const noRuntime = createDesktopCall(makeHost(w, { spawn: realSpawn(["node", "bun"]) }).host, { changed() {}, handoff() {} })
  const r3 = await noRuntime.start({ dest, lang: "en", crossServer: true })
  check("no runtime on the computer: every one is tried, then a clear code", !r3.ok && r3.code === "helper" && !noRuntime.active(), r3)
  const fallback = createDesktopCall(makeHost(w, { spawn: realSpawn(["node"]) }).host, { changed() {}, handoff() {} })
  seen.programs.length = 0
  const r4 = await fallback.start({ dest, lang: "en", crossServer: true })
  check("without node the next runtime (bun) is used", r4.ok && seen.programs.slice(0, 2).join() === "node,bun", { r4, seen: seen.programs })
  fallback.stop()
  await until(() => !fallback.active())
  const oldNode = createDesktopCall(makeHost(w, { spawn: realSpawn([], true) }).host, { changed() {}, handoff() {} })
  seen.programs.length = 0
  const r6 = await oldNode.start({ dest, lang: "en", crossServer: true })
  check("a Node with no WebSocket says so and the next runtime (bun) takes the call", r6.ok && seen.programs.slice(0, 2).join() === "node,bun" && oldNode.active(), { r6, seen: seen.programs })
  oldNode.stop()
  await until(() => !oldNode.active())
  const deadVoice = world({ voiceUrl: "ws://127.0.0.1:1/v1/realtime?model=m" })
  const dead = createDesktopCall(makeHost(deadVoice).host, { changed() {}, handoff() {} })
  const r5 = await dead.start({ dest, lang: "en", crossServer: true })
  const ended = r5.ok ? await until(() => !dead.active(), 25000) : true
  check("a voice server that is down ends the call with a connect error the window can show", (!r5.ok || ended) && !dead.active() && (dead.snapshot()?.errorCode === "connect" || (!r5.ok && r5.code === "connect") || !!dead.snapshot()?.error), { r5, snap: dead.snapshot() })
}

console.log("the helper is killed in the middle of a call: its recorder goes with it")
{
  await flow()
  const w = world()
  const { host } = makeHost(w)
  const call = createDesktopCall(host, { changed() {}, handoff() {} })
  const dest = chooseTarget({ route: { kind: "session", server: "local", sessionId: "ses_k", directory: "/k" }, current: "local", servers: [local, bare], mode: "direct", crossServer: () => true }) as Destination
  const recordersBefore = recorderPids().length
  const started = await call.start({ dest, lang: "es", greeting: greetingLine("es", dest), crossServer: true })
  check("it starts", started.ok, started)
  const recording = await until(() => recorderPids().length > recordersBefore)
  const recorders = recorderPids().slice(recordersBefore)
  helpers.at(-1)?.kill("SIGKILL")
  check("the helper killed: its recorder goes with it", recording && (await until(() => recorders.every((p) => !isAlive(p)), 3000)), { recorders })
  await until(() => !call.active(), 5000)
}

console.log("nothing is left running from this suite")
{
  const clean = await until(() => processesWith(root).length === 0, 4000)
  const left = processesWith(root)
  endLeftover(root)
  check("no process of this suite is left (its fake recorders and helpers)", clean, { left })
}

voice.stop(true)
rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
