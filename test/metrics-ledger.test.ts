/**
 * Attempt ledger (METRICS.md §3, F1): open/link/tune/close lines from simulated events,
 * links that survive a restart, two parallel delegations, blockedMs, rotation and
 * token sums from fake messages.
 * Run: bun test/metrics-ledger.test.ts
 */

import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const {
  parseStepLine,
  sizeOf,
  parseVerdict,
  formatRef,
  sumTokens,
  firstUserText,
  mergeAttempts,
  appendLine,
  readLedger,
  rotateLedger,
  ledgerFile,
  scrubText,
  LINE_MAX_BYTES,
  fingerprint12,
  briefTemplate,
} = await import(`${APEX}/core/metrics-ledger.ts`)
const { AttemptTracker, STALE_OPEN_MS } = await import(`${APEX}/core/metrics-attempts.ts`)
const { createPlan, patchStep, timed, wallMinutes } = await import(`${APEX}/plan.ts`)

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

const dir = mkdtempSync(join(tmpdir(), "apex-metrics-"))
const T0 = Date.UTC(2026, 11, 10, 10, 0, 0)
const MIN = 60_000

// --- [step N] line ---------------------------------------------------------

check("complete mark", JSON.stringify(parseStepLine("[step 4] class=bounded-edit risk=low min=20 — migrar el esquema")) ===
  JSON.stringify({ step: 4, taskClass: "bounded-edit", risk: "low", expectedMin: 20, rationale: "migrar el esquema" }))
check("mark without fields", JSON.stringify(parseStepLine("[step 2]")) === JSON.stringify({ step: 2 }))
check("invalid class and risk are ignored", parseStepLine("[step 1] class=nope risk=huge min=-3")?.taskClass === undefined &&
  parseStepLine("[step 1] class=nope risk=huge min=-3")?.risk === undefined &&
  parseStepLine("[step 1] class=nope risk=huge min=-3")?.expectedMin === undefined)
check("review with reviews=", parseStepLine("[step 5] class=review reviews=3 min=15 -- revisar")?.reviews === 3)
check("rationale at most 120 characters", (parseStepLine(`[step 1] class=visual — ${"x".repeat(300)}`)?.rationale ?? "").length === 120)
check("no mark, no line", parseStepLine("haz algo [step 2]") === null)
check("mark on the first non-empty line", parseStepLine("\n\n[step 3] class=git-ops")?.taskClass === "git-ops")

check("size S up to 10 min", sizeOf(10) === "S" && sizeOf(11) === "M")
check("size M up to 40 min, L after", sizeOf(40) === "M" && sizeOf(41) === "L" && sizeOf(undefined) === undefined)

check("go verdict with 0 blockers", JSON.stringify(parseVerdict("ok\nVERDICT: go\nBLOCKERS: 0")) === JSON.stringify({ verdict: "go", blockers: 0 }))
check("no-go verdict with blockers", JSON.stringify(parseVerdict("VERDICT: no-go\nBLOCKERS: 2")) === JSON.stringify({ verdict: "no-go", blockers: 2 }))
check("no verdict, no data", parseVerdict("sin bloque") === undefined)
check("member format", formatRef({ providerID: "p", id: "m", variant: "high" }) === "p/m#high" && formatRef({ providerID: "p", id: "m" }) === "p/m")

// --- Tokens from fake messages -------------------------------------------

const fake = [
  { type: "user", text: "[step 2] encargo" },
  { type: "assistant", tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 300, write: 40 } }, cost: 0.25 },
  { type: "assistant", tokens: null },
  { type: "assistant", tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.5 },
  { type: "tool", tokens: { input: 999, output: 999, reasoning: 0, cache: { read: 0, write: 0 } } },
]
const sums = sumTokens(fake)
check("sums the completed assistant messages", sums.turns === 2)
check("sums input, output, reasoning and cache", JSON.stringify(sums.tokens) === JSON.stringify({ input: 150, output: 30, reasoning: 5, cacheRead: 300, cacheWrite: 40 }), sums)
check("sums the messages' cost", sums.costUSD === 0.75)
check("no assistant, no tokens", sumTokens([{ type: "user", text: "hola" }]).tokens === undefined)
check("first user message", firstUserText(fake) === "[step 2] encargo")
check("text without a redactor passes as is", scrubText("hola", 300) === "hola")

// --- Attempt lifecycle from simulated events ------------------------------

let clock = T0
const now = () => clock
const ROOT = "rootAAAA11112222"
const A = new AttemptTracker(dir, 1111, now)

const opened = A.open({
  rootID: ROOT,
  stepID: 2,
  parentSessionID: "ses_parent",
  goalVersion: 1,
  role: "fixer",
  briefLen: 420,
  line: { step: 2, taskClass: "bounded-edit", risk: "low", expectedMin: 20, rationale: "migrar esquema" },
})
check("the attempt is numbered 1", opened.attemptID === `${ROOT}:2:1`, opened)

clock += 1 * MIN
const linked = A.link("ses_childA", { parentSessionID: "ses_parent", firstText: "[step 2] class=bounded-edit", role: "fixer", requestedModel: "opencode-go/kimi#medium" })
check("the child links to step 2", linked?.attemptID === opened.attemptID)

clock += 2 * MIN
check("tune writes the escalation line", A.tune("ses_childA", "opencode-go/kimi#medium", "opencode-go/kimi#high", "build") === true)
check("tune of a foreign child writes nothing", A.tune("ses_ajena", "a", "b", "build") === false)
check("NEEDS counts as cost", A.needs("ses_childA", "user") === true)

clock += 5 * MIN
check("delivered close with tokens", A.close(opened.attemptID, {
  outcome: "delivered",
  actualModel: "opencode-go/kimi#high",
  wallMin: 7,
  blockedMin: 0,
  turns: 4,
  tokens: { input: 150, output: 30, reasoning: 5, cacheRead: 300, cacheWrite: 40 },
  costUSD: 0,
}) === true)
check("verification note", A.note(opened.attemptID, { verified: true, verifiedNote: "npm test: 175 ok", closeNote: "migración en dos pasos" }) === true)

const views = A.views()
const v = views.find((view: { attemptID: string }) => view.attemptID === opened.attemptID)
check("an attempt with its lines joined", views.length === 1 && v !== undefined)
check("effective and requested member", v?.role === "fixer" && v?.requestedModel === "opencode-go/kimi#medium" && v?.close?.actualModel === "opencode-go/kimi#high")
check("escalation recorded", v?.tunes.length === 1 && v?.tunes[0].to === "opencode-go/kimi#high")
check("NEEDS recorded", v?.needs.join() === "user")
check("close with tokens and cost 0 (free, not cheap)", v?.close?.outcome === "delivered" && v?.close?.costUSD === 0 && v?.close?.tokens?.input === 150)
check("verification and focus go with the attempt", v?.verified === true && v?.closeNote === "migración en dos pasos")
check("size comes from the minutes", v?.open.size === "M" && v?.open.expectedMin === 20 && v?.open.taskClass === "bounded-edit")

const lines = readFileSync(ledgerFile(dir, T0), "utf8").trim().split("\n")
check("one JSON line per event, with version", lines.length === 6 && lines.every((line) => JSON.parse(line).v === 1), lines.length)
console.log(`  sample: ${lines[0]}`)

// --- Two parallel delegations ---------------------------------------------

const P = "ses_parallel"
const s1 = new AttemptTracker(join(dir, "par"), 1111, now)
s1.open({ rootID: ROOT, stepID: 1, parentSessionID: P, goalVersion: 1, role: "explore", briefLen: 10, line: { step: 1 } })
s1.open({ rootID: ROOT, stepID: 2, parentSessionID: P, goalVersion: 1, role: "fixer", briefLen: 10, line: { step: 2 } })
check("a mark not in the queue is not attributed", s1.link("ses_C", { parentSessionID: P, firstText: "[step 9] ajena", role: "fixer" }) === undefined)
check("the queue still waits for its two children", s1.pending(P) === true)
const b = s1.link("ses_B", { parentSessionID: P, firstText: "[step 2] encargo B", role: "fixer" })
const a = s1.link("ses_A", { parentSessionID: P, firstText: "[step 1] encargo A", role: "explore" })
check("parallel: step 2's child arrives first and gets step 2", b?.stepID === 2 && b.attemptID.endsWith(":2:1"), b)
check("parallel: step 1's child arrives later and gets step 1", a?.stepID === 1 && a.attemptID.endsWith(":1:1"), a)
check("queues empty when linked", s1.pending(P) === false)

// --- Restart: the link survives in the file -----------------------------

const R = join(dir, "restart")
const before = new AttemptTracker(R, 1111, now)
const r3 = before.open({ rootID: ROOT, stepID: 3, parentSessionID: P, goalVersion: 1, role: "fixer", briefLen: 10, line: { step: 3, expectedMin: 5 } })
before.link("ses_D", { parentSessionID: P, firstText: "[step 3]", role: "fixer" })
const orphan = before.open({ rootID: ROOT, stepID: 4, parentSessionID: P, goalVersion: 1, role: "fixer", briefLen: 10, line: { step: 4 } })

// Restart: new instance, another PID, empty memory.
const after = new AttemptTracker(R, 2222, now)
const found = after.find("ses_D")
check("after restart, the linked child is recovered from the file", found?.attemptID === r3.attemptID && found?.stepID === 3, found)
check("after restart, an unknown child is not ours", after.find("ses_X") === undefined)
check("after restart, a delegation without a child is no longer queued", after.pending(P) === false)
check("startup closes the orphan from another process", after.sweep() === 1)
const swept = after.views().find((view: { attemptID: string }) => view.attemptID === orphan.attemptID)
check("the orphan is left interrupted", swept?.close?.outcome === "interrupted")
const kept = after.views().find((view: { attemptID: string }) => view.attemptID === r3.attemptID)
check("the linked attempt stays open and closes with its child", kept !== undefined && kept.close === undefined)
check("that close arrives after the restart", after.close(r3.attemptID, { outcome: "delivered", blockedMin: 0 }) === true)
check("sweepOnce runs only once per process", after.sweepOnce() === true && after.sweepOnce() === false)

// --- blockedMs and wallMin -----------------------------------------------------

let plan = createPlan({ goal: "g", steps: [{ title: "uno" }] }, 0)
plan = patchStep(plan, 1, { status: "in-progress" }, 1_000)
plan = patchStep(plan, 1, { status: "blocked", note: "user" }, 2_000)
plan = patchStep(plan, 1, { status: "in-progress", note: undefined }, 5_000)
check("blockedMs adds the blocked time on exit", plan.steps[0].blockedMs === 3_000 && plan.steps[0].blockedAt === undefined, plan.steps[0])
plan = patchStep(plan, 1, { status: "delivered" }, 9_000)
check("wallMin descuenta blockedMs: (9000-1000-3000) ms", Math.abs((wallMinutes(plan.steps[0]) ?? -1) - 5_000 / MIN) < 1e-9, wallMinutes(plan.steps[0]))
check("no times, no minutes", wallMinutes(createPlan({ goal: "g", steps: [{ title: "x" }] }, 0).steps[0]) === undefined)
const direct = timed({ id: 9, title: "t", status: "blocked", blockedAt: 100, updatedAt: 0 }, "in-progress", 400)
check("timed closes the ongoing block", direct.blockedMs === 300 && direct.blockedAt === undefined)

// --- Rotation and retention -----------------------------------------------------

const R2 = join(dir, "rotation")
const jan = Date.UTC(2026, 0, 15, 12)
const nov25 = Date.UTC(2025, 10, 3, 12)
const decNow = Date.UTC(2026, 11, 10, 12)
const rot = new AttemptTracker(R2, 1111, () => nov25)
rot.close("old:1:1", { outcome: "delivered", blockedMin: 0 })
new AttemptTracker(R2, 1111, () => jan).close("jan:1:1", { outcome: "delivered", blockedMin: 0 })
new AttemptTracker(R2, 1111, () => decNow).close("dec:1:1", { outcome: "delivered", blockedMin: 0 })
const removed = rotateLedger(R2, decNow)
check("12-month retention: deletes the month before the last year", removed.join() === "ledger-2025-11.jsonl", removed)
check("months within retention are kept", readdirSync(R2).sort().join() === "ledger-2026-01.jsonl,ledger-2026-12.jsonl", readdirSync(R2))

// Attempt crossing the month change: open in January, close in February.
const X = join(dir, "cross")
const endJan = Date.UTC(2026, 0, 31, 23, 59)
const cross = new AttemptTracker(X, 1111, () => endJan)
const cr = cross.open({ rootID: "crossroot", stepID: 1, parentSessionID: "ses_x", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 1 } })
new AttemptTracker(X, 1111, () => endJan + 3 * MIN).close(cr.attemptID, { outcome: "delivered", blockedMin: 0 })
check("a close in another month joins the attempt", mergeAttempts(readLedger(X)).find((view: { attemptID: string }) => view.attemptID === cr.attemptID)?.close?.outcome === "delivered")
check("each line goes to its month's file", readdirSync(X).sort().join() === "ledger-2026-01.jsonl,ledger-2026-02.jsonl", readdirSync(X))

// Line above 2 KB: rejected, not split.
let oversize = false
try {
  appendLine(X, { t: "note", v: 1, at: T0, attemptID: "big", closeNote: "x".repeat(LINE_MAX_BYTES) })
} catch {
  oversize = true
}
check("a line over 2 KB is rejected", oversize && LINE_MAX_BYTES === 2048)

// Tail of a broken file: the truncated line is skipped and the others are read.
writeFileSync(join(X, "ledger-2026-02.jsonl"), `${readFileSync(join(X, "ledger-2026-02.jsonl"), "utf8")}{"t":"clo`, "utf8")
check("a truncated line does not break reading", readLedger(X).length >= 2)

check("the orphan threshold is 24 h", STALE_OPEN_MS === 24 * 60 * MIN)

// --- Fingerprints (promptHash, briefTpl, catalogFP) -----------------------------

check("fingerprint: 12 hex, stable, different for different text", /^[0-9a-f]{12}$/.test(fingerprint12("prompt")) && fingerprint12("prompt") === fingerprint12("prompt") && fingerprint12("prompt") !== fingerprint12("prompt "))
const STEP = "[step 3] class=bounded-edit risk=medium min=60 — record what the metrics need"
check("briefTpl: 12 hex", /^[0-9a-f]{12}$/.test(briefTemplate(STEP) ?? ""))
check("briefTpl: no brief, no template", briefTemplate(undefined) === undefined && briefTemplate("\n  \n") === undefined)
check("briefTpl: only the first non-empty line counts", briefTemplate("\n\n[step 3] class=bounded-edit\nthe rest of the brief changes a lot") === briefTemplate("[step 3] class=bounded-edit"))
check("briefTpl: the step number is dropped", briefTemplate("[step 3] class=bounded-edit") === briefTemplate("[step 17] class=bounded-edit"))
check("briefTpl: numbers become #, so a count or a line changes nothing", briefTemplate("fix line 42 in a.ts") === briefTemplate("fix line 7 in a.ts"))
check("briefTpl: the rationale (free text after the dash) is cut", briefTemplate(STEP) === briefTemplate("[step 9] class=bounded-edit risk=medium min=20 -- something else entirely"))
check("briefTpl: case and spacing are normalised", briefTemplate("Fix   THE bug") === briefTemplate("fix the bug"))
check("briefTpl: a different class is a different template", briefTemplate("[step 3] class=bounded-edit") !== briefTemplate("[step 3] class=review"))
check("briefTpl: hyphens inside words do not cut", briefTemplate("[step 1] class=bounded-edit") !== briefTemplate("[step 1] class=bounded"))

console.log(`\n${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
