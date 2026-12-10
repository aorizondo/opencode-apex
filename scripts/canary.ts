#!/usr/bin/env bun
/**
 * Canary runner (METRICS.md §10, F4). Standalone, never inside the live server: each task × model
 * pair gets its own isolated OpenCode instance, started by the instance factory.
 *
 *   bun scripts/canary.ts --confirm <provider/model#variant...>
 *
 * The factory is not wired yet (core/canary.ts notWiredFactory): the run stops before any line is
 * written. Tasks are validated first; a bad battery stops the run.
 */

import { ledgerDirectory } from "../core/metrics-ledger.js"
import { defaultCanaryDir, loadCanaryTasks, notWiredFactory, runCanary } from "../core/canary.js"

const args = process.argv.slice(2)
const confirm = args.includes("--confirm")
const models = args.filter((arg) => arg !== "--confirm")

const { tasks, errors } = loadCanaryTasks(defaultCanaryDir())
if (errors.length) {
  console.error(errors.join("\n"))
  process.exit(1)
}

try {
  const { runID, rows } = await runCanary({
    tasks,
    models,
    factory: notWiredFactory,
    ledgerDir: ledgerDirectory(),
    confirm,
    liveServer: false,
  })
  for (const row of rows) console.log(`${runID} ${row.task} ${row.model} ${row.passed ? "pass" : "fail"} ${row.minutes} min`)
} catch (error) {
  console.error(String(error))
  process.exit(1)
}
