/**
 * Workbench panel switch (gui/wb-panel-model.ts): only an explicit `enabled: false` turns the panel off; a failed read
 * is no answer, and its retries back off like plan-panel's. Pure: no host, no tabs.
 * Run: bun test/wb-panel-model.test.ts
 */
import { SWITCH_RETRY_MAX, switchReadOf, switchRetrySeconds } from "../gui/wb-panel-model.js"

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

console.log("switch reads")
{
  check("enabled true: on", switchReadOf({ enabled: true }).kind === "on")
  check("enabled false: the only reply that turns the panel off", switchReadOf({ enabled: false }).kind === "off")
  check("no output (a failed call): failed, not off", switchReadOf(undefined).kind === "failed")
  check("null output: failed", switchReadOf(null).kind === "failed")
  check("array output: failed", switchReadOf([]).kind === "failed")
  check("reply without the field: failed, not off", switchReadOf({}).kind === "failed")
  check("non-boolean enabled: failed, not off", switchReadOf({ enabled: "false" }).kind === "failed" && switchReadOf({ enabled: 0 }).kind === "failed")
  check("an error object from the host: failed, not off", switchReadOf({ error: "rpc.invalid_input" }).kind === "failed")
}

console.log("switch retries")
{
  const pauses = [1, 2, 3, 4, 5].map(switchRetrySeconds)
  check("backoff 1, 2, 4, 8, 15 s", JSON.stringify(pauses) === JSON.stringify([1, 2, 4, 8, 15]), pauses)
  check("retries stop at the cap", SWITCH_RETRY_MAX === 5)
  check("a retry is never sooner than a second", switchRetrySeconds(0) >= 1)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
