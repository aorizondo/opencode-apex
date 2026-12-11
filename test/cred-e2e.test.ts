/**
 * Cross-lane credential flow (apex 2.1 change 3): the real createCredUi with a fake RPC client
 * (claim, then submit), a real store on a temp KDBX, the apex_cred_* tools, the real proxy client
 * against a real daemon in a temp home, and a local upstream.
 * Scenario: add, proxy_open, GET through the proxy (auth injected, secret scrubbed), edit (proxy
 * revoked), remove. The secret must not appear in any emitted cred.request event, any captured log
 * line, any tool output given to the model, or any file under the temp home.
 * Run: bun test/cred-e2e.test.ts
 */

import { Effect } from "effect"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createCredUi } = await import(`${APEX}/core/cred-ui.ts`)
const { credProxyPort } = await import(`${APEX}/core/cred-proxy-client.ts`)
const { credToolSpecs } = await import(`${APEX}/core/cred-tools.ts`)
const { CredFile } = await import(`${APEX}/core/cred-store.ts`)
const { createCredStore } = await import(`${APEX}/core/cred.ts`)
const { syncKdbxToStore } = await import(`${APEX}/cred.ts`)
const { daemonPaths } = await import(`${APEX}/daemon/shared.ts`)
const { ensureDaemon } = await import(`${APEX}/core/daemon-client.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

const SECRET = "e2e-Secret-7Qx-plugin-value"
const SECRET_B64 = Buffer.from(SECRET).toString("base64")
const SESSION = "ses_e2e"
const DIR = "/work/e2e-project"
const VERSION = "2.1.0"

/** Everything that must never carry the secret: events, logs, tool outputs. */
const leaks = (value: unknown): boolean => {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return text.includes(SECRET) || text.includes(SECRET_B64)
}

// ----------------------------------------------------------------------------
// Capture: console output and the events the server emits to the UI channel
// ----------------------------------------------------------------------------

const logs: string[] = []
const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug }
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
  console[level] = (...args: unknown[]) => {
    logs.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg) ?? String(arg))).join(" "))
  }
}
const restoreConsole = () => Object.assign(console, { log: originals.log, info: originals.info, warn: originals.warn, error: originals.error, debug: originals.debug })

const emitted: unknown[] = []
const outputs: unknown[] = []
let openFormCalls = 0

// ----------------------------------------------------------------------------
// Local upstream: echoes the Authorization header back in the body (the proxy must scrub it)
// ----------------------------------------------------------------------------

const upstreamSeen: { method: string; url: string; auth?: string }[] = []
const upstream = createServer((request, response) => {
  upstreamSeen.push({ method: request.method ?? "", url: request.url ?? "", auth: request.headers.authorization })
  response.writeHead(200, { "content-type": "application/json" })
  response.end(JSON.stringify({ url: request.url, auth: request.headers.authorization ?? null }))
})
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()))
const UP = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`

// ----------------------------------------------------------------------------
// Fake RPC client: claims each request, then submits what the person would type
// ----------------------------------------------------------------------------

const home = mkdtempSync(join(tmpdir(), "apex-cred-e2e-"))
const dir = mkdtempSync(join(tmpdir(), "apex-cred-e2e-kdbx-"))
const kdbxPath = join(dir, "creds.kdbx")
const KEY = Buffer.alloc(32, 7)

const ui = createCredUi({ fallbackMs: 3_000 })
/** The person's answers, set before each step: entry values and approval options (in order). */
const person = { entry: {} as Record<string, string>, approvals: [] as string[] }

ui.attach({
  emit: (event: unknown) => {
    emitted.push(JSON.parse(JSON.stringify(event)))
    setImmediate(() => answer(event as { requestID: string; kind: string }))
  },
  openForm: async () => {
    openFormCalls++
    return null
  },
})

function answer(event: { requestID: string; kind: string }): void {
  const claimed = ui.claim({ requestID: event.requestID }, DIR) as { status: string; token?: string; fields?: { key: string; value?: string }[] }
  if (claimed.status !== "granted" || !claimed.token) return
  if (event.kind === "entry") {
    const fields: Record<string, string> = {}
    for (const field of claimed.fields ?? []) fields[field.key] = field.key === "secret" ? (person.entry.secret ?? "") : (person.entry[field.key] ?? "")
    ui.submit({ requestID: event.requestID, token: claimed.token, fields }, DIR)
    return
  }
  ui.submit({ requestID: event.requestID, token: claimed.token, fields: { option: person.approvals.shift() ?? "deny", writes: false } }, DIR)
}

// ----------------------------------------------------------------------------
// Real store on a temp KDBX, real tools, real proxy client against a real daemon
// ----------------------------------------------------------------------------

const file = new CredFile({ path: kdbxPath, password: "e2e-file-password", createIfMissing: true, group: "credential-use", watch: false })
const store = createCredStore({ key: KEY, minLength: 6 })
// The file starts with one unrelated credential, as a real one would.
await file.write((kdbx: any) =>
  kdbx.set({
    name: "seed-api",
    username: "",
    password: "seed-unrelated-value-1",
    url: "https://seed.example.com",
    notes: "",
    fields: {},
    protectedFields: [],
    kind: "http-bearer",
  }),
)
await file.read((kdbx: any) => syncKdbxToStore(kdbx, store))

const paths = daemonPaths(join(home, "state"))
const daemon = await ensureDaemon({ version: VERSION, spawn: true, paths })
if (!daemon) throw new Error("daemon did not start")
const proxyPort = credProxyPort({ version: VERSION, paths })

const specs = credToolSpecs({
  store,
  file,
  ui: ui.port,
  proxy: proxyPort,
  directory: DIR,
  minLength: 6,
  approval: { minutes: 15, uses: 0 },
  redact: (text: string) => text,
})
const specByName = new Map<string, any>(specs.map((spec: any) => [spec.name, spec]))

/** Runs one tool as the model would: the output is what the model gets, so it is recorded. */
async function tool(name: string, input: unknown): Promise<any> {
  const result = (await Effect.runPromise(specByName.get(name).execute(input, { sessionID: SESSION }) as any)) as { output: any }
  outputs.push(result.output)
  await file.read((kdbx: any) => syncKdbxToStore(kdbx, store)).catch(() => undefined)
  return result.output
}

try {
  console.log("cred-e2e: add (claim/submit), proxy_open (approval through the UI port), GET, edit, remove")

  // 1. add: the person types the secret through the UI port; the model never sees it.
  person.entry = { kind: "http-bearer", secret: SECRET, url: `${UP}/v1`, username: "", header: "", notes: "" }
  const added = await tool("apex_cred_add", { name: "e2e-api", kind: "http-bearer", url: `${UP}/v1` })
  check("add: ok, public metadata only", added.ok === true && added.action === "added" && !leaks(added), added)
  const stored = await file.read((kdbx: any) => kdbx.get("e2e-api"))
  check("add: the real KDBX holds the secret", stored?.password === SECRET && stored?.url === `${UP}/v1`, stored ? { url: stored.url } : "missing")
  check("add: no native form was opened (UI answered)", openFormCalls === 0, openFormCalls)

  // 2. proxy_open: approval asked through the UI port; "time" = 15 minutes, reads only.
  person.approvals = ["time"]
  const opened = await tool("apex_cred_proxy_open", { credential: "e2e-api" })
  check("proxy_open: ok, URL returned to the model", opened.ok === true && typeof opened.proxy?.url === "string", opened)
  check("proxy_open: the model output carries no secret", !leaks(opened), opened)

  // 3. GET through the proxy: auth injected by the daemon, secret scrubbed from the response.
  const url = opened.proxy.url as string
  const reply = await fetch(`${url}/echo`)
  const body = await reply.text()
  check("GET via proxy: 200", reply.status === 200, reply.status)
  check("GET via proxy: upstream received the injected bearer", upstreamSeen.at(-1)?.auth === `Bearer ${SECRET}` && upstreamSeen.at(-1)?.url === "/v1/echo", upstreamSeen.at(-1))
  check("GET via proxy: the response to the model is scrubbed", !body.includes(SECRET) && !body.includes(SECRET_B64), body)

  const listedBefore = await tool("apex_cred_proxy_list", {})
  check("proxy_list: the proxy is open for this directory", listedBefore.proxies?.length === 1 && listedBefore.proxies[0].name === "e2e-api", listedBefore)

  // 4. edit: changing the URL revokes the proxy (M3).
  person.entry = { name: "e2e-api", kind: "http-bearer", secret: "", url: `${UP}/v2`, username: "", header: "", notes: "" }
  const edited = await tool("apex_cred_edit", { name: "e2e-api", url: `${UP}/v2` })
  check("edit: ok, public metadata only", edited.ok === true && edited.action === "updated" && !leaks(edited), edited)
  const afterEdit = await file.read((kdbx: any) => kdbx.get("e2e-api"))
  check("edit: the stored secret is kept when the person leaves it empty", afterEdit?.password === SECRET && afterEdit?.url === `${UP}/v2`, afterEdit ? { url: afterEdit.url } : "missing")
  const listedAfterEdit = await tool("apex_cred_proxy_list", {})
  check("edit: the proxy is revoked", listedAfterEdit.proxies?.length === 0, listedAfterEdit)
  const oldProxy = await fetch(`${url}/echo`).then(
    (response) => response.status,
    () => "refused",
  )
  check("edit: the old proxy URL no longer serves", oldProxy !== 200, oldProxy)

  // 5. remove: the person confirms; the entry leaves the KDBX and its proxies close.
  person.approvals = ["delete"]
  const removed = await tool("apex_cred_remove", { name: "e2e-api" })
  check("remove: ok", removed.ok === true && removed.action === "removed", removed)
  const gone = await file.read((kdbx: any) => kdbx.get("e2e-api"))
  check("remove: the KDBX no longer holds the entry", gone === undefined)

  // 6. No secret in any emitted event, captured log line, tool output or file under the temp home.
  check("events: cred.request emitted for add, proxy approval, edit, remove approval", emitted.length === 4, emitted.length)
  check("events: none carries the secret", !emitted.some((event) => leaks(event)), emitted.filter((event) => leaks(event)))
  check("logs: none carries the secret", !logs.some((line) => leaks(line)), logs.filter((line) => leaks(line)))
  check("tool outputs: none carry the secret", !outputs.some((output) => leaks(output)), outputs.filter((output) => leaks(output)))
} finally {
  await daemon.request("POST", "/v1/shutdown", {}).catch(() => undefined)
  await new Promise((resolve) => setTimeout(resolve, 400))
  restoreConsole()
  file.close()
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
}

/** Files under the temp home (daemon state, logs). The KDBX is encrypted, so the secret cannot be in it. */
function walk(path: string, out: string[] = []): string[] {
  for (const entry of readdirSync(path)) {
    const full = join(path, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}
const onDisk = walk(home).filter((path) => {
  try {
    return readFileSync(path).toString("latin1").includes(SECRET)
  } catch {
    return false
  }
})
check("disk: no file under the temp home holds the secret in plain text", onDisk.length === 0, onDisk)

rmSync(home, { recursive: true, force: true })
rmSync(dir, { recursive: true, force: true })

console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)
