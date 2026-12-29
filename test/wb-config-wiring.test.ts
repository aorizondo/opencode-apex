/**
 * The workbench switch and settings come from each plugin instance's loaded config (index.ts builds one view per
 * load and passes it to ui.ts, maintenance.ts and the recording setters), never from a process-global config.
 * (a) a config with workbench.enabled true turns the gate on through ui.ts, false keeps it off; (b) two instances with
 * different configs do not affect each other; (c) the stuck watcher tick and the daemon rollup timer follow the switch.
 * Fakes only: a fake plugin context, temp config files, the real ui.ts register, maintenance.ts and daemon/usage.ts.
 * Run: sh /tmp/opencode/build/t.sh test/wb-config-wiring.test.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Stream } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const ui = await import(`${APEX}/ui.ts`)
const CONFIG = await import(`${APEX}/core/config.ts`)
const GATE = await import(`${APEX}/core/workbench-gate.ts`)
const MAINT = await import(`${APEX}/maintenance.ts`)
const STUCK = await import(`${APEX}/core/stuck-rules.ts`)
const USAGE = await import(`${APEX}/daemon/usage.ts`)

const originalError = console.error
const originalWarn = console.warn
console.warn = () => undefined
console.error = () => undefined

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    originalError(`  ✓ ${name}`)
  } else {
    failed++
    originalError(`  ✗ ${name}`, detail ?? "")
  }
}

const root = mkdtempSync(join(tmpdir(), "wb-config-wiring-"))
let counter = 0

/** A config loaded the way index.ts loads it: a file through loadConfig (schema defaults for every missing key). */
async function loadedConfig(json: Record<string, unknown>) {
  const path = join(root, `config-${++counter}.jsonc`)
  writeFileSync(path, JSON.stringify(json))
  return CONFIG.loadConfig(path)
}

/** A fake plugin context: ui.register captures the apex-ui handlers it registers on this context. */
function fakeCtx(directory: string) {
  const captured: { handlers?: Record<string, (input: unknown) => unknown> } = {}
  const ctx: any = {
    location: { directory },
    command: { transform: () => Effect.void },
    event: { subscribe: () => Effect.succeed(Stream.empty) },
    storage: {
      get: () => Effect.sync(() => undefined),
      set: () => Effect.sync(() => undefined),
    },
    session: new Proxy({}, { get: () => () => Effect.never }),
    rpc: {
      register: (_definition: unknown, handlers: Record<string, (input: unknown) => unknown>) =>
        Effect.sync(() => {
          captured.handlers = handlers
          return { dispose: Effect.void, events: { emit: () => Effect.void } }
        }),
    },
  }
  return { ctx, captured }
}

/** Registers ui.ts with one instance's view (what index.ts passes) and returns that instance's handlers. */
async function startUi(config: unknown, name: string) {
  const directory = join(root, name)
  const { ctx, captured } = fakeCtx(directory)
  const instance = GATE.workbenchInstance(config as never)
  Effect.runPromise(Effect.scoped(Effect.andThen(ui.register(ctx, {}, undefined, undefined, instance), Effect.never))).catch(() => undefined)
  await new Promise((resolve) => setTimeout(resolve, 200))
  if (!captured.handlers) throw new Error(`ui.register did not register handlers for ${name}`)
  return captured.handlers
}

/** Runs one registered handler the way OpenCode does (its return value is an Effect). */
const call = (handlers: Record<string, (input: unknown) => unknown>, method: string, input: unknown): Promise<unknown> =>
  Effect.runPromise(handlers[method]!(input) as Effect.Effect<unknown>)

const isDisabled = (reply: unknown) => (reply as { code?: unknown })?.code === "disabled"

// --- (a) The switch through ui.ts ---------------------------------------------------------

console.log("\n[a] workbench.enabled through ui.ts")
{
  const on = await startUi(await loadedConfig({ workbench: { enabled: true } }), "a-on")
  const onStatus = (await call(on, "workbench.status", {})) as { enabled: boolean }
  check("workbench.enabled: true turns the gate on", onStatus.enabled === true, onStatus)

  const off = await startUi(await loadedConfig({ workbench: { enabled: false } }), "a-off")
  const offStatus = (await call(off, "workbench.status", {})) as { enabled: boolean }
  check("workbench.enabled: false keeps the gate off", offStatus.enabled === false, offStatus)
  check("while off, a gated method answers the disabled reply", isDisabled(await call(off, "voice.status", {})))

  const defaults = await startUi(await loadedConfig({}), "a-default")
  check("no workbench block: on by default (2.5.0-beta.1; it was off)", ((await call(defaults, "workbench.status", {})) as { enabled: boolean }).enabled === true)
}

// --- (b) Two instances, different configs --------------------------------------------------

console.log("\n[b] two instances do not affect each other")
{
  const aConfig = await loadedConfig({ workbench: { enabled: true }, voice: { enabled: true } })
  const bConfig = await loadedConfig({ workbench: { enabled: false }, voice: { enabled: false } })
  const a = await startUi(aConfig, "b-a")
  const b = await startUi(bConfig, "b-b")

  check("instance A reports the switch on after B loaded", ((await call(a, "workbench.status", {})) as { enabled: boolean }).enabled === true)
  check("instance B reports the switch off", ((await call(b, "workbench.status", {})) as { enabled: boolean }).enabled === false)
  check("instance B's gated methods answer disabled", isDisabled(await call(b, "voice.status", {})) && isDisabled(await call(b, "usage.summary", { days: 1 })))
  const aVoice = (await call(a, "voice.status", {})) as { enabled?: boolean }
  check("instance A keeps its own voice settings (enabled)", aVoice.enabled === true, aVoice)
  check("the views carry each instance's own config", GATE.workbenchInstance(aConfig).config().voice.enabled === true && GATE.workbenchInstance(bConfig).config().voice.enabled === false)
  check("each view reads its own switch", GATE.workbenchInstance(bConfig).enabled() === false && GATE.workbenchInstance(aConfig).enabled() === true)
}

// --- (c) The stuck watcher tick and the daemon rollup follow the switch --------------------

console.log("\n[c] the stuck watcher tick follows the switch and the mode")
{
  let listed = 0
  let enabled = false
  let mode: "shadow" | "off" = "shadow"
  const ledgerDir = join(root, "ledger")
  const watcher = MAINT.createWatcher({
    options: STUCK.resolveOptions({ mode: "shadow" }),
    live: () => ({ enabled, options: STUCK.resolveOptions({ mode }) }),
    now: () => Date.now(),
    listSessions: async () => {
      listed++
      return []
    },
    permissionsOf: async () => [],
    formsOf: async () => [],
    server: async () => undefined,
    nudge: async () => undefined,
    interrupt: async () => false,
    ledgerDir,
    schedule: () => () => undefined,
    log: () => undefined,
    alert: () => undefined,
  } as never)

  await watcher.tick()
  check("switch off: a pass reads no sessions", listed === 0, listed)
  enabled = true
  await watcher.tick()
  check("switch on: a pass reads the sessions", listed === 1, listed)
  mode = "off"
  await watcher.tick()
  check("mode off (read live): a pass does nothing", listed === 1, listed)
  mode = "shadow"
  await watcher.tick()
  check("mode back on: the next pass runs again", listed === 2, listed)
  watcher.stop()
}

console.log("\n[c] the daemon rollup timer follows the switch")
{
  let clock = 1_000_000
  const store = USAGE.createUsageStore({ tickMs: 1e9, leaseMs: 60_000, now: () => clock })
  check("no request yet: the rollup timer is not running", store.running() === false)
  await store.route("GET", "/workbench/usage/summary", {})
  check("a request without workbench:true does not start it", store.running() === false)
  await store.route("GET", "/workbench/usage/summary", { workbench: true })
  check("a request with workbench:true (switch on) starts it", store.running() === true)
  clock += 61_000
  store.tickNow()
  check("lease run out (switch off, silent plugin): the timer stops", store.running() === false)
  await store.route("GET", "/workbench/usage/summary", { workbench: true })
  check("the switch on again: the timer restarts", store.running() === true)
  store.stop()
  check("stop clears the timer", store.running() === false)
}

rmSync(root, { recursive: true, force: true })
originalError(`\n${passed} ok, ${failed} fallos`)
console.warn = originalWarn
if (failed > 0) process.exit(1)
