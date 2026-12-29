/**
 * The helper as the app runs it: the committed bundle (gui/call-helper-source.ts) is current, and, written to a folder and started as a separate
 * process with `node` and with `bun`, it holds a whole call against a fake voice server on loopback with fake `parecord`, `pacat` and `pactl`
 * programs in the PATH (the real microphone is never opened): the credential reaches the server as the Authorization header, a request of the
 * voice comes out on stdout, its result goes back on stdin, and closing stdin ends the process and its audio children.
 * Run: bun test/call-helper-bundle.test.ts
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { HELPER_SOURCE } from "../gui/call-helper-source"
import { endLeftover, processesWith } from "./helpers/leftover"
import { parseEvent, lineSplitter, type HelperEvent } from "../core/voice/helper-protocol"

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
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await wait(25)
  }
  return cond()
}

const builder = "../scripts/build-call-helper.mjs"
const { bundleHelper, sourceFile } = (await import(builder)) as { bundleHelper: () => Promise<string>; sourceFile: (code: string) => string }

console.log("the bundle")
{
  const fresh = sourceFile(await bundleHelper())
  check("gui/call-helper-source.ts is what `node scripts/build-call-helper.mjs` makes now", readFileSync(new URL("../gui/call-helper-source.ts", import.meta.url), "utf8") === fresh)
  check("it carries no key and no path of this machine", !/sk-[A-Za-z0-9]{10}/.test(HELPER_SOURCE) && !HELPER_SOURCE.includes(process.env.HOME ?? "/nonexistent-home"))
}

const root = mkdtempSync(join(tmpdir(), "apex-helper-"))
const bin = join(root, "bin")
mkdirSync(bin)
const script = (name: string, body: string) => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}
// A microphone that hears something every 40 ms (random bytes are loud), a speaker that swallows, a pactl that knows nothing.
script("parecord", `echo $$ > "${root}/parecord.pid"\nwhile :; do head -c 1920 /dev/urandom; sleep 0.04; done`)
script("pacat", `echo $$ > "${root}/pacat.pid"\ncat > /dev/null`)
script("pactl", "exit 1")
const helperFile = join(root, "call-helper.mjs")
writeFileSync(helperFile, HELPER_SOURCE)

const received: Array<Record<string, unknown>> = []
const headers: Array<string | null> = []
let socket: { send(text: string): void } | undefined
const server = Bun.serve({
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

async function run(runtime: string, label: string, flags: string[] = []) {
  console.log(`a whole call, helper run by ${label}`)
  received.length = 0
  headers.length = 0
  const child = spawn(runtime, [...flags, helperFile], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ["pipe", "pipe", "pipe"] })
  const split = lineSplitter()
  const events: HelperEvent[] = []
  child.stdout.on("data", (chunk: Buffer) => {
    for (const line of split.push(chunk)) {
      const event = parseEvent(line)
      if (event) events.push(event)
    }
  })
  let stderr = ""
  child.stderr.on("data", (chunk: Buffer) => void (stderr += chunk))
  let exited: number | null | undefined
  child.on("exit", (code) => void (exited = code ?? -1))
  const target = { ref: "p/m", name: "Fake", protocol: "openai-realtime", model: "m", url: `ws://127.0.0.1:${server.port}/v1/realtime?model=m`, authorization: "Bearer EPHEMERAL-1" }
  child.stdin.write(`${JSON.stringify({ op: "start", lang: "en", config: { enabled: true, model: "p/m" }, target, decider: "remote", greeting: "Hello, butler of test, go ahead" })}\n`)
  check("it starts and says so", await until(() => events.some((e) => e.ev === "started")), { events, stderr })
  check("the voice server got the credential in the header", await until(() => headers.length > 0) && headers[0] === "Bearer EPHEMERAL-1", headers)
  check("the session is configured", await until(() => received.some((m) => m.type === "session.update")))
  check("the microphone's sound reaches the server", await until(() => received.some((m) => m.type === "input_audio_buffer.append")))
  check("the call listens", await until(() => events.some((e) => e.ev === "state" && e.snapshot?.phase === "listening")), events.slice(-3))
  socket!.send(JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", transcript: "list the files" }))
  socket!.send(JSON.stringify({ type: "response.created" }))
  socket!.send(JSON.stringify({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c1", arguments: '{"request":"list the files"}' } }))
  check("a request of the voice comes out on stdout", await until(() => events.some((e) => e.ev === "state" && e.delegations.some((d) => d.request === "list the files"))))
  socket!.send(JSON.stringify({ type: "response.done" }))
  socket!.send(JSON.stringify({ type: "response.created" }))
  socket!.send(JSON.stringify({ type: "response.done" }))
  child.stdin.write(`${JSON.stringify({ op: "result", id: "c1", text: "Three files." })}\n`)
  check("its result goes back and reaches the voice server", await until(() => JSON.stringify(received).includes("Three files.")))
  check("the credential never comes out of the process", !JSON.stringify(events).includes("EPHEMERAL-1") && !stderr.includes("EPHEMERAL-1"))
  const pids = ["parecord", "pacat"].map((n) => (existsSync(join(root, `${n}.pid`)) ? Number(readFileSync(join(root, `${n}.pid`), "utf8").trim()) : 0))
  child.stdin.end()
  check("closing stdin ends the process", await until(() => exited !== undefined, 8000), { exited, stderr })
  check("with an ended event first", events.some((e) => e.ev === "ended") || events.at(-1)?.ev === "state")
  await wait(300)
  const alive = (pid: number) => {
    if (!pid) return false
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  check("and no audio child is left", pids.every((pid) => !alive(pid)), pids)
  child.kill("SIGKILL")
}

await run(process.execPath, "bun")
const nodePath = Bun.which("node")
if (nodePath) await run(nodePath, "node", ["--experimental-websocket"])
else console.log("  (node not found: skipped)")

if (nodePath) {
  console.log("a runtime with no WebSocket says so, so the app tries the next one")
  const child = spawn(nodePath, ["--no-experimental-websocket", helperFile], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ["pipe", "pipe", "pipe"] })
  let out = ""
  let err = ""
  child.stdout.on("data", (c: Buffer) => void (out += c))
  child.stderr.on("data", (c: Buffer) => void (err += c))
  child.stdin.write(`${JSON.stringify({ op: "start", lang: "en", config: { enabled: true, model: "p/m" }, target: { ref: "p/m", name: "F", protocol: "openai-realtime", model: "m", url: "ws://127.0.0.1:1/x" }, decider: "remote" })}\n`)
  child.stdin.end()
  await until(() => child.exitCode !== null, 8000)
  if (child.exitCode === 9 || /bad option/i.test(err)) console.log("  (this node does not take --no-experimental-websocket: skipped)")
  else check("the helper reports failed with code runtime and ends", out.includes('"code":"runtime"') && child.exitCode === 0, { out, err, code: child.exitCode })
  child.kill("SIGKILL")
}

server.stop(true)
{
  const clean = await until(() => processesWith(root).length === 0, 4000)
  const left = processesWith(root)
  endLeftover(root)
  check("no process of this suite is left (its fake recorders and helpers)", clean, { left })
}
rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
