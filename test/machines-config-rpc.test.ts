/**
 * The machines Setup RPC (core/machines-config-rpc.ts): machines.config.get, machines.config.stage and machines.cred.ask,
 * with fakes for the settings service, the config files, the machines port and the credential UI. Includes the canary
 * test: no reply of the three methods carries a stored secret, a literal header secret or a typed value.
 * Run: bun test/machines-config-rpc.test.ts (exit 0 when every check passes).
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "jsonc-parser"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { MachinesDesk } = await import(`${APEX}/core/machines-rpc.ts`)
const { createMachinesConfigRpc } = await import(`${APEX}/core/machines-config-rpc.ts`)
const { credToolSpecs } = await import(`${APEX}/core/cred-tools.ts`)
const { createCredStore } = await import(`${APEX}/core/cred.ts`)
const { createSettings } = await import(`${APEX}/core/settings.ts`)
const { configSourceOf } = await import(`${APEX}/core/machines-config-rpc.ts`)
const { createSettingsRpc } = await import(`${APEX}/core/settings-rpc.ts`)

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

const STORE_SECRET = "STORE-CANARY-998877"
const ENV_VALUE = "ENV-CANARY-VALUE-1"
const LITERAL = "LITERAL-CANARY-4455"
const TYPED = "TYPED-CANARY-776655"
const DIR = "/work/machines"
const replies: unknown[] = []
const seen = (answer: unknown) => {
  replies.push(answer)
  return answer as any
}

const p1 = { create: { exec: ["make", "vm"] }, destroy: { http: { url: "https://api.test/d", headers: { Authorization: "Bearer {{cred.gh}}" } } } }
const environments = { m1: { provider: "p1" }, m2: { provider: "p1" } }
const CLEAN = { machines: { providers: { p1 }, environments, door: { fixedNames: ["m2"] } }, cred: { env: { machines: { m1: ["API_TOKEN"] } } } }
const LITERAL_GLOBAL = {
  machines: { providers: { p1, p2: { create: { http: { url: "https://api.test/c", headers: { Authorization: `Bearer ${LITERAL}` } } } } }, environments },
  cred: { env: { machines: { m1: ["API_TOKEN"] } } },
}

/** The config files: the global options and the personal file's keys. */
const sourceOf = (global: Record<string, unknown>, personal: Record<string, unknown> = {}) => ({
  global: async () => structuredClone(global),
  personal: async () => structuredClone(personal),
})

let busyFlag = false
/** A machines port: a live one unless `over` removes members. */
const portOf = (over: Record<string, unknown> = {}) => ({
  ready: () => true,
  snapshot: async () => [],
  run: async () => undefined,
  confirmDestroy: true,
  redact: (text: string) => text,
  busy: () => busyFlag,
  recorded: () => ["m1"],
  ...over,
})

const settingsReply = { status: "pending", accepted: [], applies: "reload", pending: { pendingID: "pid-1", nonce: "nonce-1", expiresAt: 123, changes: [], note: "confirm" } }

/** The credential store, its tools' deps and the entry UI (requestEntry answers only when the test says so). */
const store = createCredStore({ key: Buffer.alloc(32, 5) })
store.setEntry({ name: "gh", username: "", password: STORE_SECRET, url: "", notes: "", fields: {}, protectedFields: [], kind: "generic" })
store.setEntry({ name: "db", username: "", password: "db-secret-998877", url: "", notes: "", fields: {}, protectedFields: [], kind: "generic" })
store.setEntry({ name: "tok", username: "", password: ENV_VALUE, url: "", notes: "", fields: { "apex:env": "API_TOKEN" }, protectedFields: [], kind: "generic" })
const kdbx = {
  map: new Map<string, any>([["gh", { name: "gh", password: STORE_SECRET, kind: "generic", fields: {}, protectedFields: [], username: "", url: "", notes: "" }]]),
  get(name: string) {
    return this.map.get(name)
  },
  set(record: any) {
    this.map.set(record.name, record)
  },
  remove(name: string) {
    return this.map.delete(name)
  },
  entries() {
    return [...this.map.values()]
  },
}
const dir = mkdtempSync(join(tmpdir(), "apex-machines-rpc-"))
const kdbxPath = join(dir, "store.kdbx")
writeFileSync(kdbxPath, "")
const file = { path: kdbxPath, read: async (fn: (k: unknown) => unknown) => fn(kdbx), write: async (fn: (k: unknown) => unknown) => fn(kdbx) }
const entryRequests: { requestID: string; sessionID: string; directory: string; kind: string; name: string; done: boolean; resolve: (answer: unknown) => void }[] = []
let counter = 0
const ui = {
  requestEntry(input: any) {
    return new Promise((resolve) => {
      entryRequests.push({ requestID: `req-${++counter}`, sessionID: input.sessionID, directory: input.directory, kind: "entry", name: input.name, done: false, resolve })
    })
  },
  showValues: async () => ({ status: "cancelled" }),
  askApproval: async () => ({ status: "cancelled" }),
}
const proxy = { open: async () => ({ id: "x", url: "http://127.0.0.1:1/" }), list: async () => [], close: async () => ({ closed: 0 }), revoke: async () => ({ closed: 0 }) }
credToolSpecs({ store, file, ui, proxy, directory: DIR, minLength: 6, approval: { minutes: 15, uses: 0 } })
const cred = { list: (input: { directory?: unknown }) => entryRequests.filter((item) => !item.done && item.directory === input.directory) }

/** One desk, its port, the settings fake and the handlers. */
function rig(options: { source?: unknown; port?: Record<string, unknown> | null; directory?: string } = {}) {
  const desk = new MachinesDesk({})
  if (options.port !== null) desk.attach(portOf(options.port ?? {}))
  const calls: any[] = []
  const settings = {
    set: async (input: any) => {
      calls.push(input)
      return settingsReply
    },
  }
  const rpc = createMachinesConfigRpc({ desk, settings, cred, directory: options.directory ?? DIR, source: options.source ?? sourceOf(CLEAN) })
  const call = async (method: string, input: any = {}) => seen(await rpc.handlers[method]!(input))
  return { call, calls }
}

console.log("machines.config.get")
{
  const { call } = rig({ port: null })
  check("no live port: disabled", (await call("machines.config.get")).code === "disabled")
}
{
  const { call } = rig({ source: sourceOf(CLEAN, { machines: { door: { enabled: true } }, cred: { env: { machines: { m2: "*" } } } }) })
  const view = await call("machines.config.get")
  check("providers are the config's records", JSON.stringify(view.providers) === JSON.stringify({ p1 }))
  check("environments are the config's records", JSON.stringify(view.environments) === JSON.stringify(environments))
  check("credNames are names only", JSON.stringify(view.credNames.sort()) === JSON.stringify(["db", "gh", "tok"]), view.credNames)
  check("credVars are variable names only", JSON.stringify(view.credVars) === JSON.stringify(["API_TOKEN"]), view.credVars)
  check("recorded comes from the port", JSON.stringify(view.recorded) === JSON.stringify(["m1"]))
  check("busy comes from the port", view.busy === false)
  check("personal paths: the door and cred.env.machines", view.personal.includes("machines.door") && view.personal.includes("cred.env.machines"), view.personal)
  check("the personal file wins for its own machine variables", JSON.stringify(view.credMachines) === JSON.stringify({ m1: ["API_TOKEN"], m2: "*" }), view.credMachines)
  check("the view carries no stored value", !JSON.stringify(view).includes(STORE_SECRET) && !JSON.stringify(view).includes(ENV_VALUE))
}
{
  const { call } = rig({ source: sourceOf(LITERAL_GLOBAL) })
  const view = await call("machines.config.get")
  check("a literal header value is masked", view.providers.p2.create.http.headers.Authorization === "[masked]", view.providers.p2)
  check("a reference header is kept", view.providers.p1.destroy.http.headers.Authorization === "Bearer {{cred.gh}}")
  check("the view never shows the literal value", !JSON.stringify(view).includes(LITERAL))
}
{
  const { call } = rig({ port: { busy: () => true } })
  check("busy shows in the view", (await call("machines.config.get")).busy === true)
}

console.log("machines.config.stage")
{
  const { call, calls } = rig({ port: null })
  check("no live port: disabled", (await call("machines.config.stage", { op: "provider.put", name: "p2" })).code === "disabled")
  check("no settings call without a port", calls.length === 0)
}
{
  const { call, calls } = rig({ port: { busy: () => true } })
  const reply = await call("machines.config.stage", { op: "provider.put", name: "p3", value: { create: { exec: ["x"] } } })
  check("busy: refused", reply.code === "busy" && calls.length === 0, reply)
}
{
  const { call, calls } = rig({ port: { busy: undefined } })
  const reply = await call("machines.config.stage", { op: "provider.put", name: "p3", value: { create: { exec: ["x"] } } })
  check("no busy member: fails closed, refused", reply.code === "busy" && calls.length === 0, reply)
}
{
  const { call, calls } = rig()
  const reply = await call("machines.config.stage", { op: "provider.put", name: "p3", value: { create: { exec: ["[masked]"] } } })
  check("the masked marker is refused as literal-secret", reply.code === "literal-secret" && calls.length === 0, reply)
}
{
  const { call, calls } = rig()
  const reply = await call("machines.config.stage", { op: "provider.put", name: "p3", value: { create: { exec: ["x"] } } })
  check("a valid provider is staged through the settings service, global scope", calls.length === 1 && calls[0].scope === "global", calls)
  check("the path is the providers record with the new entry", calls[0]?.changes?.[0]?.path === "machines.providers" && "p3" in calls[0].changes[0].value && "p1" in calls[0].changes[0].value)
  check("the pending reply passes through unchanged", JSON.stringify(reply) === JSON.stringify(settingsReply), reply)
}
{
  const { call } = rig()
  const reply = await call("machines.config.stage", { op: "provider.put", name: "p3", value: { create: { exec: ["{{cred.nope}}"] } } })
  check("warnings come with the pending reply", reply.status === "pending" && JSON.stringify(reply.warnings) === JSON.stringify([{ code: "cred-missing", subject: "nope" }]), reply)
}
{
  const { call, calls } = rig({ port: { recorded: () => ["m1"] } })
  const reply = await call("machines.config.stage", { op: "provider.remove", name: "p1" })
  check("a provider a recorded machine uses: in-use, nothing staged", reply.code === "in-use" && calls.length === 0, reply)
}
{
  const { call, calls } = rig()
  const reply = await call("machines.config.stage", { op: "credMachines.put", name: "m2", value: ["NOPE"] })
  check("an unbound variable: unknown-var, nothing staged", reply.code === "unknown-var" && calls.length === 0, reply)
}
{
  const { call, calls } = rig({ source: sourceOf(LITERAL_GLOBAL) })
  const reply = await call("machines.config.stage", { op: "provider.put", name: "p3", value: { create: { exec: ["x"] } } })
  check("a literal already in the providers blocks the write", reply.code === "literal-secret" && calls.length === 0, reply)
}
{
  const desk = new MachinesDesk({})
  desk.attach(portOf())
  const rpc = createMachinesConfigRpc({
    desk,
    settings: { set: async () => ({ error: "changed on disk: /home/x/opencode.json", code: "conflict" }) },
    cred,
    directory: DIR,
    source: sourceOf(CLEAN),
  })
  const reply = seen(await rpc.handlers["machines.config.stage"]!({ op: "environment.put", name: "m3", value: { provider: "p1" } }))
  check("a changed value: conflict, with a fixed message", reply.code === "conflict" && reply.error === "the settings service refused the change", reply)
}
{
  const { call } = rig()
  const reply = await call("machines.config.stage", { op: "nope", name: "p3" })
  check("an unknown operation is invalid", reply.code === "invalid")
}

console.log("machines.cred.ask")
{
  const other = rig({ directory: "/work/no-store" })
  const reply = await other.call("machines.cred.ask", { mode: "add", name: "x", sessionID: "ses_1", directory: "/work/no-store" })
  check("no store open: locked", reply.ok === false && reply.code === "locked", reply)
}
{
  const { call } = rig()
  check("add of an existing name: exists", (await call("machines.cred.ask", { mode: "add", name: "gh", sessionID: "ses_1", directory: DIR })).code === "exists")
  check("edit of a missing name: not-found", (await call("machines.cred.ask", { mode: "edit", name: "missing", sessionID: "ses_1", directory: DIR })).code === "not-found")
  const asked = await call("machines.cred.ask", { mode: "add", name: "newone", sessionID: "ses_1", directory: DIR })
  check("success answers only ok and requestID", asked.ok === true && typeof asked.requestID === "string" && JSON.stringify(Object.keys(asked).sort()) === JSON.stringify(["ok", "requestID"]), asked)
  check("the dialog is open for that session and name", entryRequests.some((item) => item.requestID === asked.requestID && item.sessionID === "ses_1" && item.name === "newone" && !item.done))
  check("a second request for the same name: open-already", (await call("machines.cred.ask", { mode: "add", name: "newone", sessionID: "ses_1", directory: DIR })).code === "open-already")
  const request = entryRequests.find((item) => item.requestID === asked.requestID)!
  request.done = true
  request.resolve({ status: "submitted", values: { name: "newone", kind: "generic", secret: TYPED, url: "", username: "", header: "", notes: "" } })
  await new Promise((resolve) => setTimeout(resolve, 30))
  check("the typed value is stored by the tool's own code", kdbx.get("newone")?.password === TYPED)
  check("after the answer the name is no longer open: exists now", (await call("machines.cred.ask", { mode: "add", name: "newone", sessionID: "ses_1", directory: DIR })).code === "exists")
}

console.log("the manager is built before recorded() and busy() are read")
{
  // A lazy port, as the machines server builds it: recorded() answers nothing until snapshot() has run.
  let built = false
  const desk = new MachinesDesk({})
  desk.attach(portOf({ snapshot: async () => { built = true; return [] }, recorded: () => (built ? ["m1"] : []) }))
  const calls: any[] = []
  const rpc = createMachinesConfigRpc({ desk, settings: { set: async (input: any) => (calls.push(input), settingsReply) }, cred, directory: DIR, source: sourceOf(CLEAN) })
  const reply = seen(await rpc.handlers["machines.config.stage"]!({ op: "provider.remove", name: "p1" }))
  check("first call after start: provider.remove of a provider a recorded machine uses answers in-use", reply.code === "in-use" && calls.length === 0, reply)
}
{
  const desk = new MachinesDesk({})
  desk.attach(portOf({ snapshot: async () => { throw new Error("build failed") } }))
  const calls: any[] = []
  const rpc = createMachinesConfigRpc({ desk, settings: { set: async (input: any) => (calls.push(input), settingsReply) }, cred, directory: DIR, source: sourceOf(CLEAN) })
  const stage = seen(await rpc.handlers["machines.config.stage"]!({ op: "provider.put", name: "p3", value: { create: { exec: ["x"] } } }))
  const view = seen(await rpc.handlers["machines.config.get"]!({}))
  check("a failing snapshot: stage answers unavailable, nothing staged", stage.code === "unavailable" && calls.length === 0, stage)
  check("a failing snapshot: get answers unavailable", view.code === "unavailable", view)
}
console.log("machines.cred.ask: no-ui")
{
  // A store is open, but no window answers the form: the request is cancelled before anyone claims it.
  const silent = {
    requestEntry: async () => ({ status: "cancelled", reason: "no-ui" }),
    showValues: async () => ({ status: "cancelled" }),
    askApproval: async () => ({ status: "cancelled" }),
  }
  credToolSpecs({ store, file, ui: silent, proxy, directory: "/work/silent", minLength: 6, approval: { minutes: 15, uses: 0 } })
  const rpc = createMachinesConfigRpc({ desk: new MachinesDesk({}), settings: { set: async () => settingsReply }, cred, directory: "/work/silent", source: sourceOf(CLEAN) })
  const reply = seen(await rpc.handlers["machines.cred.ask"]!({ mode: "add", name: "silentone", sessionID: "ses_9", directory: "/work/silent" }))
  check("store open, no window answers: no-ui", reply.ok === false && reply.code === "no-ui", reply)
}

console.log("confirm: the machines change is checked again on the state at confirm (real settings service)")
{
  // Real files: the global opencode.json is written by settings.confirm, and read back by the source of the guard.
  const root = mkdtempSync(join(tmpdir(), "apex-machines-guard-"))
  const home = join(root, "home")
  const configDir = join(root, "xdg")
  const globalFile = join(configDir, "opencode", "opencode.json")
  const proj = join(home, "proj")
  mkdirSync(join(configDir, "opencode"), { recursive: true })
  mkdirSync(proj, { recursive: true })
  const SEED = {
    plugin: [["opencode-apex", { machines: { providers: { p1: { create: { exec: ["make", "vm"] } }, p2: { create: { exec: ["make", "spare"] } } }, environments: { m1: { provider: "p1" }, m2: { provider: "p1" } }, door: { fixedNames: ["m2"] } }, cred: { env: { machines: { m1: ["API_TOKEN"] } } } }]],
  }
  const reset = () => writeFileSync(globalFile, JSON.stringify(SEED, null, 2))
  const onDisk = () => (parse(readFileSync(globalFile, "utf-8"), [], { allowTrailingComma: true }) as any).plugin[0][1].machines
  const queue: (() => Promise<void>)[] = []
  const flush = async () => {
    for (const job of queue.splice(0)) await job()
  }
  // The machines state as the port reports it: changed by each scenario.
  const world = { recorded: [] as string[], rows: [] as any[], busy: false }
  const worldPort = () => ({ ready: () => true, snapshot: async () => world.rows, run: async () => undefined, confirmDestroy: true, redact: (text: string) => text, busy: () => world.busy, recorded: () => world.recorded })
  const rig2 = () => {
    reset()
    world.recorded = []
    world.rows = []
    world.busy = false
    const desk = new MachinesDesk({})
    desk.attach(worldPort() as any)
    const settings = createSettings({ projectDir: proj, home, configDir, env: {}, systemDir: null, storage: new Map() as any, schedule: (job: () => Promise<void>) => void queue.push(job), now: () => Date.now(), pendingTtlMs: 120_000 } as any)
    const rpc = createMachinesConfigRpc({ desk, settings, cred, directory: proj, source: configSourceOf({ projectDir: proj, home, configDir, env: {} }) })
    const stage = async (op: string, name: string, value?: unknown) => {
      const reply = seen(await rpc.handlers["machines.config.stage"]!({ op, name, value }))
      return { reply, pendingID: reply.pending?.pendingID as string | undefined, nonce: reply.pending?.nonce as string | undefined }
    }
    const confirm = async (staged: { pendingID?: string; nonce?: string }) => seen(await settings.confirm({ pendingID: staged.pendingID, nonce: staged.nonce }))
    return { settings, stage, confirm }
  }

  {
    const { stage, confirm } = rig2()
    const staged = await stage("provider.put", "p3", { create: { exec: ["x"] } })
    check("busy scenario: staged", staged.pendingID !== undefined, staged.reply)
    world.busy = true
    const refused = await confirm(staged)
    await flush()
    check("an operation starts before confirm: busy, the change stays pending", refused.code === "busy" && refused.kept === true, refused)
    check("busy: nothing written", onDisk().providers.p3 === undefined)
    world.busy = false
    const again = await confirm(staged)
    await flush()
    check("busy ends: the same pending change confirms", again.status === "accepted" && onDisk().providers.p3 !== undefined, again)
  }
  {
    const { stage, confirm } = rig2()
    const staged = await stage("provider.remove", "p2")
    check("removal scenario: staged while nothing is recorded", staged.pendingID !== undefined, staged.reply)
    world.rows = [{ name: "m3", provider: "p2", phase: "ready" }]
    world.recorded = ["m3"]
    const refused = await confirm(staged)
    await flush()
    check("a machine is recorded on the provider: in-use at confirm, dropped", refused.code === "in-use" && refused.kept === false, refused)
    check("in-use: the provider is still in the file", onDisk().providers.p2 !== undefined)
  }
  {
    const { stage, confirm } = rig2()
    const first = await stage("provider.put", "p3", { create: { exec: ["x"] } })
    const second = await stage("provider.put", "p4", { create: { exec: ["y"] } })
    const done = await confirm(first)
    await flush()
    check("two staged changes on one record: the first confirms", done.status === "accepted" && onDisk().providers.p3 !== undefined, done)
    const late = await confirm(second)
    await flush()
    check("the second, staged on the same record, refuses conflict and is dropped", late.code === "conflict" && late.kept === false, late)
    check("conflict: the first's content is in the file and the second's is not", onDisk().providers.p3 !== undefined && onDisk().providers.p4 === undefined)
  }
  {
    const { stage, confirm } = rig2()
    const staged = await stage("provider.put", "p5", { create: { exec: ["z"] } })
    const done = await confirm(staged)
    await flush()
    check("nothing changed since the stage: written as before", done.status === "accepted" && onDisk().providers.p5 !== undefined, done)
  }
  {
    // A change staged from the settings page (no entry here): the busy check still applies.
    const { settings, confirm } = rig2()
    const reply = seen(await settings.set({ scope: "global", changes: [{ path: "machines.providers", value: { p1: { create: { exec: ["make", "vm"] } }, p6: { create: { exec: ["w"] } } } }] }))
    world.busy = true
    const refused = await confirm({ pendingID: reply.pending.pendingID, nonce: reply.pending.nonce })
    check("a page-staged change still gets the busy check", refused.code === "busy", refused)
    world.busy = false
  }
  rmSync(root, { recursive: true, force: true })
}

console.log("reload: the guard data lives with the pending change (services rebuilt over one storage)")
{
  const root = mkdtempSync(join(tmpdir(), "apex-machines-reload-"))
  const home = join(root, "home")
  const configDir = join(root, "xdg")
  const globalFile = join(configDir, "opencode", "opencode.json")
  const proj = join(home, "proj")
  mkdirSync(join(configDir, "opencode"), { recursive: true })
  mkdirSync(proj, { recursive: true })
  const SEED_P1 = { create: { exec: ["make", "vm"] } }
  const SEED_P2 = { create: { exec: ["make", "spare"] } }
  const SEED = {
    plugin: [["opencode-apex", { machines: { providers: { p1: { create: { exec: ["make", "vm"] } }, p2: { create: { exec: ["make", "spare"] } } }, environments: { m1: { provider: "p1" } } } }]],
  }
  const onDisk = () => (parse(readFileSync(globalFile, "utf-8"), [], { allowTrailingComma: true }) as any).plugin[0][1].machines
  const queue: (() => Promise<void>)[] = []
  const flush = async () => {
    for (const job of queue.splice(0)) await job()
  }
  const shared = new Map() // the settings storage: it outlives every service built over it, as ctx.storage does
  const world = { recorded: [] as string[], rows: [] as any[] }
  const port = () => ({ ready: () => true, snapshot: async () => world.rows, run: async () => undefined, confirmDestroy: true, redact: (text: string) => text, busy: () => false, recorded: () => world.recorded })
  const build = () => {
    const desk = new MachinesDesk({})
    desk.attach(port() as any)
    const settings = createSettings({ projectDir: proj, home, configDir, env: {}, systemDir: null, storage: shared as any, schedule: (job: () => Promise<void>) => void queue.push(job), now: () => Date.now(), pendingTtlMs: 120_000 } as any)
    const rpc = createMachinesConfigRpc({ desk, settings, cred, directory: proj, source: configSourceOf({ projectDir: proj, home, configDir, env: {} }) })
    const stage = async (op: string, name: string, value?: unknown) => {
      const reply = seen(await rpc.handlers["machines.config.stage"]!({ op, name, value }))
      return { reply, pendingID: reply.pending?.pendingID as string | undefined, nonce: reply.pending?.nonce as string | undefined }
    }
    const confirm = async (staged: { pendingID?: string; nonce?: string }) => seen(await settings.confirm({ pendingID: staged.pendingID, nonce: staged.nonce }))
    return { settings, rpc, stage, confirm }
  }
  writeFileSync(globalFile, JSON.stringify(SEED, null, 2))

  {
    const first = build()
    const a = await first.stage("provider.put", "p3", { create: { exec: ["x"] } })
    const b = await first.stage("provider.put", "p4", { create: { exec: ["y"] } })
    const done = await first.confirm(a)
    await flush()
    check("A confirms in the first services", done.status === "accepted" && onDisk().providers.p3 !== undefined, done)
    const second = build() // the reload: a new process over the same storage
    const late = await second.confirm(b)
    await flush()
    check("after the reload, B (staged on the same record) refuses conflict", late.code === "conflict" && late.kept === false, late)
    check("after the reload, A's content is still in the file and B's is not", onDisk().providers.p3 !== undefined && onDisk().providers.p4 === undefined)
  }
  writeFileSync(globalFile, JSON.stringify(SEED, null, 2))
  {
    const first = build()
    const removal = await first.stage("provider.remove", "p2")
    check("a removal is staged while nothing is recorded", removal.pendingID !== undefined, removal.reply)
    world.rows = [{ name: "m3", provider: "p2", phase: "ready" }]
    world.recorded = ["m3"]
    const second = build()
    const refused = await second.confirm(removal)
    await flush()
    check("after a reload, a machine recorded on the provider refuses in-use", refused.code === "in-use" && refused.kept === false, refused)
    check("in-use after reload: nothing written", onDisk().providers.p2 !== undefined)
    world.rows = []
    world.recorded = []
  }
  writeFileSync(globalFile, JSON.stringify(SEED, null, 2))
  {
    // Staged from the settings page (no meta), then the record moves by another write: the confirm refuses conflict.
    const first = build()
    const page = seen(await first.settings.set({ scope: "global", changes: [{ path: "machines.providers", value: { p1: SEED_P1, p8: { create: { exec: ["page"] } } } }] }))
    const other = await first.stage("provider.put", "p7", { create: { exec: ["z"] } })
    await first.confirm(other)
    await flush()
    const second = build()
    const late = await second.confirm({ pendingID: page.pending.pendingID, nonce: page.pending.nonce })
    await flush()
    check("a page-staged change on a machines path: the record moved, confirm refuses conflict", late.code === "conflict", late)
    check("page-staged conflict: the other write stays, the page's does not", onDisk().providers.p7 !== undefined && onDisk().providers.p8 === undefined)
  }
  writeFileSync(globalFile, JSON.stringify(SEED, null, 2))
  {
    // A meta sent over the wire is not read: settings.set over the RPC handler gets the input only.
    const srpc = createSettingsRpc({ directory: proj, version: "0", projectDir: proj, home, configDir, env: {}, systemDir: null, storage: shared as any, schedule: (job: () => Promise<void>) => void queue.push(job), now: () => Date.now(), pendingTtlMs: 120_000, callbacks: {} as any, credentials: () => null } as any)
    world.recorded = ["m3"]
    world.rows = [{ name: "m3", provider: "p2", phase: "ready" }]
    const desk = new MachinesDesk({})
    desk.attach(port() as any)
    const rpc = createMachinesConfigRpc({ desk, settings: srpc.settings, cred, directory: proj, source: configSourceOf({ projectDir: proj, home, configDir, env: {} }) })
    void rpc
    const forged = seen(await srpc.handlers["settings.set"]!({ scope: "global", changes: [{ path: "machines.providers", value: { p1: SEED_P1, p2: SEED_P2, p9: { create: { exec: ["w"] } } } }], meta: { op: "provider.remove", name: "p2", value: null, base: "forged" } }))
    const done = seen(await srpc.handlers["settings.confirm"]!({ pendingID: forged.pending.pendingID, nonce: forged.pending.nonce }))
    await flush()
    check("a meta sent by a caller is ignored: the change is not checked as a removal", done.status === "accepted" && onDisk().providers.p9 !== undefined, done)
    world.recorded = []
    world.rows = []
  }
  rmSync(root, { recursive: true, force: true })
}

console.log("no live port (module off, or the machines flag not on): settings-page changes on the machines paths")
{
  const root = mkdtempSync(join(tmpdir(), "apex-machines-noport-"))
  const home = join(root, "home")
  const configDir = join(root, "xdg")
  const globalFile = join(configDir, "opencode", "opencode.json")
  const proj = join(home, "proj")
  mkdirSync(join(configDir, "opencode"), { recursive: true })
  mkdirSync(proj, { recursive: true })
  const SEED = { plugin: [["opencode-apex", { machines: { providers: { p1: { create: { exec: ["make", "vm"] } } }, environments: { m1: { provider: "p1" } } } }]] }
  const reset = () => writeFileSync(globalFile, JSON.stringify(SEED, null, 2))
  const readPath = (path: string): unknown => path.split(".").reduce<any>((node, key) => node?.[key], (parse(readFileSync(globalFile, "utf-8"), [], { allowTrailingComma: true }) as any).plugin[0][1])
  const queue: (() => Promise<void>)[] = []
  const flush = async () => {
    for (const job of queue.splice(0)) await job()
  }
  const shared = new Map()
  const notReady = { ready: () => false, snapshot: async () => [], run: async () => undefined, confirmDestroy: true, redact: (text: string) => text, busy: () => false, recorded: () => [] }
  const busyLive = { ready: () => true, snapshot: async () => [], run: async () => undefined, confirmDestroy: true, redact: (text: string) => text, busy: () => true, recorded: () => [] }
  const build = (port?: unknown) => {
    const desk = new MachinesDesk({})
    if (port !== undefined) desk.attach(port as any)
    const settings = createSettings({ projectDir: proj, home, configDir, env: {}, systemDir: null, storage: shared as any, schedule: (job: () => Promise<void>) => void queue.push(job), now: () => Date.now(), pendingTtlMs: 120_000 } as any)
    createMachinesConfigRpc({ desk, settings, cred, directory: proj, source: configSourceOf({ projectDir: proj, home, configDir, env: {} }) })
    return settings
  }
  const CASES: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["machines.providers", { p1: { create: { exec: ["make", "vm"] } }, p5: { create: { exec: ["page"] } } }, { p1: { create: { exec: ["make", "vm"] } }, p6: { create: { exec: ["other"] } } }],
    ["machines.environments", { m1: { provider: "p1" }, m5: { provider: "p1" } }, { m1: { provider: "p1" }, m6: { provider: "p1" } }],
    ["cred.env.machines", { m1: ["API_TOKEN"], m5: "*" }, { m1: ["API_TOKEN"], m6: ["API_TOKEN"] }],
  ]
  for (const [label, port] of [["module off", undefined], ["machines flag off", notReady]] as const) {
    for (const [path, value] of CASES) {
      reset()
      const settings = build(port)
      const reply = seen(await settings.set({ scope: "global", changes: [{ path, value }] }))
      const done = seen(await settings.confirm({ pendingID: reply.pending.pendingID, nonce: reply.pending.nonce }))
      await flush()
      check(`${label}: a settings-page change on ${path} is accepted and written`, done.status === "accepted" && JSON.stringify(readPath(path)) === JSON.stringify(value), done)
    }
  }
  for (const [path, first, second] of CASES) {
    reset()
    const settings = build(undefined)
    const a = seen(await settings.set({ scope: "global", changes: [{ path, value: first }] }))
    const b = seen(await settings.set({ scope: "global", changes: [{ path, value: second }] }))
    const later = seen(await settings.confirm({ pendingID: b.pending.pendingID, nonce: b.pending.nonce }))
    await flush()
    const late = seen(await settings.confirm({ pendingID: a.pending.pendingID, nonce: a.pending.nonce }))
    await flush()
    check(`module off: the record moved on ${path} since the stage: ${path} refuses conflict`, later.status === "accepted" && late.code === "conflict" && JSON.stringify(readPath(path)) === JSON.stringify(second), { later, late })
  }
  reset()
  {
    const settings = build(busyLive)
    const reply = seen(await settings.set({ scope: "global", changes: [{ path: "machines.providers", value: { p1: { create: { exec: ["make", "vm"] } }, p7: { create: { exec: ["b"] } } } }] }))
    const refused = seen(await settings.confirm({ pendingID: reply.pending.pendingID, nonce: reply.pending.nonce }))
    check("with a live port, a busy machine still refuses the page-staged change", refused.code === "busy" && refused.kept === true, refused)
  }
  rmSync(root, { recursive: true, force: true })
}

console.log("round trip: every provider and environment of the preview config, read and saved with one more variable")
{
  // The preview's machines block (scripts/web-serve-machines.ts), read through machines.config.get, turned into the Setup
  // view's drafts by the panel's own model, given one variable and staged: each one must come back as a pending review.
  const modelPath = `${APEX}/gui/machines-config-model.ts`
  const model = await import(modelPath)
  const { machinesBlock } = await import(`${APEX}/scripts/web-serve-machines.ts`)
  const root = mkdtempSync(join(tmpdir(), "apex-machines-roundtrip-"))
  const home = join(root, "home")
  const configDir = join(root, "xdg")
  const proj = join(home, "proj")
  mkdirSync(join(configDir, "opencode"), { recursive: true })
  mkdirSync(proj, { recursive: true })
  writeFileSync(join(configDir, "opencode", "opencode.json"), JSON.stringify({ plugin: [["opencode-apex", { machines: machinesBlock(APEX, 4567) }]] }, null, 2))
  const desk = new MachinesDesk({})
  desk.attach({ ready: () => true, snapshot: async () => [], run: async () => undefined, confirmDestroy: true, redact: (text: string) => text, busy: () => false, recorded: () => [] } as any)
  const settings = createSettings({ projectDir: proj, home, configDir, env: {}, systemDir: null, storage: new Map() as any, schedule: () => undefined, now: () => Date.now(), pendingTtlMs: 120_000 } as any)
  const rpc = createMachinesConfigRpc({ desk, settings, cred, directory: proj, source: configSourceOf({ projectDir: proj, home, configDir, env: {} }) })
  const view = seen(await rpc.handlers["machines.config.get"]!({}))
  const parsed = model.parseView(view)
  check("the preview config is read into a setup model", parsed !== undefined && parsed.providers.length === 2 && parsed.environments.length === 3, view)
  for (const entry of parsed?.providers ?? []) {
    const draft = { ...entry.draft, vars: model.addVar(entry.draft.vars, "region", "eu-1") }
    const problems = model.providerProblems(draft, { isNew: false, providers: parsed.providers.map((item: any) => item.name) })
    const reply = seen(await rpc.handlers["machines.config.stage"]!(model.providerPayload(draft)))
    check(`provider ${entry.name}: editable, no problem in the panel`, entry.readOnly === undefined && problems.length === 0, { readOnly: entry.readOnly, problems })
    check(`provider ${entry.name}: unchanged plus one variable is staged for review`, reply.status === "pending" && typeof reply.pending?.pendingID === "string", reply)
  }
  for (const entry of parsed?.environments ?? []) {
    const draft = { ...entry.draft, vars: model.addVar(entry.draft.vars, "region", "eu-1") }
    const reply = seen(await rpc.handlers["machines.config.stage"]!(model.environmentPayload(draft)))
    check(`environment ${entry.name}: unchanged plus one variable is staged for review`, reply.status === "pending" && typeof reply.pending?.pendingID === "string", reply)
  }
  // A refused change names its field and its reason: the panel says which value is wrong.
  const bad = seen(await rpc.handlers["machines.config.stage"]!({ op: "provider.put", name: "mock", value: { create: [{ exec: ["x"] }, { exec: ["y"], shell: true }] } }))
  check("a refused change names its field", bad.code === "invalid" && JSON.stringify(bad.field) === JSON.stringify(["create", 1, "shell"]) && bad.reason === "unknown-key", bad)
  rmSync(root, { recursive: true, force: true })
}
console.log("canary: no reply carries a secret")
{
  const { call } = rig({ source: sourceOf(LITERAL_GLOBAL) })
  await call("machines.config.get")
  await call("machines.config.stage", { op: "provider.put", name: "p3", value: { create: { http: { url: "https://a.test", headers: { Authorization: "Bearer zzz" } } } } })
  await call("machines.config.stage", { op: "provider.remove", name: "p1" })
  // Refusals that carry field, reason and subject: the subject is a short token or nothing, never a typed value.
  const { call: cleanCall } = rig({ source: sourceOf(CLEAN) })
  const named = await cleanCall("machines.config.stage", { op: "environment.put", name: "m4", value: { provider: "nope", vars: { note: TYPED } } })
  check("canary: a refusal carries field, reason and subject", named.code === "unknown-provider" && JSON.stringify(named.field) === '["provider"]' && named.reason === "unknown-provider" && named.subject === "nope", named)
  const unshaped = await cleanCall("machines.config.stage", { op: "provider.put", name: "p4", value: { create: { exec: ["x", `{{secret ${TYPED}}}`] } } })
  check("canary: a token that is not short is left out of the refusal", unshaped.code === "invalid" && unshaped.reason === "template-root" && unshaped.subject === undefined && Array.isArray(unshaped.field), unshaped)
  const removal = await cleanCall("machines.config.stage", { op: "provider.remove", name: "p1" })
  check("removing a provider a recorded machine runs on: in-use, its reason and the machine", removal.code === "in-use" && removal.reason === "provider-recorded" && removal.subject === "m1", removal)
  const withLiteral = await cleanCall("machines.config.stage", { op: "provider.put", name: "p5", value: { create: { exec: ["x"], env: { API_TOKEN: TYPED } } } })
  check("canary: a literal-secret refusal names its field", withLiteral.code === "literal-secret" && withLiteral.reason === "literal-secret" && JSON.stringify(withLiteral.field) === '["create",0,"env","API_TOKEN"]', withLiteral)
  await call("machines.cred.ask", { mode: "add", name: "canary-typed", sessionID: "ses_2", directory: DIR })
  const all = JSON.stringify(replies)
  for (const [label, value] of [["store", STORE_SECRET], ["env", ENV_VALUE], ["literal header", LITERAL], ["typed", TYPED]] as const) {
    check(`no reply contains the ${label} value`, !all.includes(value))
  }
}

rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
