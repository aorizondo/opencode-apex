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
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createCredUi } = await import(`${APEX}/core/cred-ui.ts`)
const { credProxyPort } = await import(`${APEX}/core/cred-proxy-client.ts`)
const { credPagesPort } = await import(`${APEX}/core/cred-pages-client.ts`)
const { credToolSpecs } = await import(`${APEX}/core/cred-tools.ts`)
const { CredFile, realPathOf } = await import(`${APEX}/core/cred-store.ts`)
const { registerCredCapture } = await import(`${APEX}/core/cred-capture.ts`)
const { openKdbxStore } = await import(`${APEX}/core/kdbx.ts`)
const { createCredStore, setCredMarkerSource } = await import(`${APEX}/core/cred.ts`)
const { syncKdbxToStore, revokeChangedProxies } = await import(`${APEX}/cred.ts`)
const { daemonPaths } = await import(`${APEX}/daemon/shared.ts`)
const { ensureDaemon } = await import(`${APEX}/core/daemon-client.ts`)

let passed = 0
let failed = 0
/** Results go to the real stdout: console is captured during the scenario (see logs below). */
const report = (line: string) => process.stdout.write(`${line}\n`)
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    report(`  ✓ ${name}`)
  } else {
    failed++
    report(`  ✗ ${name}${detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

const SECRET = "e2e-Secret-7Qx-plugin-value"
/** Every secret of the scenario: none may show up in an event, a log line, a tool output or a file in plain text. */
const SECRET2 = "e2e-reveal-value-4242"
const CAPTURED = "captured-root-value-7"
const CHILD = "child-value-8888"
const THIRD = "third-party-value-9999"
const SECRETS = [SECRET, SECRET2, CAPTURED, CHILD, THIRD]
const SESSION = "ses_e2e"
const DIR = "/work/e2e-project"
const VERSION = "2.1.0"

/** Everything that must never carry the secret: events, logs, tool outputs. */
const leaks = (value: unknown): boolean => {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return SECRETS.some((secret) => text.includes(secret) || text.includes(Buffer.from(secret).toString("base64")))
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
/** The UI channel as the approving client sees it: every claim reply and every submit reply. */
const claims: { kind: string; claimed: unknown }[] = []
const submitReplies: { kind: string; reply: any }[] = []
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
  claims.push({ kind: event.kind, claimed: JSON.parse(JSON.stringify(claimed)) })
  if (claimed.status !== "granted" || !claimed.token) return
  if (event.kind === "entry") {
    const fields: Record<string, string> = {}
    for (const field of claimed.fields ?? []) fields[field.key] = field.key === "secret" ? (person.entry.secret ?? "") : (person.entry[field.key] ?? "")
    submitReplies.push({ kind: event.kind, reply: ui.submit({ requestID: event.requestID, token: claimed.token, fields }, DIR) })
    return
  }
  const reply = ui.submit({ requestID: event.requestID, token: claimed.token, fields: { option: person.approvals.shift() ?? "deny", writes: false } }, DIR)
  submitReplies.push({ kind: event.kind, reply })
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
  check("GET via proxy: the response to the model is scrubbed", !leaks(body), body)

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

  // 7. reveal: one read at a time, the person decides; Deny is the first option.
  setCredMarkerSource({ key: KEY, prefix: "[SECRET:", suffix: "]" })
  person.entry = { kind: "http-bearer", secret: SECRET2, url: `${UP}/v1`, username: "", header: "", notes: "" }
  const addedReveal = await tool("apex_cred_add", { name: "e2e-reveal", kind: "http-bearer", url: `${UP}/v1` })
  check("reveal setup: add ok", addedReveal.ok === true, addedReveal)
  person.approvals = ["deny"]
  const revealDenied = await tool("apex_cred_reveal", { name: "e2e-reveal", reason: "check the flow" })
  check("reveal: Deny gives no marker and no value", revealDenied.ok === false && revealDenied.denied === true && revealDenied.marker === undefined && !leaks(revealDenied), revealDenied)
  person.approvals = ["once"]
  const revealed = await tool("apex_cred_reveal", { name: "e2e-reveal", reason: "check the flow" })
  check("reveal: approved once → a marker, no plain value", revealed.ok === true && /^\[SECRET:e2e-reveal:/.test(revealed.marker ?? "") && !leaks(revealed), revealed)

  // 8. show: the person decides first (Deny first). The value reaches only the approving UI, never a claim or the model.
  person.approvals = ["deny"]
  const showDenied = await tool("apex_cred_show", { items: [{ name: "e2e-reveal" }], reason: "look at it" })
  check("show: Deny shows nothing and the model output has no value", showDenied.ok === false && !leaks(showDenied), showDenied)
  person.approvals = ["show"]
  const showApproved = await tool("apex_cred_show", { items: [{ name: "e2e-reveal" }], reason: "look at it" })
  check("show: approved → the model gets a count only", showApproved.ok === true && showApproved.count === 1 && !leaks(showApproved), showApproved)
  const showClaims = claims.filter((claim) => claim.kind === "show")
  check("show: no claim (before the decision) carries a value", showClaims.length === 2 && !showClaims.some((claim) => leaks(claim.claimed)), showClaims)
  const showReplies = submitReplies.filter((item) => item.kind === "show")
  check("show: the value arrives only in the reply to the approving submit", showReplies.length === 2 && showReplies.filter((item) => leaks(item.reply)).length === 1 && showReplies[0]?.reply?.items === undefined, showReplies)

  // 9. No UI connected: the approval is refused at once and the model is told the person must open Desktop or the TUI.
  // Mobile off: nothing can answer, so the approval is refused at once (no plain-text form).
  const bareUi = createCredUi({ mobile: { enabled: false } })
  const bareSpecs = credToolSpecs({ store, file, ui: bareUi.port, proxy: proxyPort, directory: DIR, minLength: 6, approval: { minutes: 15, uses: 0 }, redact: (text: string) => text })
  const bareReveal = (await Effect.runPromise(bareSpecs.find((spec: any) => spec.name === "apex_cred_reveal")!.execute({ name: "e2e-reveal", reason: "no ui" }, { sessionID: SESSION }) as any)) as { output: any }
  outputs.push(bareReveal.output)
  check("no UI: reveal refused, the model is told to open Desktop or the TUI", bareReveal.output.noUi === true && /Desktop or TUI/.test(bareReveal.output.message) && !leaks(bareReveal.output), bareReveal.output)

  // 10. A second claim on the same request is refused; the first holder cancels and the request closes.
  const manualEvents: { requestID: string }[] = []
  const manual = createCredUi({ fallbackMs: 3_000 })
  manual.attach({ emit: (event: { requestID: string }) => manualEvents.push(event), openForm: async () => null })
  const manualPending = manual.port.askApproval({
    sessionID: SESSION,
    directory: DIR,
    title: "two claims",
    description: "one request",
    options: [{ id: "deny", label: "Deny" }, { id: "once", label: "Once" }],
    timeoutMs: 5000,
  })
  const manualID = manualEvents.at(-1)?.requestID ?? ""
  const firstClaim = manual.claim({ requestID: manualID }, DIR) as { status: string; token?: string }
  const secondClaim = manual.claim({ requestID: manualID }, DIR) as { status: string; token?: string }
  check("claims: every open UI gets the form (same token, up to MAX_CLAIMS)", firstClaim.status === "granted" && secondClaim.status === "granted" && secondClaim.token === firstClaim.token, secondClaim)
  manual.cancel({ requestID: manualID, token: secondClaim.token }, DIR)
  check("the request closes when any claimant cancels (first answer wins)", (await manualPending).status === "cancelled")

  // 11. Capture: the root session's own message stores the credential; a sub-session's prompt and an
  //     apex-delivered advisor prompt (quoting a third party's marker) do not.
  const hooks: Array<(event: any) => unknown> = []
  const hookCtx: any = {
    session: {
      hook: (name: string, fn: (event: any) => unknown) => Effect.sync(() => void (name === "prompt" && hooks.push(fn))),
      get: (input: { sessionID: string }) => Effect.succeed(input.sessionID === "ses_child" ? { parentID: SESSION } : { parentID: null }),
    },
  }
  await Effect.runPromise(registerCredCapture(hookCtx, { store, file, minLength: 6 }) as Effect.Effect<void, never, never>)
  const rootPrompt: any = { sessionID: SESSION, messageID: "msg_root", prompt: { text: `cap=[secret:${CAPTURED}]`, files: [], agents: [], skills: [] }, metadata: {} }
  await Effect.runPromise(hooks[0]!(rootPrompt) as Effect.Effect<void, never, never>)
  const capturedPassword = await file.read((kdbx: any) => kdbx.get("cap")?.password)
  check("capture: the root session's message stores the credential", capturedPassword === CAPTURED && rootPrompt.prompt.text === "cap=[secret:cap]", rootPrompt.prompt.text)
  const childPrompt: any = { sessionID: "ses_child", messageID: "msg_child", prompt: { text: `kid=[secret:${CHILD}]`, files: [], agents: [], skills: [] }, metadata: {} }
  const childExit = await Effect.runPromiseExit(hooks[0]!(childPrompt) as Effect.Effect<void, never, never>)
  check("capture: a sub-session's prompt is refused and nothing is stored", childExit._tag === "Failure" && (await file.read((kdbx: any) => kdbx.get("kid"))) === undefined)
  const advisorPrompt: any = { sessionID: SESSION, messageID: "msg_adv", prompt: { text: `context third=[secret:${THIRD}]`, files: [], agents: [], skills: [] }, metadata: { apexDelivered: "advisor" } }
  const advisorExit = await Effect.runPromiseExit(hooks[0]!(advisorPrompt) as Effect.Effect<void, never, never>)
  check("capture: an advisor prompt is neither refused nor stored", advisorExit._tag === "Success" && (await file.read((kdbx: any) => kdbx.get("third"))) === undefined && advisorPrompt.prompt.text === `context third=[secret:${THIRD}]`)

  // 12. An external edit (KeePassXC safe save) that changes the URL revokes the entry's open proxy.
  person.approvals = ["time"]
  const revealProxy = await tool("apex_cred_proxy_open", { credential: "e2e-reveal" })
  check("external edit setup: proxy open", revealProxy.ok === true, revealProxy)
  const previous = new Map([["e2e-reveal", store.get("e2e-reveal")]])
  const external = await openKdbxStore({ path: kdbxPath, password: "e2e-file-password", createIfMissing: false })
  const changed = external.get("e2e-reveal")
  external.set({ ...changed!, url: `${UP}/v3` })
  const tmpPath = `${kdbxPath}.keepassxc.tmp`
  writeFileSync(tmpPath, Buffer.from(await external.bytes()), { mode: 0o600 })
  renameSync(tmpPath, kdbxPath)
  await file.read((kdbx: any) => syncKdbxToStore(kdbx, store))
  await revokeChangedProxies(previous, store, realPathOf(kdbxPath), proxyPort)
  const afterExternal = await tool("apex_cred_proxy_list", {})
  check("external edit of the URL revokes the open proxy", afterExternal.proxies?.length === 0, afterExternal)

  // 6. No secret in any emitted event, captured log line, tool output or file under the temp home.
  check("events: one cred.request per UI step (add x2, proxy x2, edit, remove, reveal x2, show x2)", emitted.length === 10, emitted.length)
  check("events: none carries the secret", !emitted.some((event) => leaks(event)), emitted.filter((event) => leaks(event)))
  check("logs: none carries the secret", !logs.some((line) => leaks(line)), logs.filter((line) => leaks(line)))
  check("tool outputs: none carry the secret", !outputs.some((output) => leaks(output)), outputs.filter((output) => leaks(output)))

  // 13. Mobile variant: the secret is typed on the one-time page (fake here), the person types the 2-digit code
  // shown there into a native form. The secret must not appear in any event, form draft, form answer, log or tool output.
  {
    const mobileEvents: unknown[] = []
    const drafts: { fields: Record<string, unknown>[] }[] = []
    const mobileOutputs: unknown[] = []
    const pushes: { body: string; attention: boolean }[] = []
    const pageValues: { current: Record<string, string> | null } = { current: null }
    const pageState = { current: "bound" }
    const mobilePages = {
      async create() {
        return { status: "ok" as const, id: "pg_e2e", url: "https://route.example/c/pg_e2e.secret", code: "48" }
      },
      async take() {
        return pageValues.current
      },
      async deliver() {
        return true
      },
      async status() {
        return pageState.current
      },
      async close() {},
    }
    const mobileUi = createCredUi({ fallbackMs: 20, pages: mobilePages as never })
    let formSeq = 0
    mobileUi.attach({
      emit: (event: unknown) => mobileEvents.push(JSON.parse(JSON.stringify(event))),
      emitSettled: () => undefined,
      openForm: async (input: { draft: { fields: Record<string, unknown>[] } }) => {
        drafts.push(JSON.parse(JSON.stringify(input.draft)))
        return `frm_e2e_${++formSeq}`
      },
      cancelForm: async () => true,
      notify: async (input: { body: string; attention: boolean }) => {
        pushes.push({ body: input.body, attention: input.attention })
        return true
      },
    })
    const mobileSpecs = credToolSpecs({ store, file, ui: mobileUi.port, proxy: proxyPort, directory: DIR, minLength: 6, approval: { minutes: 15, uses: 0 }, redact: (text: string) => text })
    const addSpec = mobileSpecs.find((spec: any) => spec.name === "apex_cred_add") as any
    const adding = Effect.runPromise(addSpec.execute({ name: "e2e-mobile", kind: "http-bearer", url: `${UP}/v1` }, { sessionID: SESSION }) as any) as Promise<{ output: any }>
    for (let i = 0; i < 200 && drafts.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    // The page: the person types the secret there, then types the code from the push and saves. The daemon keeps the
    // values; the plugin takes them on its next step (once the page reports `submitted`).
    // The page is bound first (the code push goes out then), and only after that is the form saved.
    await new Promise((resolve) => setTimeout(resolve, 1100))
    pageValues.current = { kind: "http-bearer", secret: SECRET, url: `${UP}/v1`, username: "", header: "", notes: "" }
    pageState.current = "submitted"
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const added2 = (await adding).output
    mobileOutputs.push(added2)
    outputs.push(added2)
    check("mobile add: ok through the secure page (code in the push, saved on the page)", added2.ok === true && added2.action === "added", added2)
    check("mobile add: one form with only the page link, and a push with the code only", drafts.length === 1 && drafts[0]!.fields.length === 1 && drafts[0]!.fields[0]!.type === "external", drafts)
    check("mobile add: the first push has no code; the code push comes once the page is bound", pushes.length === 2 && pushes[0]!.body === "apex: a credential request is waiting in OpenCode" && pushes[1]!.body === "apex: code 48 for the secure credential page" && pushes[1]!.attention === true, pushes)
    const stored2 = await file.read((kdbx: any) => kdbx.get("e2e-mobile"))
    check("mobile add: the real KDBX holds the secret", stored2?.password === SECRET, stored2 ? { name: stored2.name } : "missing")
    check("mobile add: no secret in any event", !mobileEvents.some((event) => leaks(event)), mobileEvents.filter((event) => leaks(event)))
    check("mobile add: no secret in any form draft", !drafts.some((draft) => leaks(draft)))
    check("mobile add: no secret in any tool output", !mobileOutputs.some((output) => leaks(output)))
    check("mobile add: no secret in any captured log line", !logs.some((line) => leaks(line)))
  }

  // 14. The real daemon's control API for mobile pages: no tunnel hostname in this sandbox, so create refuses and
  // creates nothing; unknown pages answer null / false.
  {
    const pagesPort = credPagesPort({ version: VERSION, paths })
    const created = await pagesPort.create({
      kind: "entry",
      title: "Add credential: e2e",
      labels: [],
      fields: [{ key: "secret", title: "Secret", secret: true, required: true }],
      showSeconds: 60,
      ttlMs: 60_000,
    })
    check("daemon: without a tunnel hostname, create answers no-tunnel", created.status === "no-tunnel", created)
    check("daemon: an unknown page has no status and take gives nothing", (await pagesPort.status("nope")) === null && (await pagesPort.take("nope")) === null)
    const state = (await daemon.request("GET", "/v1/state")) as { credPages: number; ports: { credPages: number } }
    check("daemon: no page was left alive and its listener port is up", state.credPages === 0 && state.ports.credPages > 0, state)
  }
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
    return leaks(readFileSync(path).toString("latin1"))
  } catch {
    return false
  }
})
check("disk: no file under the temp home holds the secret in plain text", onDisk.length === 0, onDisk)

rmSync(home, { recursive: true, force: true })
rmSync(dir, { recursive: true, force: true })

console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)
