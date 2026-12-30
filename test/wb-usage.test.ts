/**
 * Usage metrics core (WORKBENCH W1): error classes, the read-only incremental rollup, the query shapes,
 * Wilson bounds, the ledger join and the audit. Fixture OpenCode DB built here in a temp folder; the real
 * DB is never opened by this file.
 * Run: bun test/wb-usage.test.ts
 */

import { Database } from "bun:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const L = (await import(`${APEX}/core/metrics-ledger.ts`)) as typeof import("../core/metrics-ledger")
const E = (await import(`${APEX}/core/usage-errors.ts`)) as typeof import("../core/usage-errors")
const R = (await import(`${APEX}/core/usage-rollup.ts`)) as typeof import("../core/usage-rollup")
const Q = (await import(`${APEX}/core/usage-query.ts`)) as typeof import("../core/usage-query")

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
const near = (a: number | null | undefined, b: number, tol: number) => typeof a === "number" && Math.abs(a - b) <= tol

const MIN = 60_000
const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 20, 12)
const T0 = NOW - 3 * DAY
const root = mkdtempSync(join(tmpdir(), "wb-usage-"))
const sourcePath = join(root, "opencode.db")
const ledgerDir = join(root, "ledger")
const rollupPath = join(root, "out", "rollup.sqlite")

// --- 1. Error classes ----------------------------------------------------------------

console.log("classification")
const samples: [string | undefined, string | undefined, string][] = [
  ["permission.rejected", "⛔ apex.swarm: The explore role may only run read-only inspec", "policy"],
  ["permission.rejected", "⛔ apex.guard: git-ops solo ejecuta git, gh y consultas de np", "policy"],
  ["unknown", "apex cred: the prompt was refused: a credential can only be ", "policy"],
  ["unknown", "Acceso a /home/user/.claude/projects/* fuera del alcance", "policy"],
  ["tool.execution", "This non-interactive run cannot ask the user questions, so t", "policy"],
  ["aborted", "Tool execution interrupted", "aborted"],
  ["aborted", "Interaction cancelled because the location shut down", "aborted"],
  ["aborted", "The user dismissed this question", "aborted"],
  ["aborted", "Execution was interrupted repeatedly and will not be resumed", "aborted"],
  ["tool.execution", "Search path does not exist: /home/user/x", "env"],
  ["tool.execution", "File not found: /home/user/x.ts", "env"],
  ["tool.execution", "Search timed out after 30 seconds. Consider using a more spe", "env"],
  ["unknown", "Unable to fetch https://example.com/docs/", "env"],
  ["unknown", "StatusCode: non 404 status code (GET https://example.com)", "env"],
  ["tool.execution", "Could not find oldString in /home/user/x.ts", "tool-misuse"],
  ["tool.execution", "No changes to apply: oldString and newString are identical.", "tool-misuse"],
  ["tool.execution", 'Invalid arguments for tool "edit": - newString: Missing key', "tool-misuse"],
  ["tool.execution", "Found 2 matches for oldString, but expected exactly one.", "tool-misuse"],
  ["provider.quota", "Your OpenCode Go limit is used up.", "provider"],
  ["provider.internal", "Internal error: API Error: Can't reach the API server", "provider"],
  ["unknown", "Provider reported an error (finish_reason: error)", "provider"],
  ["unknown", "Cannot connect to API: The socket connection was closed", "provider"],
  ["unknown", "something strange happened", "other"],
  [undefined, undefined, "other"],
]
for (const [type, message, expected] of samples) {
  const got = E.classifyError({ type, message })
  check(`classify ${type ?? "(none)"} | ${(message ?? "").slice(0, 28)} → ${expected}`, got === expected, got)
}
check("tool state: running is not a finished call", E.classifyToolState({ status: "running" }) === undefined)
check("tool state: completed is ok", E.classifyToolState({ status: "completed" }) === "ok")
check("tool state: error takes its class", E.classifyToolState({ status: "error", error: { type: "permission.rejected" } }) === "policy")
check("step error: provider error", E.classifyStepError({ error: { type: "provider.quota", status: 402 } }) === "provider")
check("step error: finish error without an error object is other", E.classifyStepError({ finish: "error" }) === "other")
check("step error: no error, no class", E.classifyStepError({ finish: "stop" }) === undefined)

// --- 2. Wilson and histogram ----------------------------------------------------------

console.log("statistics")
const w510 = Q.wilson(5, 10)
check("wilson 5/10 = [0.2366, 0.7634]", near(w510.lo, 0.2366, 2e-4) && near(w510.hi, 0.7634, 2e-4), w510)
const w1010 = Q.wilson(10, 10)
check("wilson 10/10 lower bound 0.7225, upper 1", near(w1010.lo, 0.7225, 1e-3) && w1010.hi === 1, w1010)
const w011 = Q.wilson(1, 1)
check("wilson 1/1 lower bound 0.2064", near(w011.lo, 0.2064, 1e-3) && w011.hi === 1, w011)
check("wilson with n = 0 is [0, 1]", JSON.stringify(Q.wilson(0, 0)) === JSON.stringify({ lo: 0, hi: 1 }))
check("wilson bounds stay in [0, 1]", Q.wilson(0, 3).lo === 0 && Q.wilson(3, 3).hi === 1)
let histOk = true
for (const ms of [1, 7, 100, 4000, 1_000_000]) {
  const back = R.bucketMs(R.histBucket(ms))
  if (Math.abs(back - ms) > ms * 0.1) histOk = false
}
check("histogram buckets within 10 % of the value", histOk)
check("histogram percentile is nearest-rank", Q.histPercentile(new Map([[R.histBucket(1000), 1], [R.histBucket(3000), 2]]), 0.5) !== null && near(Q.histPercentile(new Map([[R.histBucket(1000), 1], [R.histBucket(3000), 2]]), 0.5), 3000, 300))

// --- 3. Fixture source DB --------------------------------------------------------------

console.log("fixture")
const src = new Database(sourcePath)
src.exec(`
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, agent TEXT, model TEXT, time_created INTEGER NOT NULL);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
`)
const insSession = src.prepare("INSERT INTO session_v2 (id, project_id, parent_id, directory, agent, model, time_created) VALUES (?, ?, ?, ?, ?, ?, ?)")
const HIGH = { id: "claude/haiku", providerID: "acp", variant: "high" }
const HAIKU = { id: "haiku", providerID: "acp" }
insSession.run("s1", "P1", null, "/work/p1", "fixer", JSON.stringify(HIGH), T0)
insSession.run("s2", "P2", null, "/work/p2", "explore", JSON.stringify(HAIKU), T0)
insSession.run("s3", "P1", "s1", "/work/p1", "fixer", JSON.stringify(HIGH), T0)
insSession.run("s4", "P2", "s1", "/work/p2", "explore", JSON.stringify(HAIKU), T0)
insSession.run("s5", null, null, "/work/x", "build", null, T0)

const insMsg = src.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
let seq = 0
function step(id: string, session: string, created: number, o: { completed?: number; model: object | null; agent?: string; tokens?: [number, number]; cost?: number; error?: object }) {
  const data: Record<string, unknown> = { agent: o.agent ?? "fixer", time: { created, ...(o.completed !== undefined ? { completed: o.completed } : {}) } }
  if (o.model) data.model = o.model
  if (o.tokens) data.tokens = { input: o.tokens[0], output: o.tokens[1], reasoning: 0, cache: { read: 0, write: 0 } }
  if (o.cost !== undefined) data.cost = o.cost
  if (o.error) data.error = o.error
  insMsg.run(id, session, "assistant", ++seq, created, created, JSON.stringify(data))
}
const insPart = src.prepare("INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
function tool(message: string, session: string, ordinal: number, created: number, data: object) {
  insPart.run(message, session, ordinal, "tool", `call_${message}_${ordinal}`, created, created, JSON.stringify(data))
}

// Steps (T0 is three days back: all settled, except m03 which never completes).
step("m01", "s1", T0, { completed: T0 + 4000, model: HIGH, tokens: [100, 50], cost: 0.01 })
step("m02", "s1", T0 + MIN, { completed: T0 + MIN + 9000, model: HIGH, tokens: [100, 100], cost: 0.02 })
step("m03", "s1", T0 + 2 * MIN, { model: HIGH, error: { type: "aborted", message: "Aborted" } })
step("m04", "s1", T0 + 3 * MIN, { completed: T0 + 3 * MIN + 2000, model: HIGH, tokens: [0, 0], cost: 0, error: { type: "provider.quota", message: "limit used up", status: 402 } })
step("m05", "s2", T0 + 4 * MIN, { completed: T0 + 4 * MIN + 1000, model: HAIKU, agent: "explore", tokens: [20, 10], cost: 0.001 })
step("m06", "s2", T0 + 5 * MIN, { completed: T0 + 5 * MIN + 3000, model: HAIKU, agent: "explore", tokens: [40, 20] })
step("m07", "s3", T0 + 6 * MIN, { completed: T0 + 6 * MIN + 5000, model: HIGH, tokens: [250, 250], cost: 0.05 })
step("m08", "s3", T0 + 7 * MIN, { completed: T0 + 7 * MIN + 7000, model: HIGH, tokens: [250, 250], cost: 0.05 })
step("m09", "s4", T0 + 8 * MIN, { completed: T0 + 8 * MIN + 2000, model: HAIKU, agent: "explore", tokens: [30, 10], cost: 0.002 })
step("m10", "s5", T0 + 9 * MIN, { completed: T0 + 9 * MIN + 1000, model: null, agent: "build", tokens: [5, 5] })

// Tool parts.
tool("m01", "s1", 0, T0 + MIN, { name: "shell", state: { status: "completed" }, time: { created: T0 + MIN, ran: T0 + MIN + 100, completed: T0 + MIN + 1100 } })
tool("m03", "s1", 0, T0 + 2 * MIN, { name: "edit", state: { status: "error", error: { type: "tool.execution", message: "Could not find oldString in /home/user/x.ts" } }, time: { created: T0 + 2 * MIN, ran: T0 + 2 * MIN, completed: T0 + 2 * MIN + 5 } })
tool("m03", "s1", 1, T0 + 2 * MIN + 1, { name: "shell", state: { status: "error", error: { type: "permission.rejected", message: "⛔ apex.guard: explore no ejecuta comandos: usa glob" } }, time: { created: T0 + 2 * MIN + 1 } })
tool("m05", "s2", 0, T0 + 4 * MIN + 1, { name: "read", state: { status: "completed" }, time: { created: T0 + 4 * MIN + 1, ran: T0 + 4 * MIN + 1, completed: T0 + 4 * MIN + 41 } })
tool("m06", "s2", 0, T0 + 5 * MIN + 1, { name: "grep", state: { status: "error", error: { type: "tool.execution", message: "Search path does not exist: /home/user/y" } }, time: { created: T0 + 5 * MIN + 1, ran: T0 + 5 * MIN + 1, completed: T0 + 5 * MIN + 3 } })
tool("m07", "s3", 0, T0 + 6 * MIN + 1, { name: "edit", state: { status: "completed" }, time: { created: T0 + 6 * MIN + 1, ran: T0 + 6 * MIN + 1, completed: T0 + 6 * MIN + 301 } })
tool("m08", "s3", 0, T0 + 7 * MIN + 1, { name: "shell", state: { status: "running" }, time: { created: T0 + 7 * MIN + 1 } })
tool("m10", "s5", 0, T0 + 9 * MIN + 1, { name: "read", state: { status: "error", error: { type: "aborted", message: "Tool execution interrupted" } }, time: { created: T0 + 9 * MIN + 1 } })

// Recent rows: m11 is still running when the first rollup reads (it must stop the steps there).
step("m11", "s2", NOW - 5 * MIN, { model: HAIKU, agent: "explore" })
step("m12", "s2", NOW - 4 * MIN, { completed: NOW - 3 * MIN, model: HAIKU, agent: "explore", tokens: [10, 10] })
tool("m12", "s2", 0, NOW - 2 * MIN, { name: "shell", state: { status: "running" }, time: { created: NOW - 2 * MIN } })
tool("m12", "s2", 1, NOW - MIN, { name: "read", state: { status: "completed" }, time: { created: NOW - MIN, ran: NOW - MIN, completed: NOW - 50_000 } })

// Ledger: X1 first try through s3 (joined by child); X2 failed through s4; X3 open with no child;
// X4 linked to a missing session; X5 linked to the same child as X1 (child-twice); X2 opened twice.
const L1 = (o: Record<string, unknown>) => ({ v: 1, ...o }) as unknown as import("../core/metrics-ledger").LedgerLine
const at = NOW - DAY
L.appendLine(ledgerDir, L1({ t: "open", at, attemptID: "r1:1:1", rootID: "r1", stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "bounded-edit", briefLen: 10, expectedMin: 10 }))
L.appendLine(ledgerDir, L1({ t: "link", at, attemptID: "r1:1:1", childSessionID: "s3", role: "fixer", requestedModel: "acp/claude/haiku#high" }))
L.appendLine(ledgerDir, L1({ t: "close", at, attemptID: "r1:1:1", outcome: "delivered", actualModel: "acp/claude/haiku#high", wallMin: 6, blockedMin: 0, costUSD: 0.1 }))
L.appendLine(ledgerDir, L1({ t: "note", at, attemptID: "r1:1:1", verified: true }))
L.appendLine(ledgerDir, L1({ t: "open", at, attemptID: "r2:1:1", rootID: "r2", stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "read-only-investigation", briefLen: 10 }))
L.appendLine(ledgerDir, L1({ t: "open", at, attemptID: "r2:1:1", rootID: "r2", stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "read-only-investigation", briefLen: 10 }))
L.appendLine(ledgerDir, L1({ t: "link", at, attemptID: "r2:1:1", childSessionID: "s4", role: "explore", requestedModel: "acp/haiku" }))
L.appendLine(ledgerDir, L1({ t: "close", at, attemptID: "r2:1:1", outcome: "failed", actualModel: "acp/haiku", blockedMin: 0 }))
L.appendLine(ledgerDir, L1({ t: "open", at: NOW - 2 * DAY, attemptID: "r3:1:1", rootID: "r3", stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "review", briefLen: 10 }))
L.appendLine(ledgerDir, L1({ t: "open", at, attemptID: "r4:1:1", rootID: "r4", stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "bounded-edit", briefLen: 10 }))
L.appendLine(ledgerDir, L1({ t: "link", at, attemptID: "r4:1:1", childSessionID: "ses_missing", role: "fixer", requestedModel: "acp/x" }))
L.appendLine(ledgerDir, L1({ t: "close", at, attemptID: "r4:1:1", outcome: "interrupted", blockedMin: 0 }))
L.appendLine(ledgerDir, L1({ t: "open", at, attemptID: "r5:1:1", rootID: "r5", stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "bounded-edit", briefLen: 10 }))
L.appendLine(ledgerDir, L1({ t: "link", at, attemptID: "r5:1:1", childSessionID: "s3", role: "fixer", requestedModel: "acp/claude/haiku#high" }))
L.appendLine(ledgerDir, L1({ t: "close", at, attemptID: "r5:1:1", outcome: "interrupted", blockedMin: 0 }))

// --- 4. Rollup: first run, watermark, idempotence, read-only -------------------------

console.log("rollup")
const readOnly = R.openSource(sourcePath)
let writeRefused = false
try {
  readOnly.run("DELETE FROM session_v2")
} catch {
  writeRefused = true
}
readOnly.close()
check("source opened read-only: a write throws", writeRefused)
check("assertReadOnly refuses a writable database", (() => { try { R.assertReadOnly(new Database(":memory:")); return false } catch { return true } })())

const r1 = R.rollup({ sourceDb: sourcePath, rollupDb: rollupPath, ledgerDir, now: NOW })
check("run 1: 11 steps; the recent in-flight one waits in pending", r1.steps === 11 && r1.pendingSteps === 1, [r1.steps, r1.pendingSteps])
check("run 1: 8 finished tool calls; the recent running one waits in pending", r1.tools === 8 && r1.pendingTools === 1, [r1.tools, r1.pendingTools])
check("run 1: old unfinished step and tool are counted as they stand", r1.unsettledSteps === 1 && r1.unsettledTools === 1, [r1.unsettledSteps, r1.unsettledTools])
check("run 1: 2 step errors classified", r1.stepErrors === 2, r1.stepErrors)
check("run 1: 5 sessions and 5 attempts, 2 counted", r1.sessions === 5 && r1.attempts === 5 && r1.counted === 2, [r1.sessions, r1.attempts, r1.counted])

// The pending rows finish: m11 and R1 are picked up from pending; nothing is counted twice.
src.run("UPDATE session_message SET data = ? WHERE id = ?", [JSON.stringify({ agent: "explore", model: HAIKU, time: { created: NOW - 5 * MIN, completed: NOW - 4 * MIN }, tokens: { input: 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } }), "m11"])
src.run("UPDATE session_part SET data = ? WHERE message_id = 'm12' AND ordinal = 0", [JSON.stringify({ name: "shell", state: { status: "completed" }, time: { created: NOW - 2 * MIN, ran: NOW - 2 * MIN, completed: NOW - 90_000 } })])
const r2 = R.rollup({ sourceDb: sourcePath, rollupDb: rollupPath, ledgerDir, now: NOW })
check("run 2 (pending finished): 1 step and 1 tool added, nothing pending", r2.steps === 1 && r2.tools === 1 && r2.pendingSteps === 0 && r2.pendingTools === 0, [r2.steps, r2.tools, r2.pendingSteps, r2.pendingTools])
const r3 = R.rollup({ sourceDb: sourcePath, rollupDb: rollupPath, ledgerDir, now: NOW })
check("run 3 (idempotent, nothing changed): 0 steps, 0 tools", r3.steps === 0 && r3.tools === 0, [r3.steps, r3.tools])
check("watermark does not go back", r3.watermark >= r1.watermark && r2.watermark >= r1.watermark, [r1.watermark, r2.watermark, r3.watermark])

src.run("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('m13', 's2', 'assistant', 99, ?, ?, ?)", [NOW - MIN, NOW - MIN, JSON.stringify({ agent: "explore", model: HAIKU, time: { created: NOW - MIN, completed: NOW - 30_000 }, tokens: { input: 15, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })])
const r4 = R.rollup({ sourceDb: sourcePath, rollupDb: rollupPath, ledgerDir, now: NOW })
check("run 4 (one new row): exactly 1 step added", r4.steps === 1, r4.steps)
check("source DB got no table from the rollup", (() => { const s = new Database(sourcePath, { readonly: true }); const n = s.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'wb_write_probe'").get() as { n: number }; s.close(); return n.n === 0 })())

// --- 5. Queries ---------------------------------------------------------------------

console.log("queries")
const summary = Q.usageSummary({ rollupDb: rollupPath, days: 14, now: NOW })
check("summary: exact top-level keys", JSON.stringify(Object.keys(summary)) === JSON.stringify(["window", "freshness", "totals"]), Object.keys(summary))
check("summary: 13 steps, 5 sessions, 1545 tokens", summary.totals.steps === 13 && summary.totals.sessions === 5 && summary.totals.tokens === 1545, summary.totals)
check("summary: cost 0.133 USD", near(summary.totals.costUSD, 0.133, 1e-9), summary.totals.costUSD)
check("summary: 9 tool calls, 4 errors", summary.totals.toolCalls === 9 && summary.totals.toolErrors === 4, summary.totals)
check("summary: freshness has a watermark", summary.freshness.watermark > 0 && summary.freshness.lagMs >= 0, summary.freshness)
const p2 = Q.usageSummary({ rollupDb: rollupPath, days: 14, projectID: "P2", now: NOW })
check("summary: project filter (P2 = s2, s4)", p2.totals.steps === 6 && p2.totals.sessions === 2, p2.totals)

const models = Q.usageModels({ rollupDb: rollupPath, days: 14, now: NOW })
check("models: exact row keys", JSON.stringify(Object.keys(models.rows[0]!).sort()) === JSON.stringify(["attempts", "costUSD", "firstTry", "model", "stepMs", "steps", "tokens", "variant", "wallMin"]), Object.keys(models.rows[0]!))
const high = models.rows.find((r) => r.model === "claude/haiku" && r.variant === "high")!
check("models: claude/haiku#high: 6 steps, 1 attempt, first try 1 of 1", high?.steps === 6 && high?.attempts === 1 && high?.firstTry.k === 1 && high?.firstTry.n === 1, high)
check("models: first-try interval of 1 of 1", near(high?.firstTry.lo, 0.2064, 1e-3) && high?.firstTry.hi === 1, high?.firstTry)
check("models: wall minutes p50 from the ledger close", high?.wallMin.p50 === 6, high?.wallMin)
check("models: cost of the model", near(high?.costUSD, 0.13, 1e-9), high?.costUSD)
check("models: tokens avg is per step with tokens", high?.tokens.total === 150 + 200 + 0 + 0 + 500 + 500, high?.tokens)
const haiku = models.rows.find((r) => r.model === "haiku" && r.variant === "(none)")!
check("models: haiku (no variant): 6 steps, 1 failed attempt", haiku?.steps === 6 && haiku?.attempts === 1 && haiku?.firstTry.k === 0, haiku)
check("models: step p50 and p95 from the histogram", near(haiku?.stepMs.p50, 3000, 300) && near(haiku?.stepMs.p95, 60000, 6000), haiku?.stepMs)
const none = models.rows.find((r) => r.model === "*" || (r.model === "(none)" && r.variant === "(none)"))
check("models: a step without model is kept as (none)", none?.steps === 1, none)
const byTask = Q.usageModels({ rollupDb: rollupPath, days: 14, by: ["model", "variant", "taskClass"], now: NOW })
const bounded = byTask.rows.find((r) => r.taskClass === "bounded-edit" && r.model === "claude/haiku")
check("models by taskClass: the child's steps carry its class", bounded?.steps === 2 && bounded?.attempts === 1, bounded)
const readOnlyRow = byTask.rows.find((r) => r.taskClass === "read-only-investigation")
check("models by taskClass: the explore child", readOnlyRow?.steps === 1 && readOnlyRow?.attempts === 1, readOnlyRow)
check("models: unknown dimension is bad input", (() => { try { Q.usageModels({ rollupDb: rollupPath, days: 14, by: ["nope" as never] }); return false } catch (e) { return (e as { code?: string }).code === "bad-input" } })())

const tools = Q.usageTools({ rollupDb: rollupPath, days: 14, now: NOW })
check("tools: exact row keys", JSON.stringify(Object.keys(tools.rows[0]!).sort()) === JSON.stringify(["calls", "classes", "errorRate", "errors", "ms", "policy", "tool"]), Object.keys(tools.rows[0]!))
const shell = tools.rows.find((r) => r.tool === "shell")!
check("tools: shell 3 calls, 1 policy error", shell?.calls === 3 && shell?.errors === 1 && shell?.policy === 1 && shell?.classes.policy === 1, shell)
const edit = tools.rows.find((r) => r.tool === "edit")!
check("tools: edit: one misuse, total duration 305 ms", edit?.errors === 1 && edit?.classes["tool-misuse"] === 1 && edit?.ms.total === 305, edit)
check("tools: error rate is errors over calls", near(edit?.errorRate, 0.5, 1e-9), edit?.errorRate)
const explore = Q.usageTools({ rollupDb: rollupPath, days: 14, agent: "explore", now: NOW })
check("tools: agent filter keeps the explore sessions", explore.rows.reduce((s, r) => s + r.calls, 0) === 4, explore.rows)

const steps = Q.usageTimeseries({ rollupDb: rollupPath, metric: "steps", days: 14, bucket: "day", now: NOW })
const stepSum = steps.series.reduce((s, x) => s + x.points.reduce((a, p) => a + p[1], 0), 0)
check("timeseries steps: total over days is 13", stepSum === 13 && steps.series[0]?.key === "total", stepSum)
const byModel = Q.usageTimeseries({ rollupDb: rollupPath, metric: "steps", days: 14, bucket: "hour", by: "model", now: NOW })
check("timeseries by model: one series per model", byModel.series.map((s) => s.key).sort().join(",") === "(none),claude/haiku,haiku", byModel.series.map((s) => s.key))
const errs = Q.usageTimeseries({ rollupDb: rollupPath, metric: "toolErrors", days: 14, bucket: "hour", by: "tool", now: NOW })
check("timeseries tool errors by tool: total 4", errs.series.reduce((s, x) => s + x.points.reduce((a, p) => a + p[1], 0), 0) === 4, errs)
check("timeseries: a split that does not apply is bad input", (() => { try { Q.usageTimeseries({ rollupDb: rollupPath, metric: "steps", days: 1, bucket: "hour", by: "tool" as never }); return false } catch (e) { return (e as { code?: string }).code === "bad-input" } })())

const audit = Q.usageAudit({ rollupDb: rollupPath, ledgerDir, days: 14, now: NOW })
check("audit: exact top-level keys", JSON.stringify(Object.keys(audit).sort()) === JSON.stringify(["dupes", "ledgerAttempts", "linkedChildren", "orphans"]), Object.keys(audit))
check("audit: 5 attempts, 3 linked children", audit.ledgerAttempts === 5 && audit.linkedChildren === 3, audit)
check("audit: orphans = no child, and child missing from the rollup", audit.orphans.some((o) => o.attemptID === "r3:1:1" && o.kind === "no-child") && audit.orphans.some((o) => o.attemptID === "r4:1:1" && o.kind === "child-missing"), audit.orphans)
check("audit: dupes = open twice, child linked to two attempts", audit.dupes.some((d) => d.key === "r2:1:1" && d.kind === "open-twice" && d.n === 2) && audit.dupes.some((d) => d.key === "s3" && d.kind === "child-twice" && d.n === 2), audit.dupes)
check("query: a missing rollup is a no-rollup error", (() => { try { Q.usageSummary({ rollupDb: join(root, "missing.sqlite"), days: 1 }); return false } catch (e) { return (e as { code?: string }).code === "no-rollup" } })())

const W = (await import(`${APEX}/daemon/usage-worker.ts`)) as typeof import("../daemon/usage-worker")

// --- 5b. First try counts judged attempts only (METRICS.md §5, 2.5.2) -----------------------

console.log("first try: judged attempts only")
{
  // Child s3 (fixer · claude/haiku#high): u1 judged first try, u2 judged not (verified false), u3 nobody judged.
  const judgedLedger = join(root, "ledger-judged")
  const delivered = (id: string, verified?: boolean) => {
    L.appendLine(judgedLedger, L1({ t: "open", at, attemptID: `${id}:1:1`, rootID: id, stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "bounded-edit", briefLen: 10 }))
    L.appendLine(judgedLedger, L1({ t: "link", at, attemptID: `${id}:1:1`, childSessionID: "s3", role: "fixer", requestedModel: "acp/claude/haiku#high" }))
    L.appendLine(judgedLedger, L1({ t: "close", at, attemptID: `${id}:1:1`, outcome: "delivered", actualModel: "acp/claude/haiku#high", wallMin: 5, blockedMin: 0 }))
    if (verified !== undefined) L.appendLine(judgedLedger, L1({ t: "note", at, attemptID: `${id}:1:1`, verified }))
  }
  delivered("u1", true)
  delivered("u2", false)
  delivered("u3")
  const judgedPath = join(root, "out", "rollup-judged.sqlite")
  const jr = R.rollup({ sourceDb: sourcePath, rollupDb: judgedPath, ledgerDir: judgedLedger, now: NOW })
  check("judged: 3 attempts counted", jr.counted === 3, jr.counted)
  const rowOf = (path: string) => Q.usageModels({ rollupDb: path, days: 14, now: NOW }).rows.find((r) => r.model === "claude/haiku" && r.variant === "high")
  const row = rowOf(judgedPath)
  check("judged: attempts stays the total (3)", row?.attempts === 3, row)
  check("judged: the unjudged attempt is in neither k nor n; the judged-false one is in n only (1 of 2)", row?.firstTry.k === 1 && row?.firstTry.n === 2, row?.firstTry)
  const w12 = Q.wilson(1, 2)
  check("judged: the interval is the one of 1 of 2", row?.firstTry.lo === w12.lo && row?.firstTry.hi === w12.hi, row?.firstTry)
  check("judged: unjudged attempts counted apart (1)", row?.unjudged === 1, row)
  const stored = (() => {
    const db = new Database(judgedPath, { readonly: true })
    try {
      return db.query("SELECT attempt_id, judged, first_try FROM attempt ORDER BY attempt_id").all() as { attempt_id: string; judged: number; first_try: number }[]
    } finally {
      db.close()
    }
  })()
  check("judged: the rollup stores judged and first_try per attempt", JSON.stringify(stored.map((r) => [r.attempt_id, r.judged, r.first_try])) === JSON.stringify([["u1:1:1", 1, 1], ["u2:1:1", 1, 0], ["u3:1:1", 0, 0]]), stored)

  // A rollup written by schema 2 (no `judged`; the unjudged attempt stored as first_try 0), rolled up a moment ago.
  const oldPath = join(root, "out", "rollup-v2.sqlite")
  R.rollup({ sourceDb: sourcePath, rollupDb: oldPath, ledgerDir: judgedLedger, now: NOW })
  {
    const db = new Database(oldPath)
    db.exec(`
      DROP TABLE attempt;
      CREATE TABLE attempt (
        attempt_id TEXT PRIMARY KEY, child_session_id TEXT, at INTEGER NOT NULL, role TEXT, model TEXT, variant TEXT,
        task_class TEXT, outcome TEXT, counted INTEGER NOT NULL, first_try INTEGER NOT NULL, minutes REAL
      );
      UPDATE step_bucket SET steps = steps * 10;
    `)
    const old = db.prepare("INSERT INTO attempt VALUES (?, 's3', ?, 'fixer', 'claude/haiku', 'high', 'bounded-edit', 'delivered', 1, ?, 5)")
    old.run("u1:1:1", at, 1)
    old.run("u2:1:1", at, 0)
    old.run("u3:1:1", at, 0)
    db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema', '2')")
    db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('rolled_at', ?)", [String(NOW)])
    db.close()
  }
  check("old schema: rolledAt says no rollup, so the worker rolls up at once", R.rolledAt(oldPath) === null, R.rolledAt(oldPath))
  const paths = { sourceDb: sourcePath, rollupDb: oldPath, ledgerDir: judgedLedger }
  const rebuilt = W.ensureFresh(paths, 3_600_000, NOW)
  check("old schema: ensureFresh rebuilds it although rolled_at is fresh", rebuilt !== null && rebuilt.counted === 3, rebuilt)
  const after = rowOf(oldPath)
  check("old schema: first try after the rebuild is 1 of 2, attempts 3", after?.firstTry.k === 1 && after?.firstTry.n === 2 && after?.attempts === 3, after)
  const stepsBefore = Q.usageSummary({ rollupDb: judgedPath, days: 14, now: NOW }).totals.steps
  const stepsAfter = Q.usageSummary({ rollupDb: oldPath, days: 14, now: NOW }).totals.steps
  check("old schema: the steps are re-read from the source, not kept", stepsAfter === stepsBefore, [stepsBefore, stepsAfter])
  check("old schema: a second pass is fresh again (no rebuild loop)", W.ensureFresh(paths, 3_600_000, NOW) === null)
}

// --- 5c. Rollup: the whole first-try rule, flagged attempts not judged (2.5.2 review) -------------
console.log("rollup: history and flagged attempts")
{
  const dir = join(root, "ledger-history")
  const put = (id: string, o: { role?: string; closes?: string[] }) => {
    L.appendLine(dir, L1({ t: "open", at, attemptID: `${id}:1:1`, rootID: id, stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "bounded-edit", briefLen: 10 }))
    L.appendLine(dir, L1({ t: "link", at, attemptID: `${id}:1:1`, childSessionID: "s3", role: o.role ?? "fixer", requestedModel: "acp/claude/haiku#high" }))
    for (const outcome of o.closes ?? ["delivered"]) L.appendLine(dir, L1({ t: "close", at, attemptID: `${id}:1:1`, outcome, actualModel: "acp/claude/haiku#high", wallMin: 5, blockedMin: 0, costUSD: 0.2 }))
    L.appendLine(dir, L1({ t: "note", at, attemptID: `${id}:1:1`, verified: true }))
  }
  put("h1", { closes: ["failed", "delivered"] })
  put("h2", { role: "explore" })
  const path = join(root, "out", "rollup-history.sqlite")
  R.rollup({ sourceDb: sourcePath, rollupDb: path, ledgerDir: dir, now: NOW })
  const stored = (() => {
    const db = new Database(path, { readonly: true })
    try {
      return db.query("SELECT attempt_id, counted, judged, first_try FROM attempt ORDER BY attempt_id").all() as { attempt_id: string; counted: number; judged: number; first_try: number }[]
    } finally {
      db.close()
    }
  })()
  check("rollup: failed then delivered is judged, not first", JSON.stringify(stored.find((r) => r.attempt_id === "h1:1:1")) === JSON.stringify({ attempt_id: "h1:1:1", counted: 1, judged: 1, first_try: 0 }), stored)
  check("rollup: a flagged attempt is counted but not judged", JSON.stringify(stored.find((r) => r.attempt_id === "h2:1:1")) === JSON.stringify({ attempt_id: "h2:1:1", counted: 1, judged: 0, first_try: 0 }), stored)
}
// --- 6. statsQuery (daemon worker) on a fixture shaped like OpenCode 2.6.6 -----------------

console.log("stats query")
const statsPath = join(root, "stats-opencode.db")
const stats = new Database(statsPath)
stats.exec(`
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, time_created INTEGER NOT NULL);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
`)
for (const [id, parent] of [["R", null], ["C", "R"], ["G", "C"], ["O", null], ["X", null]] as const) {
  stats.run("INSERT INTO session_v2 (id, parent_id, time_created) VALUES (?, ?, ?)", [id, parent, T0])
}
let msgSeq = 0
const msg = (session: string, type: string, at: number, data: string) => {
  msgSeq++
  stats.run("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)", [`sm${msgSeq}`, session, type, msgSeq, at, at, data])
}
let partOrd = 0
const part = (session: string, at: number, data: string) => {
  partOrd++
  stats.run("INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, 'tool', ?, ?, ?, ?)", [`pm${partOrd}`, session, 0, `call${partOrd}`, at, at, data])
}
const SINCE = NOW - DAY
const tokens = (input: number, output: number, reasoning: number, read: number, write: number) =>
  JSON.stringify({ tokens: { input, output, reasoning, cache: { read, write } } })
// Assistant steps: R 100+50+10+20+5 = 185; C 1+2 = 3; G has only input 7 (missing fields count 0); G also has a row
// whose data is not JSON (not a step: the rollup skips it too).
msg("R", "assistant", SINCE + 1, tokens(100, 50, 10, 20, 5))
msg("C", "assistant", SINCE + 2, tokens(1, 2, 0, 0, 0))
msg("G", "assistant", SINCE + 3, JSON.stringify({ tokens: { input: 7 } }))
msg("G", "assistant", SINCE + 4, "{not json")
msg("O", "assistant", SINCE + 5, tokens(999, 0, 0, 0, 0)) // not requested
msg("R", "assistant", SINCE - 1000, tokens(999, 0, 0, 0, 0)) // before sinceMs
// Person messages: R has 2, C has 1 → corrections = 3 - 1 = 2 for R.
msg("R", "user", SINCE + 6, "{}")
msg("R", "user", SINCE + 7, "{}")
msg("C", "user", SINCE + 8, "{}")
// Tool parts: R completed + error, C completed, G not JSON, R running (not finished), R before sinceMs.
part("R", SINCE + 1, JSON.stringify({ name: "read", state: { status: "completed" } }))
part("R", SINCE + 2, JSON.stringify({ name: "edit", state: { status: "error" } }))
part("C", SINCE + 3, JSON.stringify({ name: "shell", state: { status: "completed" } }))
part("G", SINCE + 4, "{not json")
part("R", SINCE + 5, JSON.stringify({ name: "shell", state: { status: "running" } }))
part("R", SINCE - 1000, JSON.stringify({ name: "shell", state: { status: "error" } }))
// Root X has only tool calls, no steps: it must not appear. O is not requested.
part("X", SINCE + 6, JSON.stringify({ name: "read", state: { status: "completed" } }))
part("O", SINCE + 7, JSON.stringify({ name: "read", state: { status: "error" } }))
stats.close()

const got = W.statsQuery(statsPath, ["R", "X"], SINCE).stats
check("stats: only requested roots with steps appear", JSON.stringify(Object.keys(got)) === JSON.stringify(["R"]), Object.keys(got))
const r = got.R
check("stats: R steps = assistant rows of R, C and G with valid JSON (not the invalid row, not before since)", r?.steps === 3, r)
check("stats: R tokens = 185 + 3 + 7", r?.tokens === 195, r)
check("stats: R tool calls = finished only (read, edit, shell of C); running and old rows excluded", r?.toolCalls === 3, r)
check("stats: R tool errors = 1", r?.toolErrors === 1, r)
check("stats: R corrections = person messages after the first", r?.corrections === 2, r)
check("stats: no since filter returns the pre-window step too", ((): boolean => {
  const all = W.statsQuery(statsPath, ["R"], 0).stats.R
  return all?.steps === 4 && all?.tokens === 1194
})(), W.statsQuery(statsPath, ["R"], 0).stats.R)

// --- 7. bounds on a large database: sessions take the newest SESSIONS_LIMIT, stats aggregate per root ----------

console.log("bounds: large database")
{
  const bigPath = join(root, "big-opencode.db")
  const big = new Database(bigPath)
  big.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, project_id TEXT, directory TEXT, agent TEXT, time_created INTEGER NOT NULL);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
  `)
  const SESSIONS = W.SESSIONS_LIMIT + 100
  const insSession = big.prepare("INSERT INTO session_v2 (id, parent_id, project_id, directory, agent, time_created) VALUES (?, ?, 'P', '/work', 'build', ?)")
  const insMsg = big.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
  const insPart = big.prepare("INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, 0, 'tool', ?, ?, ?, ?)")
  big.exec("BEGIN")
  // Unrelated sessions, the newest last: they fill the table (only the newest SESSIONS_LIMIT are answered).
  for (let i = 0; i < SESSIONS; i++) insSession.run(`S${i}`, null, T0 + i)
  // The tree BIG (root) with child BIGC, older than every unrelated session.
  insSession.run("BIG", null, T0 - DAY)
  insSession.run("BIGC", "BIG", T0 - DAY)
  let seq = 0
  // 1000 steps of BIG (half in the child), 1000 person messages, 1000 finished tools of which 10 errors.
  for (let i = 0; i < 1000; i++) {
    seq++
    insMsg.run(`b${seq}`, i % 2 === 0 ? "BIG" : "BIGC", "assistant", seq, SINCE + i, SINCE + i, tokens(1, 1, 0, 0, 0))
    seq++
    insMsg.run(`b${seq}`, "BIG", "user", seq, SINCE + i, SINCE + i, "{}")
    insPart.run(`bp${i}`, "BIG", `bc${i}`, SINCE + i, SINCE + i, JSON.stringify({ name: "read", state: { status: i < 10 ? "error" : "completed" } }))
  }
  // Filler: 20000 steps of unrelated sessions, none of them in the BIG tree.
  for (let i = 0; i < 20000; i++) {
    seq++
    insMsg.run(`f${seq}`, `S${i % 100}`, "assistant", seq, SINCE + i, SINCE + i, tokens(5, 0, 0, 0, 0))
  }
  big.exec("COMMIT")
  big.close()

  const listed = W.sessionsQuery(bigPath).sessions
  check("sessions: at most SESSIONS_LIMIT rows", listed.length === W.SESSIONS_LIMIT, listed.length)
  check("sessions: the newest are kept (S-newest first, the oldest unrelated one is out)", listed[0]?.id === `S${SESSIONS - 1}` && !listed.some((s) => s.id === "S0"), listed[0])
  check("sessions: reply shape unchanged (id, parentID, projectID, directory)", listed[0]?.projectID === "P" && listed[0]?.directory === "/work" && listed[0]?.parentID === null)

  const tree = W.statsQuery(bigPath, ["BIG"], SINCE).stats.BIG
  check("stats: BIG steps = its own tree only (filler of other sessions not counted)", tree?.steps === 1000, tree)
  check("stats: BIG tokens = 2 per step", tree?.tokens === 2000, tree)
  check("stats: BIG tool calls and errors", tree?.toolCalls === 1000 && tree?.toolErrors === 10, tree)
  check("stats: BIG corrections = person messages after the first", tree?.corrections === 999, tree)
  const many = ["BIG", ...Array.from({ length: 700 }, (_, i) => `NOPE${i}`)]
  const capped = W.statsQuery(bigPath, many, SINCE).stats
  check("stats: more roots than STATS_ROOTS_LIMIT are answered without error, the first ones kept", capped.BIG?.steps === 1000 && Object.keys(capped).length === 1, Object.keys(capped))
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
