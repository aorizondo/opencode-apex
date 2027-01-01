/**
 * Regression: the apex-ui RPC handlers are registered the way OpenCode runs them. OpenCode treats each handler's return
 * value as an Effect, so a handler that returns a Promise dies with `Fiber.runLoop: Not a valid effect: [object Promise]`
 * (HTTP 500). This test calls ui.ts `register` with a fake `ctx.rpc.register` that runs every handler with
 * `Effect.runPromise(handler(input))`, and checks every method of UI_RPC_DEFINITION returns an Effect and resolves.
 * Also: a rejecting handler becomes a fixed reply and logs only the method and the error name.
 * Run: bun test/ui-rpc-register.test.ts
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, JsonSchema, Schema, SchemaRepresentation, Stream } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const ui = await import(`${APEX}/ui.ts`)
const { UI_RPC_DEFINITION } = await import(`${APEX}/rpc-ui.ts`)

const originalError = console.error

/** Stops the daemon this run's handlers started, through its own API (its info file in this run's folder). A handler that was
 *  not awaited may still be starting it, so the info file is waited for a little. */
async function stopOwnDaemon(): Promise<void> {
  const { daemonPaths } = await import(`${APEX}/daemon/shared.ts`)
  const info = daemonPaths().info
  for (let waited = 0; !existsSync(info) && waited < 3000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100))
  if (!existsSync(info)) return
  const { port, token } = JSON.parse(readFileSync(info, "utf8")) as { port: number; token: string }
  await fetch(`http://127.0.0.1:${port}/v1/shutdown`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(3000),
  }).catch(() => undefined)
}
let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    originalError(`  ✗ ${name}`, detail ?? "")
  }
}

const dir = mkdtempSync(join(tmpdir(), "apex-ui-rpc-"))
// A handler that reaches the daemon (ensureDaemon) starts it in this folder, never in the real daemon folder.
process.env.APEX_DAEMON_HOME = join(dir, "daemon")
const originalWarn = console.warn
console.warn = () => undefined
console.error = () => undefined

// A fake plugin context: only what register() touches. rpc.register captures the handlers.
const storage = new Map<string, unknown>()
let captured: Record<string, (input: unknown) => unknown> | null = null
const ctx: any = {
  location: { directory: dir },
  command: { transform: () => Effect.void },
  event: { subscribe: () => Effect.succeed(Stream.empty) },
  storage: {
    get: (key: string) => Effect.sync(() => storage.get(key)),
    set: (key: string, value: unknown) => Effect.sync(() => void storage.set(key, value)),
  },
  session: new Proxy({}, { get: () => () => Effect.never }),
  rpc: {
    register: (_definition: unknown, handlers: Record<string, (input: unknown) => unknown>) =>
      Effect.sync(() => {
        captured = handlers
        return { dispose: Effect.void, events: { emit: () => Effect.void } }
      }),
  },
}

try {
console.log("\n[register]")
const stop = Effect.runPromise(Effect.scoped(Effect.andThen(ui.register(ctx, {}), Effect.never)))
stop.catch(() => undefined)
await new Promise((resolve) => setTimeout(resolve, 200))
check("register captured the apex-ui handlers", captured !== null)

const methods = Object.keys((UI_RPC_DEFINITION as any).methods) as string[]
const handlers = captured as unknown as Record<string, (input: unknown) => unknown>
check("every method of UI_RPC_DEFINITION has a handler", methods.every((m) => typeof handlers?.[m] === "function"), methods.filter((m) => typeof handlers?.[m] !== "function"))

// OpenCode answers `rpc.method_not_found` for a handler that is not declared (2.4.20: no `call.*`, so no call button).
check("every handler is declared in UI_RPC_DEFINITION", Object.keys(handlers ?? {}).every((m) => methods.includes(m)), Object.keys(handlers ?? {}).filter((m) => !methods.includes(m)))
// And every method the windows ask for by name is declared too.
{
  const asked = new Set<string>()
  const guiDir = new URL("../gui/", import.meta.url).pathname
  for (const file of readdirSync(guiDir).filter((f) => f.endsWith(".ts")))
    for (const m of readFileSync(guiDir + file, "utf8").matchAll(/RpcAsync\(\s*RPC_ID,\s*"([a-zA-Z.]+)"/g)) asked.add(m[1]!)
  check("the scan finds the window's calls", asked.has("voice.status") && asked.has("call.status"), [...asked])
  check("every method the Desktop windows call is declared", [...asked].every((m) => methods.includes(m)), [...asked].filter((m) => !methods.includes(m)))
}

// Inputs that make each method answer quickly without a daemon or a session.
const INPUTS: Record<string, unknown> = {
  "settings.get": { scope: "global" },
  "settings.set": { scope: "global", changes: [] },
  "settings.confirm": { pendingID: "none", nonce: "none" },
  "settings.cancel": { pendingID: "none" },
  "settings.migrate": { scope: "project" },
  "callbacks.delete": {},
  "callbacks.create": {},
}

console.log("\n[each method returns an Effect and resolves]")
for (const method of methods) {
  const handler = handlers?.[method]
  if (!handler) continue
  let returned: unknown
  try {
    returned = handler(INPUTS[method] ?? {})
  } catch (error) {
    check(`${method}: calling the handler does not throw`, false, String(error))
    continue
  }
  const isEffect = Effect.isEffect(returned)
  check(`${method}: returns an Effect (not a Promise)`, isEffect && !(returned instanceof Promise))
  if (!isEffect) continue
  // Methods that wait on a live session or the daemon are given a short deadline: they must still be valid Effects.
  const outcome = await Promise.race([
    Effect.runPromise(returned as Effect.Effect<unknown>).then(
      (value) => ({ done: true as const, value }),
      (error) => ({ done: true as const, failed: String(error) }),
    ),
    new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), 3000)),
  ])
  const slow = !outcome.done
  const rejected = outcome.done && "failed" in outcome
  check(`${method}: Effect.runPromise resolves${slow ? " (waits on a session or the daemon: not awaited)" : ""}`, slow || !rejected, outcome)
}

console.log("\n[settings handlers: real replies through Effect.runPromise]")
{
  const run = (method: string, input: unknown) => Effect.runPromise(handlers[method]!(input) as Effect.Effect<any>)
  const schema = await run("settings.schema", {})
  check("settings.schema answers with entries", Array.isArray(schema.entries) && schema.entries.length > 100)
  const get = await run("settings.get", { scope: "global" })
  check("settings.get answers with target and entries", get.target !== undefined && Array.isArray(get.entries))
  const empty = await run("settings.set", { scope: "global", changes: [] })
  check("settings.set answers an error reply, not a defect", empty.code === "empty", empty)
}

console.log("\n[workbench methods: the switch is off by default, so every method answers disabled; presence stays open]")
{
  const run = (method: string, input: unknown) => Effect.runPromise(handlers[method]!(input) as Effect.Effect<any>)
  // Phase 1 methods (W1 usage, W3 plan.gantt, W5 maintenance, V1 voice) and the phase 0 stubs all sit behind
  // `workbench.enabled` (core/workbench-rpc.ts). With the default config each answers the disabled reply.
  const GATED = [
    "usage.summary", "usage.models", "usage.tools", "usage.timeseries", "usage.audit",
    "maint.stuck", "maint.act", "maint.review", "maint.history",
    "voice.status", "voice.speak", "voice.part", "voice.stream", "voice.streamState", "voice.stop", "voice.models",
    "call.status", "call.start", "call.state", "call.mute", "call.keep", "call.stop", "call.toggle",
    "usage.failures",
    "memory.list", "memory.get", "memory.update", "memory.supersede", "memory.restore", "memory.effect", "memory.label",
    "memory.embeddings.status", "memory.embeddings.eval", "memory.embeddings.remove",
    "proposals.list", "proposals.decide", "proposals.revert",
    "learn.list", "learn.decide",
    "plan.gantt",
  ]
  check("every gated workbench method is declared", GATED.every((m) => methods.includes(m)), GATED.filter((m) => !methods.includes(m)))
  for (const method of GATED) {
    const reply = await run(method, {})
    check(`${method}: disabled while workbench.enabled is off`, reply.code === "disabled" && typeof reply.error === "string", reply)
  }
  const status = await run("workbench.status", {})
  check("workbench.status is declared and answers enabled: false by default", methods.includes("workbench.status") && status.enabled === false, status)
  // Presence (core/ui-presence.ts): answers a fixed reply for input that parses; not gated.
  const presence = await run("ui.presence", {})
  check("ui.presence is not gated", presence?.code !== "disabled", presence)
  const hello = await run("typed.attest", { instance: "window-1" })
  const typed = await run("typed.attest", { instance: "window-1", sessionID: "ses_1", length: 4, hash: "ab" })
  await run("ui.presence", { client: "web", instance: "window-1", sessionID: "ses_1", focused: true, activeAt: 1 })
  const known = await run("typed.attest", { instance: "window-1", sessionID: "ses_1", length: 4, hash: "ab" })
  check("typed.attest: not gated, and only a window that reports its presence vouches for a message", hello.status === "ok" && typed.error === "unknown window" && known.status === "waiting", [hello, typed, known])
}

console.log("\n[cred.pending: declared with directory required, answers the open requests of a directory]")
{
  const run = (method: string, input: unknown) => Effect.runPromise(handlers[method]!(input) as Effect.Effect<any>)
  const declared = (UI_RPC_DEFINITION as any).methods["cred.pending"]
  check("cred.pending is declared with directory required", methods.includes("cred.pending") && declared?.input?.required?.includes("directory") === true, declared)
  const none = await run("cred.pending", { directory: dir })
  check("cred.pending answers requests: [] when nothing is open", Array.isArray(none.requests) && none.requests.length === 0, none)
  const bare = await run("cred.pending", {})
  check("cred.pending without a directory answers requests: []", Array.isArray(bare.requests) && bare.requests.length === 0, bare)
}

console.log("\n[cred.claim and cred.release: optional instance (the presence instance of the claimant)]")
{
  const claim = (UI_RPC_DEFINITION as any).methods["cred.claim"]
  const release = (UI_RPC_DEFINITION as any).methods["cred.release"]
  check("cred.claim declares instance as an optional string", claim?.input?.properties?.instance?.type === "string" && !claim?.input?.required?.includes("instance"), claim)
  check("cred.release declares instance as an optional string", release?.input?.properties?.instance?.type === "string" && !release?.input?.required?.includes("instance"), release)
  check("cred.release still requires requestID and token", JSON.stringify(release?.input?.required) === JSON.stringify(["requestID", "token"]), release?.input?.required)
}

console.log("\n[no schema uses `pattern`: OpenCode's RPC validator refuses it (rpc.invalid_input), so every call would fail]")
{
  const text = JSON.stringify(UI_RPC_DEFINITION)
  check("no `pattern` keyword in any apex-ui schema", !text.includes('"pattern"'), text.match(/"pattern":"[^"]*"/g))
}

console.log("\n[a rejecting handler becomes a fixed reply]")
{
  const logged: string[] = []
  const wrapped = ui.effectHandlers(
    {
      "settings.get": async () => {
        throw Object.assign(new Error("secret-token-abc123 in /home/x/opencode.json"), { name: "BoomError" })
      },
      "settings.set": () => {
        throw new TypeError("sync throw with secret-token-abc123")
      },
    },
    (line: string) => logged.push(line),
  )
  const reply = (await Effect.runPromise(wrapped["settings.get"]!({ scope: "global", secret: "secret-token-abc123" }))) as Record<string, unknown>
  check("rejection becomes { code: internal, message: settings call failed }", reply.code === "internal" && reply.message === "settings call failed" && reply.error === "settings call failed", reply)
  check("a synchronous throw is caught too", ((await Effect.runPromise(wrapped["settings.set"]!({}))) as any).code === "internal")
  check("the log has the method and the error name only", logged.length === 2 && logged[0] === "[apex.ui] settings.get failed (BoomError)" && logged[1] === "[apex.ui] settings.set failed (TypeError)", logged)
  check("neither the reply nor the log carries the message or the input", !JSON.stringify([reply, logged]).includes("secret-token-abc123") && !JSON.stringify([reply, logged]).includes("/home/x"))
}

console.log("\n[machines.config.stage: a pending reply with warnings goes through the registered surface unchanged]")
{
  const { createMachinesConfigRpc } = await import(`${APEX}/core/machines-config-rpc.ts`)
  const { MachinesDesk } = await import(`${APEX}/core/machines-rpc.ts`)
  const desk = new MachinesDesk({})
  desk.attach({ ready: () => true, snapshot: async () => [], run: async () => undefined, confirmDestroy: true, redact: (text: string) => text, busy: () => false, recorded: () => [] } as any)
  const pending = { status: "pending", accepted: [], applies: "reload", pending: { pendingID: "pid-1", nonce: "nonce-1", expiresAt: 1, changes: [] } }
  const rpc = createMachinesConfigRpc({
    desk,
    settings: { set: async () => pending } as any,
    cred: { list: () => [] },
    directory: dir,
    source: { global: async () => ({ machines: { providers: {}, environments: {} } }), personal: async () => ({}) },
  })
  // The same wrapper ui.ts puts around every machines handler, then the output schema as OpenCode's RPC decodes it (rpc.ts encode).
  const answered = (await Effect.runPromise((ui.effectHandlers(rpc.handlers) as any)["machines.config.stage"]({ op: "credMachines.put", name: "m1", value: "*" }))) as Record<string, unknown>
  const outputSchema = (UI_RPC_DEFINITION as any).methods["machines.config.stage"].output
  const codec = Schema.make(SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(outputSchema)).ast) as any
  const decode = (value: unknown) => Schema.decodeUnknownSync(codec)(value) as Record<string, any>
  const decoded = decode(answered)
  check("the warnings come back unchanged", JSON.stringify(answered.warnings) === JSON.stringify([{ code: "store-locked" }, { code: "wildcard", subject: "m1" }, { code: "unknown-machine", subject: "m1" }]), answered.warnings)
  check("the output schema keeps the warnings", JSON.stringify(decoded.warnings) === JSON.stringify(answered.warnings), decoded.warnings)
  check("the output schema keeps the pending card", decoded.pending?.pendingID === "pid-1" && decoded.pending?.nonce === "nonce-1", decoded)
  // Run-time enforcement: an unlisted code is refused by the output schema (rpc.invalid_output), a listed one passes.
  let refused = false
  try { decode({ code: "not-a-code" }) } catch { refused = true }
  check("an unlisted code is refused by the output schema", refused)
  check("a listed code passes the output schema", decode({ code: "in-use" }).code === "in-use")
}

} finally {
  await stopOwnDaemon()
}
console.warn = originalWarn
console.error = originalError
rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed > 0 ? 1 : 0)
