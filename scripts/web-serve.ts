#!/usr/bin/env bun
/**
 * An isolated OpenCode server with this checkout as its apex plugin, to look at the window half in OpenCode Web: own HOME and XDG folders,
 * a free port, a fake model, voice configured with a server that does not exist. It touches nothing of a running OpenCode.
 *
 *   npm run build && bun scripts/web-serve.ts [--cli /usr/share/opencode/opencode-cli] [--machines]
 *
 * `--machines` also turns on the experimental module `machines` with one simulated host, `demo1` (machines/mock), and puts two invented
 * secrets, DEMO_TOKEN and OTHER_TOKEN, in the credential store: they are set in commands of this computer and must not be on `demo1`.
 *
 * It prints one JSON line with the address, the password and a session, and stops with Ctrl+C or SIGTERM (its folder is deleted). Open the
 * address in a browser, enable the plugin "apex" when asked, and check that no part of apex says it is unavailable. The plugin's console:
 * View > Toggle debug bar.
 */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const at = process.argv.indexOf("--cli")
const MACHINES = process.argv.includes("--machines")
const CLI = at >= 0 ? process.argv[at + 1]! : "/usr/share/opencode/opencode-cli"
const PLUGIN = resolve(new URL("..", import.meta.url).pathname)
const PASSWORD = "web-serve-only"

const port = await new Promise<number>((done, fail) => {
  const probe = createServer()
  probe.once("error", fail)
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address()
    probe.close(() => (address && typeof address === "object" ? done(address.port) : fail(new Error("no port"))))
  })
})
/**
 * The fake model. A prompt `run: <JavaScript>` makes it call Code Mode's `execute` with that code, so a tool of apex can be tried from the
 * page (`run: return await tools.apex_cred_add({ name: "demo", kind: "api-key" })`). Anything else gets a fixed sentence.
 */
const model = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 })
    const messages = ((await request.json()) as { messages?: { role: string; content: unknown }[] }).messages ?? []
    const last = messages.at(-1)
    const text = typeof last?.content === "string" ? last.content : Array.isArray(last?.content) ? last.content.map((part: { text?: string }) => part?.text ?? "").join("\n") : ""
    const code = last?.role === "user" ? /(?:^|\n)run:\s*([\s\S]+)$/.exec(text)?.[1] : undefined
    const send = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const body = code
      ? send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: "execute", arguments: JSON.stringify({ code }) } }] }) + send({}, "tool_calls")
      : send({ role: "assistant", content: last?.role === "tool" ? `Result: ${text.slice(0, 400)}` : "This is a fixed answer." }) + send({}, "stop")
    return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  },
})
const root = mkdtempSync(join(tmpdir(), "apex-web-serve-"))
const dir = (name: string) => {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  return path
}
const provider = (id: string, address: string) => ({ name: id, package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: address, apiKey: "x" } })
const providers = {
  mock: { ...provider("Mock", `http://127.0.0.1:${model.port}/v1`), models: { m: { name: "m", capabilities: { tools: true }, limit: { context: 100000, output: 4000 } } } },
  fakevoice: { ...provider("Fake voice", "http://127.0.0.1:9/v1"), models: { rt: { name: "rt", realtime: { protocol: "openai-realtime" } } } },
}
// The advisor cannot judge with a fake model, and the safe defaults would ask for every folder outside the project.
// The machines block of apex's configuration (docs/MACHINES.md): a mock provider on the simulated host.
const host = (step: string) => ({ exec: [process.execPath, join(PLUGIN, "machines/mock/host.ts"), step, "{{name}}"] })
const joined = { stdin: "{{join?}}" }
const machinesBlock = MACHINES
  ? { environments: { demo1: { provider: "mock" } }, providers: { mock: { create: { ...host("create"), ...joined, capture: "json" }, connect: { ...host("connect"), ...joined }, suspend: host("suspend"), destroy: host("destroy"), onlineTimeoutMs: 20000 } } }
  : undefined
const options = { modules: { ui: true, advisor: false, ...(MACHINES ? { machines: true } : {}) }, ...(machinesBlock ? { machines: machinesBlock } : {}), swarm: { safeDefaults: false }, cred: { kdbx: { enabled: true, path: join(root, "creds.kdbx") } }, workbench: { enabled: true }, plan: { bar: true }, shell: { liveOutput: { autoOpen: true } }, voice: { enabled: true, call: { enabled: true, model: "fakevoice/rt", butler: { model: "mock/m" } } } }
const config = dir("config")
mkdirSync(join(config, "opencode"), { recursive: true })
// apex reads the voice model from the global config FILE (core/voice/call-config.ts).
writeFileSync(join(config, "opencode", "opencode.json"), JSON.stringify({ providers }))
if (MACHINES) {
  const { CredFile } = await import("../core/cred-store.js")
  const file = new CredFile({ path: join(root, "creds.kdbx"), password: "web-serve-only", createIfMissing: true, group: "apex", watch: false })
  const entry = (name: string, variable: string, password: string) => ({ name, username: "", password, url: "", notes: "", fields: { "apex:env": variable }, protectedFields: [] as string[] })
  await file.write((kdbx) => {
    kdbx.set(entry("demo", "DEMO_TOKEN", "invented-demo-value-0001") as never)
    kdbx.set(entry("other", "OTHER_TOKEN", "invented-other-value-0002") as never)
  })
}
const child = spawn(CLI, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
  cwd: root,
  stdio: ["ignore", "ignore", "inherit"],
  env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir("home"),
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: dir("data"),
    XDG_STATE_HOME: dir("state"),
    XDG_CACHE_HOME: dir("cache"),
    TMPDIR: dir("tmp"),
    OPENCODE_SERVER_PASSWORD: PASSWORD,
    APEX_CRED_KDBX_PASSWORD: "web-serve-only",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [{ package: PLUGIN, options }], permission: { "*": "allow" }, providers }),
    OPENTUNNEL_API: "http://127.0.0.1:9",
    ...(MACHINES ? { OPENCODE_FLAGS: "machines", APEX_MOCK_ROOT: dir("hosts") } : {}),
  },
})
const stop = () => {
  child.kill("SIGTERM")
  setTimeout(() => child.kill("SIGKILL"), 5000).unref()
}
process.on("SIGINT", stop)
process.on("SIGTERM", stop)
child.on("exit", (code) => {
  rmSync(root, { recursive: true, force: true })
  process.exit(code ?? 0)
})

const base = `http://127.0.0.1:${port}`
const headers = { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`, "content-type": "application/json" }
for (const end = Date.now() + 40_000; ; await new Promise((done) => setTimeout(done, 250))) {
  if (await fetch(`${base}/api/info`, { headers }).then((r) => r.ok, () => false)) break
  if (Date.now() > end) {
    console.error("opencode serve did not start")
    stop()
    break
  }
}
const project = dir("project")
const made = (await fetch(`${base}/api/session?location%5Bdirectory%5D=${encodeURIComponent(project)}`, { method: "POST", headers, body: JSON.stringify({ title: "apex web check", model: { providerID: "mock", id: "m" } }) }).then((r) => r.json(), () => null)) as { data?: { id?: string } } | null
console.log(JSON.stringify({ url: `${base}/?session=${made?.data?.id ?? ""}`, user: "opencode", password: PASSWORD, project }))
