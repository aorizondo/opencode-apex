/**
 * The workbench switch (`workbench.enabled`, core/workbench-gate.ts): off by default, and with it off nothing starts.
 * Covers the config default, every workbench RPC method (disabled reply, and the real handler when on), the daemon
 * route gate (404 without `workbench: true`), the stuck watcher not starting (maintenance.ts) and `workbench.status`.
 * Fakes only; a temp directory holds the config file. Run: bun test/wb-gate.test.ts
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Scope } from "effect"
import { loadConfig } from "../core/config.js"
import { WORKBENCH_DISABLED, workbenchInstance } from "../core/workbench-gate.js"
import { workbenchHandlers } from "../core/workbench-rpc.js"
import { workbenchRoute } from "../daemon/routes.js"
import { registerMaintenance } from "../maintenance.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

const root = mkdtempSync(join(tmpdir(), "wb-gate-"))
const deps = { plan: { view: async () => ({ rootID: "r", view: null }) } }
const METHODS = [
  "usage.summary", "usage.models", "usage.tools", "usage.failures", "usage.timeseries", "usage.audit",
  "maint.stuck", "maint.act", "maint.review", "maint.history",
  "memory.list", "memory.get", "memory.update", "memory.supersede", "memory.restore", "memory.effect", "memory.label",
  "memory.embeddings.status", "memory.embeddings.eval",
  "proposals.list", "proposals.decide", "proposals.revert",
  "learn.list", "learn.decide",
  "voice.status", "voice.speak", "voice.part", "voice.stream", "voice.streamState", "voice.stop", "voice.models",
  "plan.gantt",
]

// --- 1. The switch -----------------------------------------------------------------------

console.log("switch")
const offPath = join(root, "off.jsonc")
writeFileSync(offPath, JSON.stringify({ workbench: { enabled: false } }))
const offConfig = await loadConfig(offPath)
check("workbench.enabled: false is off", offConfig.workbench.enabled === false && workbenchInstance(offConfig).enabled() === false)
const defaultPath = join(root, "default.jsonc")
writeFileSync(defaultPath, "{}")
check("default config: workbench.enabled is true (2.5.0-beta.1; it was false)", (await loadConfig(defaultPath)).workbench.enabled === true)
const onPath = join(root, "on.jsonc")
writeFileSync(onPath, JSON.stringify({ workbench: { enabled: true } }))
const onConfig = await loadConfig(onPath)
check("workbench.enabled: true turns the switch on", workbenchInstance(onConfig).enabled() === true)

// --- 2. RPC methods ------------------------------------------------------------------------

console.log("rpc")
{
  const off = workbenchHandlers(deps, () => false)
  let allDisabled = true
  for (const method of METHODS) {
    const reply = await off[method]!({})
    if (reply.code !== "disabled" || reply.error !== WORKBENCH_DISABLED.error) allDisabled = false
  }
  check(`every gated method answers the disabled reply while off (${METHODS.length})`, allDisabled)
  check("workbench.status answers enabled: false while off", (await off["workbench.status"]!({})).enabled === false)

  const on = workbenchHandlers(deps, () => true)
  const onReply = await on["usage.failures"]!({ days: 14, by: "tool" })
  check("while on, usage.failures runs its real handler", onReply.code !== "not-implemented" && onReply.code !== "disabled", onReply)
  check("workbench.status answers enabled: true while on", (await on["workbench.status"]!({})).enabled === true)
}

// --- 3. Daemon routes ----------------------------------------------------------------------

console.log("routes")
{
  const noFlag = await workbenchRoute("POST", "/workbench/usage/summary", { days: 14 })
  check("usage route without workbench:true: 404", noFlag?.status === 404, noFlag)
  const voiceNoFlag = await workbenchRoute("POST", "/workbench/voice/transcribe", {})
  check("voice route without workbench:true: 404", voiceNoFlag?.status === 404, voiceNoFlag)
  check("unknown lane: null (main.ts keeps its 404)", (await workbenchRoute("POST", "/workbench/embed/x", { workbench: true })) === null)
}

// --- 4. Stuck watcher ----------------------------------------------------------------------

console.log("watcher")
{
  // With the switch off, registerMaintenance returns before it touches the plugin context: an empty context would throw
  // if the gate were missing (ctx.event.subscribe).
  const config = { stuck: { mode: "shadow", standalone: false } } as never
  let started = true
  try {
    await Effect.runPromise(registerMaintenance({} as never, config, () => false).pipe(Effect.scoped))
  } catch {
    started = false
  }
  check("stuck watcher does not start while off (no context access)", started)
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
