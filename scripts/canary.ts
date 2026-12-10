#!/usr/bin/env bun
/**
 * Canary runner (METRICS.md §10, F4). Standalone, never inside the live server: each task × model
 * pair gets its own `opencode serve` on a free localhost port, with temp XDG dirs (core/canary-instance.ts).
 *
 *   bun scripts/canary.ts --confirm <provider/model#variant...>
 *
 * Env: APEX_CANARY_OPENCODE (binary, default "opencode"). Tasks are validated first; a bad battery stops
 * the run. Ctrl-C stops the running instance and removes its temp dirs.
 */

import { ledgerDirectory } from "../core/metrics-ledger.js"
import { defaultCanaryDir, loadCanaryTasks, runCanary } from "../core/canary.js"
import { closeAllInstances, instanceFactory, liveServerOf, nodeDeps } from "../core/canary-instance.js"

const args = process.argv.slice(2)
const confirm = args.includes("--confirm")
const models = args.filter((arg) => arg !== "--confirm")

const { tasks, errors } = loadCanaryTasks(defaultCanaryDir())
if (errors.length) {
  console.error(errors.join("\n"))
  process.exit(1)
}

const stopOnSignal = (signal: NodeJS.Signals) => {
  void closeAllInstances().finally(() => process.exit(signal === "SIGINT" ? 130 : 143))
}
process.on("SIGINT", stopOnSignal)
process.on("SIGTERM", stopOnSignal)

try {
  const { runID, rows } = await runCanary({
    tasks,
    models,
    factory: instanceFactory(nodeDeps(), {
      binary: process.env.APEX_CANARY_OPENCODE ?? "opencode",
      live: liveServerOf(process.env),
      readyTimeoutMs: 60_000,
      runTimeoutMs: 15 * 60_000,
      pollMs: 2_000,
      doneWhenTimeoutMs: 120_000,
    }),
    ledgerDir: ledgerDirectory(),
    confirm,
    liveServer: false,
  })
  for (const row of rows) console.log(`${runID} ${row.task} ${row.model} ${row.passed ? "pass" : "fail"} ${row.minutes} min`)
} catch (error) {
  console.error(String(error))
  process.exit(1)
}
