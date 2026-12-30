/**
 * The machines panel's RPC (core/machines-rpc.ts) over the real machines.ts registration with a fake manager: the module
 * off answers enabled:false; the list and the answers never carry a binding value, a join string or a password; an
 * operation returns before the manager's call ends; one operation per machine; destroy is two steps with a 2-minute
 * expiry on a fake clock; errors are redacted; the event is sent without secrets.
 * Run: bun test/machines-rpc.test.ts
 */
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { register, MACHINE_WORKER } = await import(`${APEX}/machines.ts`)
const { machinesDesk, createMachinesRpc, CONFIRM_TTL_MS } = await import(`${APEX}/core/machines-rpc.ts`)
const { MachinesError, createManager } = await import(`${APEX}/machines/manager/index.ts`)
const { UI_RPC_DEFINITION, MACHINES_ACT_CODES, MACHINES_ACTIONS } = await import(`${APEX}/rpc-ui.ts`)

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

console.log("10. machines.act options, on a fake manager with a configured machine")
const exampleBlock = JSON.parse(readFileSync(join(APEX, "machines", "example.json"), "utf8"))
const TOKEN = "CANARY-TOKEN-5d1e"
const PUBLIC_PASSWORD = "CANARY-USERINFO-8a2f"
const secrets = [CANARY_BINDING, CANARY_JOIN, CANARY_PASSWORD, TOKEN, PUBLIC_PASSWORD]
const redactAll = (text: string) => secrets.reduce((out, secret) => out.split(secret).join("[redacted]"), text)
const leaksAll = (value: unknown) => {
  const text = JSON.stringify(value) ?? ""
  return secrets.some((secret) => text.includes(secret))
}

type Seed = { name: string; provider: string; phase: string; online: boolean }
const richRows = (): Seed[] => [
  { name: "build1", provider: "ssh-vm", phase: "connected", online: true },
  { name: "fail1", provider: "ssh-vm", phase: "connected", online: true },
  { name: "spare", provider: "ssh-vm", phase: "suspended", online: false },
  { name: "fresh", provider: "cloud-api", phase: "configured", online: false },
]
/** A manager over fixed rows: counts its running calls (busy), records every call, and fails on the names asked to. */
const richManager = (opts: { rows?: Seed[]; refuse?: string[]; upGate?: Promise<void>; updateGate?: Promise<void>; suspendGate?: Promise<void>; upError?: boolean; listError?: boolean } = {}) => {
  const calls: { op: string; name: string; options?: any }[] = []
  const rows = opts.rows ?? richRows()
  let running = 0
  const during = async <T>(work: () => Promise<T>): Promise<T> => {
    running += 1
    try {
      return await work()
    } finally {
      running -= 1
    }
  }
  const manager = {
    async list() {
      if (opts.listError) throw new MachinesError("state", `cannot read the state of ${CANARY_JOIN}`)
      return rows.map((row) => ({ name: row.name, provider: row.provider, phase: row.phase, machine: row.online ? "online" : "absent", binding: { host: CANARY_BINDING }, bindingKeys: ["host"] }))
    },
    async snapshot() {
      return rows.map((row) => ({ name: row.name, provider: row.provider, phase: row.phase, online: row.online, bindingKeys: ["host"] }))
    },
    async up(name: string, options: any = {}) {
      calls.push({ op: "up", name, options })
      return during(async () => {
        if (opts.upGate) await opts.upGate
        if (opts.upError) throw new MachinesError("step-failed", `step failed with ${CANARY_JOIN} and ${TOKEN}`)
        return { name, provider: options.provider ?? rows.find((row) => row.name === name)?.provider, phase: "connected", binding: { host: CANARY_BINDING } }
      })
    },
    async suspend(name: string) {
      calls.push({ op: "suspend", name })
      await during(async () => {
        if (opts.suspendGate) await opts.suspendGate
      })
    },
    async destroy(name: string) {
      calls.push({ op: "destroy", name })
      await during(async () => undefined)
    },
    async updateWorker(name: string, options: any = {}) {
      calls.push({ op: "update", name, options })
      return during(async () => {
        if (opts.updateGate) await opts.updateGate
        if (opts.refuse?.includes(name)) throw new MachinesError("refused", `${name} refused the update: token ${TOKEN}`)
        return { machine: name, version: options.version ?? "0.2.2", state: "downloading" }
      })
    },
    busy: () => running > 0,
    recorded: () => rows.filter((row) => row.phase !== "configured").map((row) => row.name),
    async invite() {
      throw new Error("invite must not be called by the panel")
    },
  }
  return { manager, calls }
}

/** A door as the module calls it: records each call; its answers carry the token and a userinfo, which must not leave. */
const fakeDoorPort = (opts: { lastError?: string; statusError?: string; startError?: string } = {}) => {
  const calls: string[] = []
  // The view carries a token and a join string on purpose: no reply may show them.
  const view = (state: string, lastError: string | null) => ({ state, port: 4123, route: null, publicUrl: `https://user:${PUBLIC_PASSWORD}@door.example.test:8443/path?token=${TOKEN}`, restarts: 2, lastError, token: TOKEN, join: CANARY_JOIN })
  return {
    calls,
    port: {
      async status() {
        calls.push("status")
        if (opts.statusError) throw new Error(opts.statusError)
        return view("running", opts.lastError ?? null)
      },
      async ensure() {
        calls.push("ensure")
        return view("running", null)
      },
      async start() {
        calls.push("start")
        if (opts.startError) throw new Error(opts.startError)
        return view("running", null)
      },
      async stop() {
        calls.push("stop")
        return view("stopped", null)
      },
      async rotate() {
        calls.push("rotate")
        return view("running", null)
      },
    },
  }
}

const withRich = async (options: Record<string, unknown>, body: (added: any[]) => Promise<void>) => {
  const { ctx, added } = fakeCtx()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* register(ctx, { config: { ...exampleBlock, worker: { path: worker, version: "0.2.2" } }, configDir: dir, bundledWorker: worker, confirmDestroy: true, flag: flagOn, retryMs: [0], redact: redactAll, version: "0.0.0-test", directory: dir, ...options } as any)
        yield* Effect.promise(() => tick(30))
        yield* Effect.promise(() => body(added))
      }) as Effect.Effect<void, never, never>,
    ),
  )
}
const act = (input: Record<string, unknown>) => rpc["machines.act"]!(input)
const rowOf = async (name: string) => (await list()).machines.find((item: any) => item.name === name)

{
  const rich = richManager()
  await withRich({ manager: () => rich.manager }, async () => {
    const provided = await act({ name: "fresh", action: "up", provider: "cloud-api" })
    await tick()
    check("up of a configured machine with a provider: ok, the manager gets the provider", provided.ok === true && rich.calls.some((call) => call.op === "up" && call.name === "fresh" && call.options.provider === "cloud-api"), provided)
    check("provider on an existing machine: provider-on-existing", (await act({ name: "spare", action: "up", provider: "ssh-vm" })).code === "provider-on-existing")
    check("unknown provider on a configured machine: unknown-provider", (await act({ name: "fresh", action: "up", provider: "nope" })).code === "unknown-provider")
    check("provider on suspend: bad-option", (await act({ name: "spare", action: "suspend", provider: "ssh-vm" })).code === "bad-option")
    check("provider not a string: bad-option", (await act({ name: "fresh", action: "up", provider: 3 })).code === "bad-option")

    const rejoined = await act({ name: "spare", action: "up", rejoin: true })
    await tick()
    check("rejoin of an existing machine: ok, the manager gets rejoin", rejoined.ok === true && rich.calls.some((call) => call.op === "up" && call.name === "spare" && call.options.rejoin === true))
    check("rejoin on a configured machine: bad-option", (await act({ name: "fresh", action: "up", rejoin: true })).code === "bad-option")
    check("rejoin on suspend: bad-option", (await act({ name: "spare", action: "suspend", rejoin: true })).code === "bad-option")
    check("rejoin not a boolean: bad-option", (await act({ name: "spare", action: "up", rejoin: "yes" })).code === "bad-option")

    const moved = await act({ name: "build1", action: "update", version: "0.3.0" })
    await tick()
    check("update with a version: ok, the manager gets it", moved.ok === true && rich.calls.some((call) => call.op === "update" && call.name === "build1" && call.options.version === "0.3.0"))
    check("the version of the outcome is the one reached", (await rowOf("build1"))?.lastOutcome?.version === "0.3.0", await rowOf("build1"))
    check("version with two numbers: invalid-version", (await act({ name: "build1", action: "update", version: "0.3" })).code === "invalid-version")
    check("empty version: invalid-version", (await act({ name: "build1", action: "update", version: "" })).code === "invalid-version")
    check("version on up: bad-option", (await act({ name: "spare", action: "up", version: "0.3.0" })).code === "bad-option")

    const forced = await act({ name: "build1", action: "update", force: true })
    await tick()
    check("force on update: ok, the manager gets mode force", forced.ok === true && rich.calls.some((call) => call.op === "update" && call.options.mode === "force"))
    check("force on suspend: bad-option", (await act({ name: "spare", action: "suspend", force: true })).code === "bad-option")
    check("force not a boolean: bad-option", (await act({ name: "build1", action: "update", force: "yes" })).code === "bad-option")

    const plain = await act({ name: "spare", action: "suspend" })
    await tick()
    check("no options: suspend starts as before", plain.ok === true && rich.calls.some((call) => call.op === "suspend" && call.name === "spare"))
    check("suspend of a configured machine: not-created, as before", (await act({ name: "fresh", action: "suspend" })).code === "not-created")
    check("the answers carry no secret", !leaksAll([provided, rejoined, moved, forced, plain]))
  })
}

console.log("11. machines.updateAll: online, offline and failing machines")
{
  const rich = richManager({ refuse: ["fail1"] })
  await withRich({ manager: () => rich.manager }, async () => {
    const all = await rpc["machines.updateAll"]!({})
    check("mixed update: ok false, build1 started", all.ok === false && JSON.stringify(all.started) === '["build1"]', all)
    check("the refused machine is skipped with its code", all.skipped?.some((item: any) => item.name === "fail1" && item.code === "refused"), all)
    check("the offline machine is skipped as offline", all.skipped?.some((item: any) => item.name === "spare" && item.code === "offline"), all)
    check("a configured machine is not listed", !JSON.stringify(all).includes("fresh"), all)
    check("the update-all answer has no secret", !leaksAll(all), all)
    const build = await rowOf("build1")
    const failed = await rowOf("fail1")
    check("each outcome lands in its row: ok for build1", build?.lastOutcome?.state === "ok" && build?.lastOutcome?.action === "update", build)
    check("each outcome lands in its row: failed for fail1", failed?.lastOutcome?.state === "failed", failed)
    check("the refused machine's error is kept, redacted", typeof failed?.lastError === "string" && failed.lastError.includes("[redacted]") && !leaksAll(failed), failed)
    check("the version goes to the manager", (await rpc["machines.updateAll"]!({ version: "0.4.0", force: true })).ok === false && rich.calls.some((call) => call.op === "update" && call.options.version === "0.4.0" && call.options.mode === "force"))
    check("an invalid version: invalid-version, nothing sent", (await rpc["machines.updateAll"]!({ version: "x" })).code === "invalid-version")
    check("a non-boolean force: bad-option", (await rpc["machines.updateAll"]!({ force: "yes" })).code === "bad-option")
  })
}
{
  const rich = richManager({ rows: [{ name: "spare", provider: "ssh-vm", phase: "suspended", online: false }] })
  await withRich({ manager: () => rich.manager }, async () => {
    check("nothing online: none-online", (await rpc["machines.updateAll"]!({})).code === "none-online")
  })
}
{
  const gate = deferred()
  const rich = richManager({ rows: [{ name: "build1", provider: "ssh-vm", phase: "connected", online: true }], updateGate: gate.promise })
  await withRich({ manager: () => rich.manager }, async () => {
    await act({ name: "build1", action: "update" })
    await tick()
    const all = await rpc["machines.updateAll"]!({})
    check("a machine that is busy is skipped as busy", all.skipped?.some((item: any) => item.name === "build1" && item.code === "busy"), all)
    gate.resolve()
    await tick(20)
  })
}

{
  const rich = richManager({ listError: true })
  await withRich({ manager: () => rich.manager }, async () => {
    const failed = await rpc["machines.updateAll"]!({})
    check("updateAll when listing fails: unavailable, with the error redacted", failed.ok === false && failed.code === "unavailable" && typeof failed.error === "string" && !leaksAll(failed), failed)
  })
}

{
  // The door's reply is a whitelist: only these fields, whatever the door's view holds.
  const door = fakeDoorPort()
  await withRich({ manager: () => richManager().manager, door: door.port, config: { ...exampleBlock, worker: { path: worker, version: "0.2.2" }, door: { enabled: true } } }, async () => {
    const replies = [await rpc["machines.door"]!({ action: "status" }), await rpc["machines.door"]!({ action: "start" }), await rpc["machines.door"]!({ action: "stop" })]
    const allowed = ["ok", "enabled", "state", "port", "publicUrl", "restarts", "lastError", "open", "fixed", "code", "error"]
    check("door replies carry only the whitelisted fields", replies.every((reply) => Object.keys(reply).every((key) => allowed.includes(key))), replies.map((reply) => Object.keys(reply)))
    check("no token and no join string in the status, start and stop replies", !leaksAll(replies) && !JSON.stringify(replies).includes("token"), replies)
  })
}

console.log("10b. machines.act: wrong option types are refused for every action, and nothing runs")
{
  const rich = richManager()
  await withRich({ manager: () => rich.manager }, async () => {
    const wrong = [{ provider: 5 }, { rejoin: "yes" }, { version: {} }, { force: "true" }]
    const before = rich.calls.length
    const codes: unknown[] = []
    for (const action of MACHINES_ACTIONS) for (const bad of wrong) codes.push((await act({ name: "build1", action, ...bad })).code)
    check("every refusal carries a code from the closed set", codes.every((code) => (MACHINES_ACT_CODES as readonly unknown[]).includes(code)), codes)
    check("nothing runs: the manager saw no call", rich.calls.length === before, rich.calls)
    check("no machine is left busy by a refused request", (await list()).machines.every((row: any) => row.busy === undefined))
  })
}

console.log("11b. through the port: busy and recorded, and an agent tool's operation")
{
  const gate = deferred()
  const rich = richManager({ suspendGate: gate.promise })
  await withRich({ manager: () => rich.manager }, async (added) => {
    const port = desk.attached()!
    const before = port.recorded?.() ?? []
    await port.snapshot()
    check("port.recorded() after snapshot() names the machines in state, not the configured one", (port.recorded?.() ?? []).includes("spare") && !(port.recorded?.() ?? []).includes("fresh"), { before, after: port.recorded?.() })
    check("port.busy() false before any operation", port.busy?.() === false)
    const tool = added.find((item) => item.name === "apex_machine_suspend")
    const running = Effect.runPromise(tool.execute({ name: "spare" }, {}) as Effect.Effect<unknown>)
    await tick()
    check("port.busy() true while an agent tool's suspend runs", port.busy?.() === true)
    check("the row shows the agent's operation as busy", (await rowOf("spare"))?.busy === "suspend", await rowOf("spare"))
    gate.resolve()
    await running
    await tick()
    check("port.busy() false after the agent tool's suspend", port.busy?.() === false)
    check("the agent's suspend lands in lastOutcome", (await rowOf("spare"))?.lastOutcome?.action === "suspend" && (await rowOf("spare"))?.lastOutcome?.state === "ok", await rowOf("spare"))
  })
}

console.log("12. providers, receives, the door, busy and the canary")
{
  const off = createMachinesRpc(machinesDesk(join(dir, "never-registered-2"), { clock: () => clock })).handlers
  check("module off: updateAll answers disabled", (await off["machines.updateAll"]!({})).code === "disabled")
  check("module off: door answers disabled", (await off["machines.door"]!({ action: "status" })).code === "disabled")
}
{
  const rich = richManager()
  await withRich({ manager: () => rich.manager, receives: () => ({ build1: ["GH_TOKEN"], spare: "*" }) }, async () => {
    const answer = await list()
    check("list carries the configured providers", JSON.stringify(answer.providers) === '["ssh-vm","cloud-api"]', answer.providers)
    check("a machine's receives: its variable names", JSON.stringify((await rowOf("build1"))?.receives) === '["GH_TOKEN"]', await rowOf("build1"))
    check("a machine allowed every variable: [\"*\"]", JSON.stringify((await rowOf("spare"))?.receives) === '["*"]')
    check("a machine with no allowance: no receives", JSON.stringify((await rowOf("fail1"))?.receives) === "[]", await rowOf("fail1"))
  })
}
{
  const door = fakeDoorPort({ lastError: `start failed with token ${TOKEN}` })
  await withRich({ manager: () => richManager().manager, door: door.port, config: { ...exampleBlock, worker: { path: worker, version: "0.2.2" }, door: { enabled: true } } }, async () => {
    const status = await rpc["machines.door"]!({ action: "status" })
    check("door status: ok, enabled, state, port, restarts, fixed", status.ok === true && status.enabled === true && status.state === "running" && status.port === 4123 && status.restarts === 2 && status.fixed === "names", status)
    check("door address: the origin only (no userinfo, path or query)", status.publicUrl === "https://door.example.test:8443", status.publicUrl)
    check("door last error: redacted", typeof status.lastError === "string" && status.lastError.includes("[redacted]") && !leaksAll(status), status)
    const start = await rpc["machines.door"]!({ action: "start" })
    check("door start: ok", start.ok === true && door.calls.includes("start"), start)
    const stop = await rpc["machines.door"]!({ action: "stop" })
    check("door stop: ok, state stopped", stop.ok === true && stop.state === "stopped", stop)
    check("door: an action out of the set is bad-option", (await rpc["machines.door"]!({ action: "rotate" })).code === "bad-option")
    check("door: no token or secret in the answers", !leaksAll([status, start, stop]))
  })
}
{
  const offDoor = fakeDoorPort()
  await withRich({ manager: () => richManager().manager, door: offDoor.port, config: { ...exampleBlock, worker: { path: worker, version: "0.2.2" }, door: { enabled: false } } }, async () => {
    const status = await rpc["machines.door"]!({ action: "status" })
    check("door off: status answers door-off, enabled false", status.ok === false && status.enabled === false && status.state === "stopped" && status.code === "door-off", status)
    check("door off: a status read makes no call to the door client (no file read, no HTTP)", offDoor.calls.length === 0, offDoor.calls)
    check("door off: start is door-off", (await rpc["machines.door"]!({ action: "start" })).code === "door-off")
  })
}
{
  const { server: _unused, ...noServer } = exampleBlock
  await withRich({ manager: () => richManager().manager, door: fakeDoorPort().port, config: { ...noServer, worker: { path: worker, version: "0.2.2" }, door: { enabled: true } } }, async () => {
    check("door start with no server address: no-server", (await rpc["machines.door"]!({ action: "start" })).code === "no-server")
  })
}
{
  const { DoorClientError, credentialsDoorStore } = await import(`${APEX}/core/machines-door-client.ts`)
  const lockedError = await credentialsDoorStore(null).read().catch((cause: unknown) => cause)
  check("the client's store error carries the code locked", lockedError instanceof DoorClientError && lockedError.code === "locked", lockedError)
  const reworded = { ...fakeDoorPort().port, async start() { throw new DoorClientError("a text that no longer says the word", "locked") } }
  await withRich({ manager: () => richManager().manager, door: reworded, config: { ...exampleBlock, worker: { path: worker, version: "0.2.2" }, door: { enabled: true } } }, async () => {
    check("door start with the store locked: locked, by the code not the text", (await rpc["machines.door"]!({ action: "start" })).code === "locked")
  })
  const other = { ...fakeDoorPort().port, async start() { throw new DoorClientError("some other door error", "other") } }
  await withRich({ manager: () => richManager().manager, door: other, config: { ...exampleBlock, worker: { path: worker, version: "0.2.2" }, door: { enabled: true } } }, async () => {
    check("another door error: daemon", (await rpc["machines.door"]!({ action: "start" })).code === "daemon")
  })
  await withRich({ manager: () => richManager().manager, door: fakeDoorPort({ statusError: "apex daemon unreachable; the door lives in the apex daemon" }).port, config: { ...exampleBlock, worker: { path: worker, version: "0.2.2" }, door: { enabled: true } } }, async () => {
    const down = await rpc["machines.door"]!({ action: "status" })
    check("door status with the daemon down: daemon", down.code === "daemon" && down.ok === false, down)
  })
}
{
  const gate = deferred()
  const rich = richManager({ upGate: gate.promise })
  await withRich({ manager: () => rich.manager }, async () => {
    const pending = await act({ name: "fresh", action: "up" })
    await tick()
    check("the row shows the operation as busy while the manager runs it", pending.ok === true && (await rowOf("fresh"))?.busy === "up", await rowOf("fresh"))
    gate.resolve()
    await tick()
    check("when the manager's up ends, busy is gone", (await rowOf("fresh"))?.busy === undefined)
  })
}
{
  const leaking = richManager({ upError: true, refuse: ["fail1"] })
  await withRich({ manager: () => leaking.manager, door: fakeDoorPort({ lastError: `token ${TOKEN}`, startError: `join ${CANARY_JOIN} token ${TOKEN}` }).port, config: { ...exampleBlock, worker: { path: worker, version: "0.2.2" }, door: { enabled: true } } }, async () => {
    const answers: unknown[] = [await list()]
    answers.push(await act({ name: "build1", action: "up" }))
    await tick()
    answers.push(await list())
    answers.push(await rpc["machines.updateAll"]!({}))
    answers.push(await rpc["machines.door"]!({ action: "status" }))
    answers.push(await rpc["machines.door"]!({ action: "start" }))
    answers.push(await list())
    check("the canary detector sees a planted secret", leaksAll({ planted: TOKEN }))
    check("no reply of list, act, updateAll or door carries a secret", !leaksAll(answers), answers)
  })
}


console.log("the last outcome of a machine lives while the server does: other operations, config reads and repeated lists keep it")
{
  const rich = richManager()
  await withRich({ manager: () => rich.manager }, async () => {
    await act({ name: "build1", action: "update", version: "0.3.0" })
    await tick()
    check("build1 has its outcome after the update", (await rowOf("build1"))?.lastOutcome?.version === "0.3.0", await rowOf("build1"))
    await act({ name: "spare", action: "suspend" })
    await tick()
    check("an operation on spare keeps build1's outcome", (await rowOf("build1"))?.lastOutcome?.version === "0.3.0", await rowOf("build1"))
    await list()
    await list()
    check("repeated lists keep build1's outcome", (await rowOf("build1"))?.lastOutcome?.version === "0.3.0", await rowOf("build1"))
    check("spare's outcome is its own suspend", (await rowOf("spare"))?.lastOutcome?.action === "suspend", await rowOf("spare"))
    const slash = createMachinesRpc(machinesDesk(dir + "/")).handlers
    const viaSlash = await slash["machines.list"]!({})
    check("a list from the trailing-slash form of the directory carries it", viaSlash.machines.find((item: any) => item.name === "build1")?.lastOutcome?.version === "0.3.0")
    await act({ name: "build1", action: "update", version: "0.4.0" })
    await tick()
    check("a newer update on build1 replaces the outcome", (await rowOf("build1"))?.lastOutcome?.version === "0.4.0", await rowOf("build1"))
  })
}

rmSync(dir, { recursive: true, force: true })
console.log(`\n${failed === 0 ? "ok" : failed + " failed"}`)
if (failed > 0) process.exit(1)
