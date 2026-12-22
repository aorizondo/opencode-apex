/**
 * Probe of the usage rollup on the live OpenCode DB (WORKBENCH W1). The source is opened read-only; the
 * rollup goes to /tmp/opencode/workbench/rollup.sqlite. Prints: first rollup time, incremental rollup time,
 * p95 of 20 query calls, and the 14-day step and tool counts against db-facts.md sections A4a and A4c.
 *
 * The A4a/A4c snapshot was taken at NOW_MS (db-facts header) over the window that starts 14 days before it.
 * The live DB has grown since, so the snapshot is compared on its own window [NOW_MS − 14 d, NOW_MS), where
 * the rollup (hour buckets) and fresh SQL are both cut at the hour. Comparing against "now" is reported too.
 * Run: bun scripts/usage-probe.ts
 */

import { Database } from "bun:sqlite"
import { existsSync, readFileSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const R = (await import(`${APEX}/core/usage-rollup.ts`)) as typeof import("../core/usage-rollup")
const Q = (await import(`${APEX}/core/usage-query.ts`)) as typeof import("../core/usage-query")
const L = (await import(`${APEX}/core/metrics-ledger.ts`)) as typeof import("../core/metrics-ledger")

const SOURCE = join(homedir(), ".local/share/opencode/opencode.db")
const ROLLUP = "/tmp/opencode/workbench/rollup.sqlite"
const FACTS = "/tmp/opencode/workbench/db-facts.md"
const DAY = 86_400_000
const DAYS = 14
const FIRST_LIMIT_MS = 120_000
const QUERY_P95_LIMIT_MS = 100
const DIFF_LIMIT_PCT = 1

for (const suffix of ["", "-wal", "-shm"]) rmSync(ROLLUP + suffix, { force: true })

const ledgerDir = L.ledgerDirectory()
const first = R.rollup({ sourceDb: SOURCE, rollupDb: ROLLUP, ledgerDir })
const second = R.rollup({ sourceDb: SOURCE, rollupDb: ROLLUP, ledgerDir })

const now = Date.now()
const calls: [string, () => unknown][] = [
  ["summary", () => Q.usageSummary({ rollupDb: ROLLUP, days: DAYS, now })],
  ["models", () => Q.usageModels({ rollupDb: ROLLUP, days: DAYS, now })],
  ["models by taskClass", () => Q.usageModels({ rollupDb: ROLLUP, days: DAYS, by: ["model", "variant", "taskClass"], now })],
  ["tools", () => Q.usageTools({ rollupDb: ROLLUP, days: DAYS, now })],
  ["timeseries", () => Q.usageTimeseries({ rollupDb: ROLLUP, metric: "steps", days: DAYS, bucket: "day", by: "model", now })],
]
const times: number[] = []
for (let round = 0; round < 4; round++) {
  for (const [, fn] of calls) {
    const t0 = performance.now()
    fn()
    times.push(performance.now() - t0)
  }
}
const sorted = [...times].sort((a, b) => a - b)
const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)] ?? 0

const summary = Q.usageSummary({ rollupDb: ROLLUP, days: DAYS, now })
const rollupSteps = summary.totals.steps
const rollupCalls = summary.totals.toolCalls

// Snapshot numbers from db-facts.md (A4a: steps per model, A4c: calls per tool).
const facts = readFileSync(FACTS, "utf8")
function sumSnapshot(section: string, end: string, column: number): number {
  const from = facts.indexOf(section)
  const to = facts.indexOf(end, from + section.length)
  if (from < 0 || to < 0) throw new Error(`section not found: ${section}`)
  let total = 0
  for (const line of facts.slice(from, to).split("\n")) {
    if (!line.startsWith("| ")) continue
    const value = Number(line.split("|").map((c) => c.trim())[column])
    if (Number.isInteger(value)) total += value
  }
  return total
}
const snapshotSteps = sumSnapshot("### A4a", "### A4b", 3)
const snapshotCalls = sumSnapshot("### A4c", "Tool parts in window:", 2)
const snapNow = Number(/NOW_MS=(\d+)/.exec(facts)?.[1])
if (!Number.isFinite(snapNow)) throw new Error("NOW_MS not found in db-facts.md")
const snapSince = snapNow - DAYS * DAY

// Fresh reference, same definitions as A4a and A4c, read from the live DB.
const src = R.openSource(SOURCE)
const count = (sql: string, ...args: unknown[]) => (src.query(sql).get(...(args as never[])) as { n: number }).n
const since = now - DAYS * DAY
const sinceHour = R.hourOf(since)
const freshStepsExact = count("SELECT COUNT(*) AS n FROM session_message WHERE type = 'assistant' AND time_created >= ? AND json_valid(data)", since)
const freshStepsAligned = count("SELECT COUNT(*) AS n FROM session_message WHERE type = 'assistant' AND time_created >= ? AND json_valid(data)", sinceHour)
const freshStepsIncomplete = count("SELECT COUNT(*) AS n FROM session_message WHERE type = 'assistant' AND time_created >= ? AND json_valid(data) AND json_extract(data, '$.time.completed') IS NULL", sinceHour)
const freshCallsAligned = count(
  "SELECT COUNT(*) AS n FROM session_part WHERE type = 'tool' AND time_created >= ? AND json_valid(data) AND json_extract(data, '$.state.status') IN ('completed', 'error')",
  sinceHour,
)
const freshCallsAll = count("SELECT COUNT(*) AS n FROM session_part WHERE type = 'tool' AND time_created >= ? AND json_valid(data)", sinceHour)
// The snapshot's own window, cut at the hour on both ends.
const snapHourLo = R.hourOf(snapSince)
const snapHourHi = R.hourOf(snapNow)
const freshSnapSteps = count("SELECT COUNT(*) AS n FROM session_message WHERE type = 'assistant' AND time_created >= ? AND time_created < ? AND json_valid(data)", snapHourLo, snapHourHi)
const freshSnapCalls = count("SELECT COUNT(*) AS n FROM session_part WHERE type = 'tool' AND time_created >= ? AND time_created < ? AND json_valid(data)", snapHourLo, snapHourHi)
src.close()

const roll = new Database(ROLLUP, { readonly: true })
const rollSnap = (table: string, column: string) =>
  (roll.query(`SELECT COALESCE(SUM(${column}), 0) AS n FROM ${table} WHERE hour >= ? AND hour < ?`).get(snapHourLo, snapHourHi) as { n: number }).n
const rollSnapSteps = rollSnap("step_bucket", "steps")
const rollSnapCalls = rollSnap("tool_bucket", "n")
roll.close()

const pct = (a: number, b: number) => (b === 0 ? "n/a" : `${(((a - b) / b) * 100).toFixed(2)} %`)
const sizeKb = existsSync(ROLLUP) ? Math.round(statSync(ROLLUP).size / 1024) : 0

console.log("usage-probe (live DB, read-only source)")
console.log(`- first rollup: ${(first.ms / 1000).toFixed(1)} s (limit ${FIRST_LIMIT_MS / 1000} s): steps ${first.steps}, tools ${first.tools}, step errors ${first.stepErrors}, sessions ${first.sessions}, attempts ${first.attempts} (counted ${first.counted}), unsettled steps ${first.unsettledSteps} / tools ${first.unsettledTools}, pending steps ${first.pendingSteps} / tools ${first.pendingTools}`)
console.log(`- second rollup (incremental): ${(second.ms / 1000).toFixed(2)} s: steps +${second.steps}, tools +${second.tools}, step errors +${second.stepErrors}`)
console.log(`- rollup file: ${sizeKb} KB at ${ROLLUP}`)
console.log(`- query p95 over ${times.length} calls: ${p95.toFixed(1)} ms (limit ${QUERY_P95_LIMIT_MS} ms); median ${sorted[Math.floor(sorted.length / 2)]!.toFixed(1)} ms`)
console.log(`- snapshot window (NOW_MS ${snapNow}, 14 d, hour-cut): fresh SQL steps ${freshSnapSteps} vs A4a ${snapshotSteps} (${pct(freshSnapSteps, snapshotSteps)}); rollup steps ${rollSnapSteps} (${pct(rollSnapSteps, snapshotSteps)} vs A4a)`)
console.log(`- snapshot window tool calls: fresh SQL parts ${freshSnapCalls} vs A4c ${snapshotCalls} (${pct(freshSnapCalls, snapshotCalls)}); rollup calls ${rollSnapCalls} (${pct(rollSnapCalls, snapshotCalls)} vs A4c)`)
console.log(`- same instant (now, 14 d, hour-cut): steps rollup ${rollupSteps} vs fresh SQL ${freshStepsAligned} (${pct(rollupSteps, freshStepsAligned)}); exact cut ${freshStepsExact}; in-flight at the moment ${freshStepsIncomplete}`)
console.log(`- same instant tool calls: rollup ${rollupCalls} vs fresh SQL completed+error ${freshCallsAligned} (${pct(rollupCalls, freshCallsAligned)}); all tool parts ${freshCallsAll}`)
console.log(`- drift since the snapshot: steps ${pct(freshStepsExact, snapshotSteps)} (exact now-window vs A4a), tool parts ${pct(freshCallsAll, snapshotCalls)}`)

const checks = [
  ["first rollup < 120 s", first.ms < FIRST_LIMIT_MS],
  ["query p95 < 100 ms", p95 < QUERY_P95_LIMIT_MS],
  [`same instant: steps within ${DIFF_LIMIT_PCT} % of fresh SQL`, Math.abs(((rollupSteps - freshStepsAligned) / freshStepsAligned) * 100) < DIFF_LIMIT_PCT],
  [`same instant: tool calls within ${DIFF_LIMIT_PCT} % of fresh SQL`, Math.abs(((rollupCalls - freshCallsAligned) / freshCallsAligned) * 100) < DIFF_LIMIT_PCT],
  [`snapshot window: rollup steps within ${DIFF_LIMIT_PCT} % of A4a`, Math.abs(((rollSnapSteps - snapshotSteps) / snapshotSteps) * 100) < DIFF_LIMIT_PCT],
  [`snapshot window: rollup tool calls within ${DIFF_LIMIT_PCT} % of A4c`, Math.abs(((rollSnapCalls - snapshotCalls) / snapshotCalls) * 100) < DIFF_LIMIT_PCT],
] as const
for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"} ${name}`)
if (checks.some(([, ok]) => !ok)) process.exitCode = 1
