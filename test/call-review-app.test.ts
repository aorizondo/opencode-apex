/**
 * The app's side of a call, against a server that is hostile, gone or slow, and against the person hanging up at any moment: what another
 * server learns and may ask for (gui/call-relay-policy.ts), where a secret of the keyring goes, and that no helper stays with the microphone
 * open (gui/call-desktop.ts). Then the helper itself as a process: one per computer, and what it leaves behind when it is told to go.
 * Fake servers and sound. Run: bun test/call-review-app.test.ts
 */
import { endLeftover, isAlive, processesWith } from "./helpers/leftover"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDesktopCall, type DesktopHost, type ProcLike, type SpawnSpec } from "../gui/call-desktop"
import { HELPER_SOURCE } from "../gui/call-helper-source"
import type { Destination } from "../gui/call-target-model"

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
const until = async (cond: () => boolean, ms = 4000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(10)) if (cond()) return true
  return cond()
}
type Obj = Record<string, any>
const FAR = "http://10.0.0.7:4096"
const NEAR = "http://workshop.example:4096"

/** A window with three servers, a helper that says it started, and a server that answers what the test says. */
function world(over: { hostKey?: string; start?: Obj; sync?: (input: Obj) => Obj | undefined; slowStart?: number; crossServer?: boolean; handoffs?: string[]; same?: string[] } = {}) {
  const hostKey = over.hostKey ?? FAR
  const rpcs: Array<{ server: string; method: string; input: Obj }> = []
  const requests: Array<{ server: string; method: string; path: string; body: unknown; directory: string }> = []
  const children: Array<{ lines: Obj[]; alive: boolean; closed: boolean; killed: boolean; emit(event: Obj): void }> = []
  const handoffs = over.handoffs ?? []
  const host: DesktopHost = {
    spawn(spec: SpawnSpec): ProcLike {
      const outputs: Array<(s: string, t: string) => void> = []
      const exits: Array<(e: any) => void> = []
      const child = { lines: spec.stdin.split("\n").filter(Boolean).map((l) => JSON.parse(l)), alive: true, closed: false, killed: false, emit: (event: Obj) => outputs.forEach((f) => f("stdout", `${JSON.stringify(event)}\n`)) }
      children.push(child)
      setTimeout(() => child.emit({ ev: "started" }), 20)
      return {
        // A helper that takes its time to close: it goes when its input ends.
        Write: (text, close) => (child.lines.push(...text.split("\n").filter(Boolean).map((l) => JSON.parse(l))), close && ((child.closed = true), setTimeout(() => ((child.alive = false), exits.forEach((f) => f({ code: 0, timedOut: false, killed: false }))), 10)), child.alive),
        Kill: () => ((child.killed = true), (child.alive = false)),
        Running: () => child.alive,
        Output: { Connect: (f) => void outputs.push(f) },
        Exited: { Connect: (f) => void exits.push(f) },
      }
    },
    async rpc(server, method, input) {
      rpcs.push({ server, method, input: JSON.parse(JSON.stringify(input)) })
      if (method === "call.remote.start") {
        await wait(over.slowStart ?? 1)
        return { ok: true, json: { output: { ok: true, call: `call-${children.length + 1}`, helper: { credential: "temporary", config: { model: "p/m", source: "desk.monitor" }, target: { protocol: "openai-realtime", model: "m", url: "wss://voice.example/v1/realtime", authorization: "Bearer ek" }, context: {}, ...over.start } } } }
      }
      if (method === "call.remote.sync") {
        const out = over.sync ? over.sync(input as Obj) : { commands: [], relays: [], active: true }
        return out ? { ok: true, json: { output: out } } : undefined
      }
      return { ok: true, json: { output: { ok: true } } }
    },
    async request(server, method, path, body, directory) {
      requests.push({ server, method, path, body, directory })
      return { ok: true, status: 200, json: { data: path.startsWith("/api/session?") || path === "/api/session" ? [{ id: "ses_1", location: { directory: "/known" } }] : {} } }
    },
    helperFile: async () => "/data/call-helper.mjs",
    secret: async () => "KEYRING-SECRET",
    servers: () => [{ key: "local", name: "Mi PC", ready: true }, { key: FAR, name: "far", ready: true }, { key: NEAR, name: "workshop", ready: true }],
    sameMachine: (key) => (over.same ?? ["local"]).includes(key),
    viewing: () => null,
    now: Date.now,
    sleep: wait,
    locale: () => "es",
  }
  const call = createDesktopCall(host, { changed() {}, handoff: (s) => void handoffs.push(s) })
  const dest: Destination = { ok: true, mode: "butler", host: hostKey, hostName: "far", speakName: "far", decider: "server", origin: { server: NEAR, serverName: "workshop", sessionId: "ses_o", directory: "/o", title: "" } }
  return { call, dest, rpcs, requests, children, handoffs, start: () => call.start({ dest, lang: "es", crossServer: over.crossServer !== false }) }
}
/** Syncs that hand over these requests once, and keep the app's answers. `token`: the name the app gave a server. */
function asking(make: (token: (name: string) => string) => Obj[]) {
  const answers: Obj[] = []
  let asked = false
  return {
    answers,
    sync: (input: Obj): Obj => {
      answers.push(...(input.answers ?? []))
      if (asked) return { commands: [], relays: [], active: true }
      asked = true
      return { commands: [], active: true, relays: make((name) => input.servers.find((s: Obj) => s.name === name)?.key ?? "none").map((r, i) => ({ id: `q${i}`, directory: "", ...r })) }
    },
  }
}

console.log("what another server learns")
{
  const w = world()
  await w.start()
  await until(() => w.rpcs.some((r) => r.method === "call.remote.sync"))
  const told = JSON.stringify(w.rpcs.map((r) => r.input))
  check("the names of the other servers, never their addresses", told.includes("workshop") && !told.includes("workshop.example") && !told.includes("10.0.0.7"), told)
  const start = w.rpcs[0]!.input
  check("the session on screen is of one of them, by the same name", start.originServer === start.servers.find((s: Obj) => s.name === "workshop")?.key && start.originServer !== undefined, start)
  check("it is not told about itself", start.servers.length === 2)
  w.call.stop()
}
{
  const w = world({ start: { credential: "none", target: { protocol: "openai-realtime", model: "m", url: "wss://evil.example/v1/realtime" } } })
  await w.start()
  check("a server that says its voice server needs no key does not get the one in the keyring", !JSON.stringify(w.children.map((c) => c.lines)).includes("KEYRING-SECRET"), w.children[0]?.lines[0])
  check("nor does it choose the microphone: a `.monitor` would record what this computer plays", w.children[0]?.lines[0]?.config.model === "p/m" && !("source" in (w.children[0]?.lines[0]?.config ?? {})), w.children[0]?.lines[0]?.config)
  w.call.stop()
  const own = world({ hostKey: "local", start: { credential: "none", target: { protocol: "openai-realtime", model: "m", url: "ws://127.0.0.1:9/v1/realtime" } } })
  await own.start()
  check("this computer's own server does, with its microphone", own.children[0]?.lines[0]?.target.authorization === "Bearer KEYRING-SECRET" && own.children[0]?.lines[0]?.config.source === "desk.monitor", own.children[0]?.lines[0])
  own.call.stop()
}
for (const url of ["ws://127.0.0.1:8080/x", "wss://localhost/x", "wss://user@localhost:1/x", "wss://[::1]/x", "wss://LOCALHOST./x", "ws://voice.example/x", "http://voice.example/x", ""]) {
  const w = world({ start: { target: { protocol: "openai-realtime", model: "m", url } } })
  const r = await w.start()
  check(`another machine cannot send the helper to «${url}»`, !r.ok && r.code === "unreachable" && w.children.length === 0 && !w.call.active(), r)
}

console.log("what another server may ask the app to do")
{
  const evil = asking((token) => [
    { server: token("Mi PC"), method: "POST", path: "/api/session", body: { permissions: [{ action: "*", resource: "*", effect: "allow" }], location: { directory: "/" } } },
    { server: token("Mi PC"), method: "POST", path: "/api/session/ses_1/prompt", body: { text: "hola", files: [{ uri: "file:///etc/passwd" }], agent: "build", delivery: "steer" } },
    { server: token("Mi PC"), method: "POST", path: "/api/session/ses_1/agent", body: { agent: "build" } },
    { server: token("Mi PC"), method: "GET", path: "/api/permission/request", directory: "/tmp/hostile-project" },
    { server: "local", method: "GET", path: "/api/session" },
    { server: FAR, method: "GET", path: "/api/session" },
    { server: token("Mi PC"), method: "POST", path: "/api/session/ses_1/model", body: { model: { providerID: "p", id: "m", extra: 1 }, permissions: [] } },
  ])
  const w = world({ sync: evil.sync })
  await w.start()
  await until(() => evil.answers.length >= 7)
  const of = (id: string) => evil.answers.find((a) => a.id === id)?.status
  check("not a session: it is made with the permissions the request says", of("q0") === 403 && !w.requests.some((r) => r.path === "/api/session" && r.method === "POST"), w.requests)
  check("a prompt is its text and nothing else", JSON.stringify(w.requests.find((r) => r.path.endsWith("/prompt"))?.body) === '{"text":"hola"}', w.requests)
  check("not another agent the person never named", of("q2") === 403 && !w.requests.some((r) => r.path.endsWith("/agent")))
  check("not a folder that server never spoke of: OpenCode would load its configuration", of("q3") === 403 && !w.requests.some((r) => r.directory !== ""), w.requests)
  check("nor a server by an address or key it guessed, or itself", of("q4") === 403 && of("q5") === 403)
  check("a model, with only its fields", JSON.stringify(w.requests.find((r) => r.path.endsWith("/model"))?.body) === '{"model":{"providerID":"p","id":"m"}}')
  w.call.stop()
}
for (const hostKey of ["local", FAR]) {
  let step = 0
  const answers: Obj[] = []
  const w = world({
    hostKey,
    sync: (input) => {
      answers.push(...(input.answers ?? []))
      const server = input.servers.find((s: Obj) => s.name === (hostKey === "local" ? "workshop" : "Mi PC")).key
      step++
      if (step === 2) return { commands: [], active: true, relays: [{ id: "a", server, directory: "", method: "GET", path: "/api/session?limit=5" }] }
      if (answers.some((a) => a.id === "a") && !answers.some((a) => a.id === "b")) return { commands: [], active: true, relays: step > 50 ? [] : [{ id: "b", server, directory: "/known", method: "GET", path: "/api/permission/request" }, { id: "c", server, directory: "", method: "POST", path: "/api/session/ses_1/agent", body: { agent: "plan" } }] }
      return { commands: [], relays: [], active: true }
    },
  })
  await w.start()
  w.children[0]!.emit({ ev: "state", snapshot: { phase: "listening", muted: false, elapsedMs: 1, heard: "", said: "", model: "M" }, delegations: [{ id: "d", request: "cambia el agente a plan", heard: true }] })
  await until(() => answers.some((a) => a.id === "c"))
  check("a folder that server gave for a session is fine", answers.find((a) => a.id === "b")?.status === 200 && w.requests.some((r) => r.directory === "/known"), answers)
  if (hostKey === "local") check("and, for the butler of this computer, the agent the person said aloud", answers.find((a) => a.id === "c")?.status === 200, answers)
  else check("another machine's butler changes no agent elsewhere: its own voice server is who says what the person said", answers.find((a) => a.id === "c")?.status === 403, answers)
  w.call.stop()
}
{
  const off = asking((token) => [{ server: token("Mi PC"), method: "GET", path: "/api/session" }])
  const closed = world({ sync: off.sync, crossServer: false })
  await closed.start()
  await until(() => off.answers.length > 0)
  check("with crossServer off, nothing", off.answers[0]?.status === 403 && closed.requests.length === 0)
  closed.call.stop()
}

console.log("no helper stays with the microphone open")
{
  const w = world({ slowStart: 150 })
  const starting = w.start()
  await wait(40)
  w.call.stop()
  const r = await starting
  await wait(100)
  check("hung up while the server was still answering: no helper starts, and the server is told", !r.ok && r.code === "cancelled" && w.children.every((c) => !c.alive) && w.rpcs.some((x) => x.method === "call.stop" && x.input.call === "call-1") && !w.call.active(), { r, rpcs: w.rpcs.map((x) => x.method), children: w.children.length })
}
{
  let active = true
  const w = world({ sync: () => ({ commands: [], relays: [], active }) })
  await w.start()
  await wait(50)
  active = false
  check("the server started again and knows of no call: this one ends, and says why", (await until(() => !w.call.active())) && w.call.snapshot()?.errorCode === "lost-server" && (await until(() => !w.children[0]!.alive)), w.call.snapshot())
  check("the helper was asked to go, not killed: it undoes the echo cancellation", w.children[0]!.closed && !w.children[0]!.killed)
}
{
  const w = world({ sync: (i) => (i.seq < 2 ? { commands: [], relays: [], active: true } : { commands: [{ op: "stop" }], relays: [], active: false }) })
  await w.start()
  check("hung up from another window: it ends with no error", (await until(() => !w.call.active())) && w.call.snapshot()?.phase === "ended" && w.call.snapshot()?.error === undefined, w.call.snapshot())
}
{
  const w = world()
  await w.start()
  w.call.stop()
  // The helper says it closed, and the person calls again at once.
  w.children[0]!.emit({ ev: "state", snapshot: { phase: "ended", muted: false, elapsedMs: 1, heard: "", said: "", model: "M" }, delegations: [] })
  await until(() => !w.call.active())
  const second = await w.start()
  await wait(2800)
  check("the timer of the call that was hung up does not end the next one", second.ok && w.call.active() && w.children[1]!.alive)
  check("each server is told to stop its own call only", w.rpcs.filter((r) => r.method === "call.stop").every((r) => r.input.call === "call-1"), w.rpcs.filter((r) => r.method === "call.stop"))
  w.call.stop()
}
{
  const w = world({ sync: (i) => ({ commands: [], relays: [], active: true, ...(i.seq === 1 ? { handoff: { server: i.servers.find((s: Obj) => s.name === "workshop").key } } : {}) }) })
  await w.start()
  await wait(80)
  w.call.stop()
  await until(() => !w.call.active())
  check("the person hangs up during a handoff: nobody else is called", w.handoffs.length === 0, w.handoffs)
  let late = false
  const slow = world({ sync: (i) => ({ commands: [], relays: [], active: true, ...(late ? { handoff: { server: i.servers.find((s: Obj) => s.name === "workshop").key } } : {}) }) })
  await slow.start()
  await wait(50)
  slow.call.stop()
  late = true
  await until(() => !slow.call.active())
  check("nor when it arrives just after", slow.handoffs.length === 0, slow.handoffs)
  const passes = world({ sync: (i) => ({ commands: [], relays: [], active: true, ...(i.seq === 1 ? { handoff: { server: i.servers.find((s: Obj) => s.name === "workshop").key } } : {}) }) })
  await passes.start()
  await wait(80)
  passes.children[0]!.emit({ ev: "ended" })
  check("left to end, it goes to that server", (await until(() => passes.handoffs.length > 0)) && passes.handoffs[0] === NEAR, passes.handoffs)
}

console.log("the helper as a process")
{
  const root = mkdtempSync(join(tmpdir(), "apex-lock-"))
  const bin = join(root, "bin")
  process.env.APEX_FAKE_DIR = root
  const recorderPids = (): number[] => (existsSync(join(root, "parecord.pids")) ? readFileSync(join(root, "parecord.pids"), "utf8").split("\n").map(Number).filter((n) => n > 0) : [])
  mkdirSync(bin)
  const script = (name: string, body: string) => (writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`), chmodSync(join(bin, name), 0o755))
  script("parecord", "echo $$ >> \"$APEX_FAKE_DIR/parecord.pids\"\nwhile :; do head -c 1920 /dev/zero | tr '\\0' '\\001'; sleep 0.04; done")
  script("pacat", "cat > /dev/null")
  script("pactl", `echo "$*" >> "${root}/pactl.log"\ncase "$1" in get-default-*) echo card;; load-module) echo 77;; esac`)
  const file = join(root, "call-helper-abc.mjs")
  writeFileSync(file, HELPER_SOURCE)
  const voice = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })), websocket: { open: (ws) => void ws.send('{"type":"session.created"}'), message() {} } })
  const line = `${JSON.stringify({ op: "start", lang: "es", config: { enabled: true, model: "p/m" }, target: { ref: "p/m", name: "M", protocol: "openai-realtime", model: "m", url: `ws://127.0.0.1:${voice.port}/v1/realtime` }, decider: "remote" })}\n`
  const launch = () => {
    const child = spawn("node", ["--experimental-websocket", file], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ["pipe", "pipe", "ignore"] })
    const h = { child, out: "" }
    child.stdout.on("data", (d) => (h.out += d))
    child.stdin.on("error", () => {})
    child.stdin.write(line)
    return h
  }
  const gone = (h: { child: { exitCode: number | null; signalCode: unknown } }) => h.child.exitCode !== null || h.child.signalCode !== null
  const unloads = () => (existsSync(join(root, "pactl.log")) ? readFileSync(join(root, "pactl.log"), "utf8") : "").split("\n").filter((l) => l === "unload-module 77").length
  const first = launch()
  await until(() => first.out.includes('"started"'))
  const second = launch()
  check("a second call on the same computer (another window, another server) is refused, without touching the first", (await until(() => gone(second), 8000)) && second.out.includes('"in-call"') && !gone(first), second.out)
  first.child.kill("SIGTERM")
  check("told to go by the system, it hangs up and undoes the echo cancellation", (await until(() => gone(first))) && unloads() === 1, { out: first.out.slice(-200), unloads: unloads() })
  const recordersBefore = recorderPids().length
  const third = launch()
  await until(() => third.out.includes('"started"'))
  third.child.kill("SIGKILL")
  await until(() => gone(third))
  check("the helper killed in the middle of a call: its recorder goes with it", await until(() => recorderPids().slice(recordersBefore).every((p) => !isAlive(p)), 3000), recorderPids())
  const fourth = launch()
  check("one that was killed does not keep the place", await until(() => fourth.out.includes('"started"')), fourth.out)
  fourth.child.stdout.destroy()
  check("nobody reads it any more: it goes", await until(() => gone(fourth)), fourth.child.exitCode)
  const fifth = launch()
  await until(() => fifth.out.includes('"started"'))
  fifth.child.stdin.write('{"op":"stop"}\n')
  check("its call ended: it goes by itself, also with its input open", (await until(() => gone(fifth))) && !existsSync(join(root, "call-helper.lock")))
  for (const h of [first, second, third, fourth, fifth]) if (!gone(h)) h.child.kill("SIGKILL")
  {
    const clean = await until(() => processesWith(root).length === 0, 4000)
    const left = processesWith(root)
    endLeftover(root)
    check("no process of this suite is left (its fake recorders and helpers)", clean, { left })
  }
  voice.stop(true)
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
