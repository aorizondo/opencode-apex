/**
 * The machines panel's RPC (core/machines-rpc.ts) over the real machines.ts registration with a fake manager: the module
 * off answers enabled:false; the list and the answers never carry a binding value, a join string or a password; an
 * operation returns before the manager's call ends; one operation per machine; destroy is two steps with a 2-minute
 * expiry on a fake clock; errors are redacted; the event is sent without secrets.
 * Run: bun test/machines-rpc.test.ts
 */
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { register, MACHINE_WORKER } = await import(`${APEX}/machines.ts`)
const { machinesDesk, createMachinesRpc, CONFIRM_TTL_MS } = await import(`${APEX}/core/machines-rpc.ts`)
const { MachinesError, createManager } = await import(`${APEX}/machines/manager/index.ts`)
const { UI_RPC_DEFINITION } = await import(`${APEX}/rpc-ui.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === "" ? "" : ` ${JSON.stringify(detail)}`}`)
}

const dir = mkdtempSync(join(tmpdir(), "apex-machines-rpc-"))
const worker = join(dir, "worker.mjs")
writeFileSync(worker, "// fake worker\n")

// Recognisable values the fake manager keeps in its bindings and its errors: none may leave through the RPC or an event.
const CANARY_BINDING = "CANARY-BINDING-7f3a"
const CANARY_JOIN = "CANARY-JOIN-91bc"
const CANARY_PASSWORD = "CANARY-PASSWORD-22de"
const redact = (text: string) => text.split(CANARY_BINDING).join("[redacted]").split(CANARY_JOIN).join("[redacted]").split(CANARY_PASSWORD).join("[redacted]")

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))
const deferred = <T = void>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((a, b) => {
    resolve = a
    reject = b
  })
  return { promise, resolve, reject }
}

/** A manager with the calls recorded. `up` waits for `gate` when one is set; `suspend` fails with a secret when asked to. */
/**
 * The snapshot is the real manager's, over a fake OpenCode server: the list has the shape OpenCode sends (the version is in
 * the online status, an offline machine has none). State: build1 connected, spare suspended, with a binding that must not show.
 */
const serverFetch = (async (url: string | URL, init?: RequestInit) => {
  const { pathname } = new URL(String(url))
  if (pathname === "/api/experimental/machine" && (init?.method ?? "GET") === "GET")
    return Response.json({
      data: [
        { id: "build1", status: { type: "online", os: "linux", arch: "x64", version: "0.2.2" } },
        { id: "spare", status: { type: "offline" } },
      ],
    })
  return Response.json({ error: "not part of this test" }, { status: 404 })
}) as unknown as typeof fetch
const snapshotDir = join(dir, "snapshot-state")
mkdirSync(snapshotDir, { recursive: true })
writeFileSync(
  join(snapshotDir, "state.json"),
  JSON.stringify({
    version: 1,
    environments: {
      build1: { provider: "ssh-vm", binding: { host: CANARY_BINDING, join: CANARY_JOIN }, phase: "connected" },
      spare: { provider: "ssh-vm", binding: { host: CANARY_BINDING }, phase: "suspended" },
    },
  }),
)
const realManager = createManager({
  config: { providers: {}, environments: {} },
  root: dir,
  workerPath: worker,
  server: { url: "http://apex-fake.test" },
  stateDir: snapshotDir,
  fetch: serverFetch,
  redact,
})
const realSnapshot = () => realManager.snapshot()

const fakeManager = (opts: { gate?: Promise<void>; suspendError?: boolean } = {}) => {
  const calls: { op: string; name: string }[] = []
  const manager = {
    async list() {
      return [{ name: "build1", provider: "ssh-vm", phase: "connected", machine: "online", binding: { host: CANARY_BINDING, join: CANARY_JOIN } }]
    },
    async snapshot() {
      return realSnapshot()
    },
    async up(name: string) {
      calls.push({ op: "up", name })
      if (opts.gate) await opts.gate
      return { name, provider: "ssh-vm", phase: "connected", binding: { host: CANARY_BINDING, join: CANARY_JOIN } }
    },
    async suspend(name: string) {
      calls.push({ op: "suspend", name })
      if (opts.suspendError) throw new MachinesError("step-failed", `the step failed with ${CANARY_PASSWORD} and ${CANARY_JOIN}`)
    },
    async destroy(name: string) {
      calls.push({ op: "destroy", name })
    },
    async updateWorker(name: string) {
      calls.push({ op: "update", name })
      return { machine: name, version: "0.2.2", state: "up-to-date" }
    },
    async invite() {
      throw new Error("invite must not be called by the panel")
    },
  }
  return { manager, calls }
}

const fakeCtx = () => {
  const added: any[] = []
  const ctx = {
    location: { directory: dir },
    skill: { transform: () => Effect.void },
    tool: {
      transform: (fn: (editor: { add: (def: any) => void }) => void) => Effect.sync(() => fn({ add: (def: any) => added.push(def) })),
      reload: () => Effect.void,
    },
    session: { get: () => Effect.succeed({}), hook: () => Effect.void },
  }
  return { ctx, added }
}

// A worker file with a version set in the configuration: no probe runs the file.
const config = { providers: {}, environments: {}, worker: { path: worker, version: "0.2.2" } }
const flagOn = async () => "on" as const
const flagOff = async () => "off" as const

/** Registers the module with a fake manager and runs `during` while it is registered. */
const withModule = async (options: Record<string, unknown>, during: (added: any[]) => Promise<void>) => {
  const { ctx, added } = fakeCtx()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* register(ctx, { config, configDir: dir, bundledWorker: worker, confirmDestroy: true, flag: flagOn, retryMs: [0], redact, version: "0.0.0-test", directory: dir, ...options } as any)
        yield* Effect.promise(() => tick(30))
        yield* Effect.promise(() => during(added))
      }) as Effect.Effect<void, never, never>,
    ),
  )
}

/** Every answer and event serialised: the secrets must appear in none. */
const leaks = (value: unknown): boolean => {
  const text = JSON.stringify(value) ?? ""
  return [CANARY_BINDING, CANARY_JOIN, CANARY_PASSWORD].some((secret) => text.includes(secret))
}

const events: { name: string; data: unknown }[] = []
let clock = 1_000_000
const newIDs: string[] = []
const desk = machinesDesk(dir, { clock: () => clock, newID: () => newIDs.shift() ?? "id-default", emit: (name: string, data: unknown) => void events.push({ name, data }) })
const rpc = createMachinesRpc(desk).handlers
const list = () => rpc["machines.list"]!({})

console.log("1. module off")
{
  const off = createMachinesRpc(machinesDesk(join(dir, "never-registered"), { clock: () => clock })).handlers
  check("not registered: list answers enabled false", JSON.stringify(await off["machines.list"]!({})) === JSON.stringify({ enabled: false }))
  check("not registered: act answers disabled", (await off["machines.act"]!({ name: "build1", action: "up" })).code === "disabled")
  check("not registered: confirm answers disabled", (await off["machines.confirm"]!({ pendingID: "x" })).code === "disabled")
}
await withModule({ flag: flagOff }, async () => {
  check("flag off: list answers enabled false", (await list()).enabled === false)
})
// Off after the module was on: the scope closed, so the port is detached.
check("after the module's scope closed: enabled false again", (await list()).enabled === false)

console.log("2. list: rows without secrets")
await withModule({ manager: () => fakeManager().manager }, async () => {
  const answer = await list()
  check("enabled true, machines listed", answer.enabled === true && Array.isArray(answer.machines) && answer.machines.length === 2, answer)
  const row = answer.machines.find((item: any) => item.name === "build1")
  check("row keeps the snapshot fields and the worker version", row?.provider === "ssh-vm" && row?.phase === "connected" && row?.online === true && row?.workerVersion === "0.2.2", row)
  const offline = answer.machines.find((item: any) => item.name === "spare")
  check("an offline machine has no workerVersion", offline !== undefined && offline.online === false && !("workerVersion" in offline), offline)
  check("no key named binding, join, token or password", answer.machines.every((item: any) => Object.keys(item).every((key) => !/binding|join|token|password/i.test(key))), answer.machines)
  check("no secret value in any answer", !leaks(answer))
  check("confirmDestroy comes with the list", answer.confirmDestroy === true)
})

console.log("3. up returns before the manager's call ends; one operation per machine")
{
  const gate = deferred()
  const fake = fakeManager({ gate: gate.promise })
  await withModule({ manager: () => fake.manager }, async () => {
    const started = await rpc["machines.act"]!({ name: "spare", action: "up" })
    check("act answers at once with ok", started.ok === true && started.action === "up", started)
    await tick()
    check("the list shows the operation as busy", (await list()).machines.find((item: any) => item.name === "spare")?.busy === "up")
    check("a second operation on the same machine: busy", (await rpc["machines.act"]!({ name: "spare", action: "suspend" })).code === "busy")
    check("the manager's up has started", fake.calls.some((call) => call.op === "up" && call.name === "spare"))
    gate.resolve()
    await tick()
    check("when the manager's up ends, busy is gone", (await list()).machines.find((item: any) => item.name === "spare")?.busy === undefined)
    check("the answers of up carry no binding values", !leaks(await list()))
  })
}

console.log("4. input checks")
await withModule({ manager: () => fakeManager().manager }, async () => {
  check("unknown name: not-found", (await rpc["machines.act"]!({ name: "nobody", action: "up" })).code === "not-found")
  check("bad name shape: invalid-name", (await rpc["machines.act"]!({ name: "Bad Name!", action: "up" })).code === "invalid-name")
  check("unknown action: invalid-action", (await rpc["machines.act"]!({ name: "build1", action: "reboot" })).code === "invalid-action")
  check("missing input does not throw", (await rpc["machines.act"]!(undefined)).ok === false)
})

console.log("5. destroy in two steps, with a 2-minute window on a fake clock")
{
  const fake = fakeManager()
  await withModule({ manager: () => fake.manager }, async () => {
    newIDs.push("pending-1")
    const asked = await rpc["machines.act"]!({ name: "spare", action: "destroy" })
    check("act destroy answers a pending id, not a destroy", asked.ok === true && asked.pending?.id === "pending-1" && asked.pending?.provider === "ssh-vm", asked)
    check("the pending expires 2 minutes after the answer", asked.pending?.expiresAt === clock + CONFIRM_TTL_MS, asked.pending)
    await tick()
    check("nothing destroyed yet", !fake.calls.some((call) => call.op === "destroy"))
    const confirmed = await rpc["machines.confirm"]!({ pendingID: "pending-1" })
    check("confirm answers ok", confirmed.ok === true && confirmed.name === "spare", confirmed)
    await tick()
    check("the manager destroyed it once", fake.calls.filter((call) => call.op === "destroy").length === 1)
    check("a reused id is refused", (await rpc["machines.confirm"]!({ pendingID: "pending-1" })).code === "not-confirmed")
    check("an unknown id is refused", (await rpc["machines.confirm"]!({ pendingID: "nope" })).code === "not-confirmed")
  })
}
{
  const fake = fakeManager()
  await withModule({ manager: () => fake.manager }, async () => {
    newIDs.push("pending-2")
    await rpc["machines.act"]!({ name: "spare", action: "destroy" })
    clock += CONFIRM_TTL_MS
    const late = await rpc["machines.confirm"]!({ pendingID: "pending-2" })
    check("at the 2-minute mark the id is expired: not-confirmed", late.code === "not-confirmed", late)
    await tick()
    check("an expired id destroys nothing", !fake.calls.some((call) => call.op === "destroy"))
  })
  clock += 1000
}
{
  const fake = fakeManager()
  await withModule({ manager: () => fake.manager }, async () => {
    newIDs.push("pending-3")
    await rpc["machines.act"]!({ name: "spare", action: "destroy" })
    const cancelled = await rpc["machines.cancel"]!({ pendingID: "pending-3" })
    check("cancel drops the pending id", cancelled.ok === true)
    check("a cancelled id cannot be confirmed", (await rpc["machines.confirm"]!({ pendingID: "pending-3" })).code === "not-confirmed")
    check("cancel of an unknown id: not-confirmed", (await rpc["machines.cancel"]!({ pendingID: "pending-3" })).ok === false)
  })
}

console.log("6. confirmDestroy off: a direct destroy")
{
  const fake = fakeManager()
  await withModule({ manager: () => fake.manager, confirmDestroy: false }, async () => {
    const direct = await rpc["machines.act"]!({ name: "spare", action: "destroy" })
    check("destroy starts at once, no pending", direct.ok === true && direct.pending === undefined, direct)
    await tick()
    check("the manager destroyed it", fake.calls.some((call) => call.op === "destroy" && call.name === "spare"))
  })
}

console.log("7. errors are redacted; events carry no secrets")
events.length = 0
{
  const fake = fakeManager({ suspendError: true })
  await withModule({ manager: () => fake.manager }, async () => {
    await rpc["machines.act"]!({ name: "build1", action: "suspend" })
    await tick()
    const row = (await list()).machines.find((item: any) => item.name === "build1")
    check("the failure becomes lastError", typeof row?.lastError === "string" && row.lastError.includes("failed"), row)
    check("lastError is redacted", !leaks(row) && String(row?.lastError).includes("[redacted]"), row?.lastError)
    const again = await rpc["machines.act"]!({ name: "build1", action: "update" })
    await tick()
    check("the next action clears lastError", again.ok === true && (await list()).machines.find((item: any) => item.name === "build1")?.lastError === undefined)
  })
}
check("events were sent for start, end and failure", events.filter((item) => item.name === "machines.changed").length >= 4, events.map((item) => item.name))
check("every event is machines.changed with a counter only", events.every((item) => item.name === "machines.changed" && JSON.stringify(Object.keys(item.data as object)) === '["revision"]'), events)
check("no event carries a secret", !leaks(events))

console.log("8. the tools tell the windows too")
{
  const fake = fakeManager()
  events.length = 0
  await withModule({ manager: () => fake.manager }, async (added) => {
    const tool = added.find((item) => item.name === "apex_machine_suspend")
    const before = events.length
    await Effect.runPromise(tool.execute({ name: "build1" }, {}) as Effect.Effect<unknown>)
    check("an agent's suspend sends machines.changed", events.length > before && events.at(-1)?.name === "machines.changed")
  })
}

console.log("9. the event contract and the list answer have a schema")
{
  check("machines.changed is declared in UI_RPC_DEFINITION", Object.keys((UI_RPC_DEFINITION as any).events).includes("machines.changed"))
  check("the four methods are declared", ["machines.list", "machines.act", "machines.confirm", "machines.cancel"].every((m) => m in (UI_RPC_DEFINITION as any).methods))
}

rmSync(dir, { recursive: true, force: true })
console.log(`\n${failed === 0 ? "ok" : failed + " failed"}`)
if (failed > 0) process.exit(1)
