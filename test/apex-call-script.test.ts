/**
 * `apex-call` (bin/apex-call.mjs, 2.4.32): the real script, run with node, against a fake OpenCode server on 127.0.0.1 with a fake
 * service record in a temporary state dir. Checks the whole path from the script to the RPC: the URL, the Basic header, the body,
 * exit codes, the desktop notification only on error (a fake `notify-send` on PATH), and that the password is never printed.
 * Run: bun test/apex-call-script.test.ts
 */
import { spawn } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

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

const SCRIPT = new URL("../bin/apex-call.mjs", import.meta.url).pathname
const PASSWORD = "S3CRET-PW-do-not-print"
const base = process.env.APEX_TEST_TMP ?? tmpdir()
mkdirSync(base, { recursive: true })
const root = mkdtempSync(join(base, "apex-call-"))
const state = join(root, "state")
const bins = join(root, "bin")
const notes = join(root, "notified.log")
mkdirSync(join(state, "opencode"), { recursive: true })
mkdirSync(bins, { recursive: true })
writeFileSync(join(bins, "notify-send"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${notes}'\n`)
chmodSync(join(bins, "notify-send"), 0o755)

let reply: { status: number; body: unknown } = { status: 200, body: { output: { ok: true, action: "started" } } }
const seen: Array<{ url: string; auth: string; body: unknown; method: string }> = []
const server = http.createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on("data", (c) => chunks.push(c))
  req.on("end", () => {
    seen.push({ url: req.url ?? "", auth: String(req.headers.authorization ?? ""), body: JSON.parse(Buffer.concat(chunks).toString() || "null"), method: req.method ?? "" })
    res.writeHead(reply.status, { "content-type": "application/json" })
    res.end(JSON.stringify(reply.body))
  })
})
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
const port = (server.address() as { port: number }).port
const record = (url: string, pid = process.pid) => writeFileSync(join(state, "opencode", "service.json"), JSON.stringify({ url, pid, password: PASSWORD }))

function run(args: string[] = [], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string; ms: number }> {
  return new Promise((done) => {
    const began = performance.now()
    const child = spawn(Bun.which("node") ?? "node", [SCRIPT, ...args], { env: { PATH: `${bins}:/usr/bin`, HOME: root, XDG_STATE_HOME: state, LANG: "es_ES.UTF-8", ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    child.stdout.on("data", (c) => (out += c))
    child.stderr.on("data", (c) => (err += c))
    child.on("close", (code) => done({ code, out, err, ms: performance.now() - began }))
  })
}
const notified = async (): Promise<string> => {
  await new Promise((r) => setTimeout(r, 300))
  return existsSync(notes) ? readFileSync(notes, "utf8") : ""
}

console.log("the whole path: script → HTTP → RPC")
{
  record(`http://127.0.0.1:${port}`)
  const r = await run()
  check("exit 0 and silent on success", r.code === 0 && r.out === "" && r.err === "", r)
  check("one POST to the apex-ui RPC for call.toggle, in a directory", seen.length === 1 && seen[0]!.method === "POST" && seen[0]!.url.startsWith("/api/rpc/apex-ui/call.toggle?location%5Bdirectory%5D="), seen[0]?.url)
  check("Basic auth with the server's user and the record's password", seen[0]!.auth === `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`)
  check("the language comes from the locale", JSON.stringify(seen[0]!.body) === '{"input":{"lang":"es"}}', seen[0]!.body)
  check("no notification on success", (await notified()) === "")
  const lang = await run(["--lang", "fr"])
  check("--lang wins", lang.code === 0 && JSON.stringify(seen[1]!.body) === '{"input":{"lang":"fr"}}')
  seen.length = 0
  reply = { status: 200, body: { data: { output: { ok: true, action: "stopped" } } } }
  check("a reply wrapped in data.output is understood", (await run()).code === 0)
}

console.log("errors: exit code, stderr, desktop notification, no password")
{
  reply = { status: 200, body: { output: { error: "Could not connect to the voice server (is it running? is it busy?).", code: "connect" } } }
  const r = await run()
  check("a call error: exit 1, the readable text on stderr", r.code === 1 && r.err.includes("Could not connect to the voice server"), r)
  const note = await notified()
  check("and a desktop notification with it", note.includes("apex call") && note.includes("Could not connect to the voice server"), note)
  check("the password is nowhere in what it printed", ![r.out, r.err, note].some((t) => t.includes(PASSWORD)))
  rmSync(notes, { force: true })
  reply = { status: 200, body: { output: { error: "A call is starting.", code: "starting" } } }
  const quick = await run()
  check("a second press while the first starts: exit 0, no noise", quick.code === 0 && quick.err === "" && (await notified()) === "")
  reply = { status: 404, body: { error: "rpc.method_not_found" } }
  const old = await run()
  check("an apex without call.toggle: exit 3 and it says to update", old.code === 3 && /update the apex plugin/.test(old.err), old)
  rmSync(notes, { force: true })
  record("http://127.0.0.1:1")
  const down = await run()
  check("a server that does not answer: exit 2", down.code === 2 && /did not answer/.test(down.err), down)
  check("it notifies that too", (await notified()).includes("OpenCode did not answer"))
  rmSync(join(state, "opencode", "service.json"))
  rmSync(notes, { force: true })
  const none = await run()
  check("no server record: exit 2, and OpenCode is never started", none.code === 2 && /not running/.test(none.err) && (await notified()).includes("not running"))
  record(`http://127.0.0.1:${port}`, 2_000_000_000)
  check("a record whose process is gone is ignored", (await run()).code === 2)
  const bad = await run(["--nope"])
  check("bad arguments: exit 64", bad.code === 64)
}

console.log("start time")
{
  reply = { status: 200, body: { output: { ok: true, action: "started" } } }
  record(`http://127.0.0.1:${port}`)
  await run()
  const times: number[] = []
  for (let i = 0; i < 7; i++) times.push((await run()).ms)
  times.sort((a, b) => a - b)
  console.log(`  node, script to exit: median ${times[3]!.toFixed(0)} ms (min ${times[0]!.toFixed(0)}, max ${times[6]!.toFixed(0)})`)
  check("well under half a second", times[3]! < 500, times)
}

server.close()
rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
process.exit(0)
