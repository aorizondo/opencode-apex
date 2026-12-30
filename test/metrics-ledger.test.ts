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
const after = new AttemptTracker(R, 2222, now, () => false)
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

// --- 2.5.2 recording (plan-2.5.2, lane A, decisions 1 to 7) ---------------------------------

const ledger252 = await import(`${APEX}/core/metrics-ledger.ts`)
const PREFIX = "You are a subagent spawned by another session."
/** A case that throws (a function the code does not have yet) fails instead of stopping the suite. */
const safe = (name: string, fn: () => boolean, detail?: () => unknown) => {
  try {
    const ok = fn()
    check(name, ok, ok ? undefined : detail?.())
  } catch (error) {
    check(name, false, String(error))
  }
}
const viewOf = (tracker: InstanceType<typeof AttemptTracker>, id: string): any => tracker.views().find((view: { attemptID: string }) => view.attemptID === id)
const rowsOf = (folder: string, t: string): any[] => readLedger(folder).filter((line: { t: string }) => line.t === t)
const NOT_ALIVE = () => false

// Decision 1: pairing survives OpenCode's line before the brief.
{
  let at = T0
  const D = join(dir, "pair-prefix")
  const tr = new AttemptTracker(D, 1111, () => at, NOT_ALIVE)
  tr.open({ rootID: ROOT, stepID: 2, parentSessionID: "ses_pp", goalVersion: 1, role: "explore", briefLen: 1, line: { step: 2 } })
  const s3 = tr.open({ rootID: ROOT, stepID: 3, parentSessionID: "ses_pp", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 3 } })
  at += 5_000
  const got = tr.link("ses_pp_c3", { parentSessionID: "ses_pp", firstText: `${PREFIX}\n[step 3] class=bounded-edit — b`, role: "fixer" })
  check("pairing: the mark after OpenCode's first line links by the mark, not by the queue order", got?.attemptID === s3.attemptID, got)
  safe("pairing: the mark is looked for in the first 5 non-empty lines only", () =>
    ledger252.findStepLine(`a\n\nb\nc\nd\n[step 4]`)?.step === 4 && ledger252.findStepLine(`a\nb\nc\nd\ne\n[step 4]`) === null && ledger252.findStepLine("x [step 4]") === null)
  check("pairing: parseStepLine stays strict (first non-empty line only)", parseStepLine(`${PREFIX}\n[step 3]`) === null)
}
{
  let at = T0
  const D = join(dir, "pair-nomark")
  const tr = new AttemptTracker(D, 1111, () => at, NOT_ALIVE)
  tr.open({ rootID: ROOT, stepID: 1, parentSessionID: "ses_two", goalVersion: 1, role: "explore", briefLen: 1, line: { step: 1 } })
  tr.open({ rootID: ROOT, stepID: 2, parentSessionID: "ses_two", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 2 } })
  check("pairing: two entries waiting and no mark → no link", tr.link("ses_two_c", { parentSessionID: "ses_two", firstText: `${PREFIX}\nno mark here`, role: "fixer" }) === undefined)
  tr.open({ rootID: ROOT, stepID: 1, parentSessionID: "ses_old", goalVersion: 1, role: "explore", briefLen: 1, line: { step: 1 } })
  at += 61_000
  check("pairing: one entry waiting, older than 60 s, no mark → no link", tr.link("ses_old_c", { parentSessionID: "ses_old", firstText: "no mark", role: "explore" }) === undefined)
  const fresh = tr.open({ rootID: ROOT, stepID: 7, parentSessionID: "ses_fresh", goalVersion: 1, role: "explore", briefLen: 1, line: { step: 7 } })
  at += 10_000
  check("pairing: one fresh entry and no mark → linked", tr.link("ses_fresh_c", { parentSessionID: "ses_fresh", firstText: "no mark", role: "explore" })?.attemptID === fresh.attemptID)
}
{
  let at = T0
  const D = join(dir, "pair-role")
  const tr = new AttemptTracker(D, 1111, () => at, NOT_ALIVE)
  tr.open({ rootID: ROOT, stepID: 5, parentSessionID: "ses_role", goalVersion: 1, role: "explore", briefLen: 1, line: { step: 5 } })
  at += 1_000
  const second = tr.open({ rootID: ROOT, stepID: 5, parentSessionID: "ses_role", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 5 } })
  const got = tr.link("ses_role_f", { parentSessionID: "ses_role", firstText: `${PREFIX}\n[step 5]`, role: "fixer" })
  check("pairing: the same step waiting twice with two roles links by role", got?.attemptID === second.attemptID, got)
}
// Waiting entries that never get a child.
{
  let at = T0
  const D = join(dir, "pair-drop")
  const tr = new AttemptTracker(D, 1111, () => at, NOT_ALIVE)
  const gone = tr.open({ rootID: ROOT, stepID: 1, parentSessionID: "ses_drop", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 1 }, callID: "call_1" } as never)
  safe("waiting: a subagent call that ends without a child leaves nothing waiting", () => tr.drop("call_1") === true && tr.pending("ses_drop") === false && viewOf(tr, gone.attemptID)?.close?.outcome === "interrupted")
  const late = tr.open({ rootID: ROOT, stepID: 2, parentSessionID: "ses_late", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 2 } })
  at += 10 * MIN + 1_000
  check("waiting: an entry unlinked for 10 minutes is closed interrupted", tr.pending("ses_late") === false && viewOf(tr, late.attemptID)?.close?.outcome === "interrupted", viewOf(tr, late.attemptID))
}
// Decision 7: requested role and model on the open row.
{
  const D = join(dir, "open-role")
  const tr = new AttemptTracker(D, 1111, () => T0, NOT_ALIVE)
  tr.open({ rootID: ROOT, stepID: 1, parentSessionID: "ses_or", goalVersion: 1, role: "fixer", requestedModel: "p/m#high", briefLen: 1, line: { step: 1 } } as never)
  const row = rowsOf(D, "open")[0]
  check("open row: carries the requested role and model", row?.role === "fixer" && row?.requestedModel === "p/m#high", row)
}
// Decision 2: verdicts.
check("parseVerdict: the last verdict line wins over a quoted earlier one",
  JSON.stringify(parseVerdict("The last review said:\n> VERDICT: no-go\n> BLOCKERS: 2\nAll fixed.\nVERDICT: go\nBLOCKERS: 0")) === JSON.stringify({ verdict: "go", blockers: 0 }),
  parseVerdict("The last review said:\n> VERDICT: no-go\n> BLOCKERS: 2\nAll fixed.\nVERDICT: go\nBLOCKERS: 0"))
{
  let at = T0
  const D = join(dir, "verdicts")
  const tr = new AttemptTracker(D, 1111, () => at, NOT_ALIVE)
  const G1 = T0 - 3_600_000
  const G2 = T0
  // An earlier plan of the same root used step 2 too.
  const old = tr.open({ rootID: ROOT, stepID: 2, parentSessionID: "ses_v", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 2 }, planGen: G1 } as never)
  tr.link("ses_v_old", { parentSessionID: "ses_v", firstText: "[step 2]", role: "fixer" })
  at += MIN
  const first = tr.open({ rootID: ROOT, stepID: 2, parentSessionID: "ses_v", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 2 }, planGen: G2 } as never)
  tr.link("ses_v_f1", { parentSessionID: "ses_v", firstText: "[step 2]", role: "fixer" })
  at += MIN
  const again = tr.open({ rootID: ROOT, stepID: 2, parentSessionID: "ses_v", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 2, taskClass: "bounded-edit" }, planGen: G2 } as never)
  tr.link("ses_v_f2", { parentSessionID: "ses_v", firstText: "[step 2]", role: "fixer" })
  check("generation: the attempt number counts re-delegations within the plan; the id keeps its counter", (viewOf(tr, again.attemptID)?.open.attempt === 2 && again.attemptID === `${ROOT}:2:3` && viewOf(tr, first.attemptID)?.open.attempt === 1), [viewOf(tr, first.attemptID)?.open.attempt, viewOf(tr, again.attemptID)?.open.attempt])
  at += MIN
  const review = tr.open({ rootID: ROOT, stepID: 4, parentSessionID: "ses_v", goalVersion: 1, role: "oracle", briefLen: 1, line: { step: 4, taskClass: "review", reviews: 2 }, planGen: G2 } as never)
  tr.link("ses_v_o", { parentSessionID: "ses_v", firstText: "[step 4] class=review reviews=2", role: "oracle" })
  at += MIN
  safe("verdicts: a review with reviews=N writes the verdict on the latest attempt of step N of the same plan", () => {
    const target = tr.verdict("ses_v_o", { verdict: "no-go", blockers: 2 })
    at += MIN
    tr.verdict("ses_v_o", { verdict: "go", blockers: 0 })
    const reviewed = viewOf(tr, again.attemptID)
    return target === again.attemptID && reviewed.reviews.length === 2 && reviewed.reviews[0].verdict === "no-go" && reviewed.reviews[0].by === review.attemptID && reviewed.reviews[0].round === 1 && reviewed.reviews[1].round === 2
  }, () => viewOf(tr, again.attemptID))
  safe("verdicts: no-go then go from one oracle attempt are both kept, in order", () => viewOf(tr, review.attemptID).verdicts.map((item: { verdict: string }) => item.verdict).join() === "no-go,go", () => viewOf(tr, review.attemptID))
  safe("verdicts: an attempt of an earlier plan that reused the number is not touched", () => viewOf(tr, old.attemptID).reviews.length === 0 && viewOf(tr, first.attemptID).reviews.length === 0)
  // A review in a newer plan where step 2 was never delegated finds no target.
  const lone = tr.open({ rootID: ROOT, stepID: 1, parentSessionID: "ses_v", goalVersion: 1, role: "oracle", briefLen: 1, line: { step: 1, taskClass: "review", reviews: 2 }, planGen: G2 + 5 } as never)
  tr.link("ses_v_lone", { parentSessionID: "ses_v", firstText: "[step 1]", role: "oracle" })
  safe("verdicts: a review whose step N has no attempt in its plan reviews nothing", () => tr.verdict("ses_v_lone", { verdict: "no-go", blockers: 1 }) === undefined && viewOf(tr, lone.attemptID).verdicts.length === 1)
  // Only the reporting child's own session id is resolved.
  safe("verdicts: a session id quoted in a report's body is not the reporter", () =>
    ledger252.reporterOf({ text: "I read ses_v_f1's report: it says done.\nVERDICT: no-go\nBLOCKERS: 1", metadata: { source: "subagent", childID: "ses_v_o" } }) === "ses_v_o" &&
    ledger252.reporterOf({ text: "Report.\nAs ses_v_f1 said, done." }) === undefined &&
    ledger252.reporterOf({ text: "ses_child2 report\nNEEDS\nkind: user" }) === "ses_child2")
  check("verdicts: the quoted session's step is not touched", viewOf(tr, first.attemptID).verdicts === undefined || viewOf(tr, first.attemptID).verdicts.length === 0)
  // Decision 3: card key with the generation.
  tr.close(again.attemptID, { outcome: "delivered", blockedMin: 0, actualModel: "p/m" })
  safe("generation: the card key carries root, generation and step", () => {
    tr.card(again.attemptID)
    const card = rowsOf(D, "card").pop()
    return card?.id === `${ROOT}:${G2}:2`
  })
}
// Decisions 4 and 5: member minutes and correction phase.
{
  let at = T0
  const D = join(dir, "minutes")
  const tr = new AttemptTracker(D, 1111, () => at, NOT_ALIVE)
  const ref = tr.open({ rootID: ROOT, stepID: 1, parentSessionID: "ses_m", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 1 } })
  at += MIN
  tr.link("ses_m_c", { parentSessionID: "ses_m", firstText: "[step 1]", role: "fixer" })
  at += 2 * MIN
  safe("correction: a continuation while running carries phase running", () => tr.correction("ses_m_c", "running") === true)
  at += 2 * MIN
  safe("minutes: the first report is recorded", () => tr.reported("ses_m_c") === true)
  at += 10 * MIN
  tr.close(ref.attemptID, { outcome: "delivered", blockedMin: 0, wallMin: 15 })
  at += MIN
  safe("correction: after delivery it carries phase delivered", () => tr.correction("ses_m_c", "delivered") === true)
  at += 5 * MIN
  tr.close(ref.attemptID, { outcome: "delivered", blockedMin: 0, wallMin: 21 })
  const corrections = rowsOf(D, "correction")
  check("correction rows carry the phase", corrections.map((row) => row.phase).join() === "running,delivered", corrections)
  const closes = rowsOf(D, "close")
  check("close row: memberMin runs from the link to the first report; wallMin stays", closes[0]?.memberMin === 4 && closes[1]?.memberMin === 4 && closes[1]?.wallMin === 21, closes)
  safe("view: correction phases and member minutes", () => viewOf(tr, ref.attemptID).correctionPhases.join() === "running,delivered" && viewOf(tr, ref.attemptID).memberMin === 4 && viewOf(tr, ref.attemptID).corrections === 2)
}
// Decision 6: sweep.
{
  const D = join(dir, "sweep-live")
  const other = new AttemptTracker(D, 3333, () => T0, NOT_ALIVE)
  const live = other.open({ rootID: ROOT, stepID: 1, parentSessionID: "ses_s", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 1 } })
  const me = new AttemptTracker(D, 4444, () => T0 + MIN, (pid: number) => pid === 3333)
  check("sweep: an attempt of another live process is left alone", me.sweep() === 0 && viewOf(me, live.attemptID)?.close === undefined)
  const later = new AttemptTracker(D, 5555, () => T0 + 2 * MIN, NOT_ALIVE)
  check("sweep: once that process is gone, its unlinked attempt is closed", later.sweep() === 1 && viewOf(later, live.attemptID)?.close?.outcome === "interrupted")
}
// Rows written by 2.5.1: none of the new fields.
{
  const D = join(dir, "legacy")
  const id = `${ROOT}:3:1`
  const rows = [
    { t: "open", v: 1, at: T0, attemptID: id, rootID: ROOT, stepID: 3, goalVersion: 1, attempt: 1, pid: 1, taskClass: "bounded-edit", briefLen: 9 },
    { t: "link", v: 1, at: T0 + MIN, attemptID: id, childSessionID: "ses_leg", role: "fixer", requestedModel: "p/m" },
    { t: "correction", v: 1, at: T0 + 2 * MIN, attemptID: id },
    { t: "close", v: 1, at: T0 + 7 * MIN, attemptID: id, outcome: "delivered", blockedMin: 0, wallMin: 7 },
    { t: "correction", v: 1, at: T0 + 8 * MIN, attemptID: id },
    { t: "note", v: 1, at: T0 + 9 * MIN, attemptID: id, oracle: { verdict: "no-go", blockers: 1 } },
    { t: "note", v: 1, at: T0 + 10 * MIN, attemptID: id, oracle: { verdict: "go", blockers: 0 } },
    { t: "close", v: 1, at: T0 + 12 * MIN, attemptID: id, outcome: "delivered", blockedMin: 0, wallMin: 12 },
  ]
  for (const row of rows) appendLine(D, row)
  const view: any = mergeAttempts(readLedger(D))[0]
  check("legacy rows load and give a view", view?.attemptID === id && view.close?.wallMin === 12 && view.corrections === 2 && view.oracle?.verdict === "go")
  safe("legacy rows: verdicts kept in order, phases from row order, minutes from link to first close", () =>
    view.verdicts.map((item: { verdict: string }) => item.verdict).join() === "no-go,go" && view.correctionPhases.join() === "running,delivered" && view.memberMin === 6 && view.open.planGen === undefined)
}
// --- 2.5.2: baseline row written when the tiers are saved ------------------------
{
  const D = mkdtempSync(join(tmpdir(), "apex-ledger-baseline-"))
  const tracker = new AttemptTracker(D, 1, () => 1_766_000_000_000)
  let wrote = false
  try {
    wrote = tracker.baseline(["fast", "deep"])
  } catch (error) {
    wrote = false
  }
  const lines = readLedger(D)
  check("baseline: the tier save writes one baseline row with scope tiers", wrote && lines.length === 1 && lines[0].t === "baseline" && lines[0].scope === "tiers" && lines[0].tiers?.join() === "fast,deep" && lines[0].member === undefined, lines)
  check("baseline: the row joins no attempt", mergeAttempts(lines).length === 0)
}
// --- 2.5.2 correction after review: cell key, reviewer targets, bounded caches, member minutes ------------------

{
  // Finding 1: an update applied with a reload keeps 2.5.1's tracker (no `ended`, `drop`…) under the old key.
  const { sharedTracker } = await import(`${APEX}/core/metrics-attempts.ts`)
  const bag = globalThis as any
  const OLD = Symbol.for("apex.metrics.attempts.v1")
  const NEW = Symbol.for("apex.metrics.attempts.v2")
  const savedOld = bag[OLD]
  const savedNew = bag[NEW]
  delete bag[NEW]
  const ref = { attemptID: "upd:1:1", rootID: "upd", stepID: 1, role: "fixer" }
  bag[OLD] = { queues: new Map([["ses_upd", [{ ref, stepID: 1 }]]]), linked: new Map([["ses_upd_old", ref]]), misses: new Set(), swept: true, find: () => undefined }
  const shared: any = sharedTracker()
  check("update without restart: the tracker under the old key is not used", ["ended", "reported", "verdict", "drop", "link", "pending"].every((name) => typeof shared[name] === "function"))
  check("update without restart: a delegation still waiting in the old tracker is taken over", shared.pending("ses_upd") === true && shared.find("ses_upd_old")?.attemptID === "upd:1:1")
  delete bag[NEW]
  if (savedOld === undefined) delete bag[OLD]
  else bag[OLD] = savedOld
  if (savedNew !== undefined) bag[NEW] = savedNew
}
{
  // Finding 3: the reviewed attempt is never a reviewer's attempt of the same step.
  let at = T0
  const D = join(dir, "review-target")
  const tr = new AttemptTracker(D, 1111, () => at, NOT_ALIVE)
  const work = tr.open({ rootID: ROOT, stepID: 2, parentSessionID: "ses_rt", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 2 }, planGen: T0 } as never)
  tr.link("ses_rt_f", { parentSessionID: "ses_rt", firstText: "[step 2]", role: "fixer" })
  at += MIN
  tr.open({ rootID: ROOT, stepID: 2, parentSessionID: "ses_rt", goalVersion: 1, role: "oracle", briefLen: 1, line: { step: 2 }, planGen: T0 } as never)
  tr.link("ses_rt_o1", { parentSessionID: "ses_rt", firstText: "[step 2]", role: "oracle" })
  at += MIN
  tr.open({ rootID: ROOT, stepID: 4, parentSessionID: "ses_rt", goalVersion: 1, role: "oracle", briefLen: 1, line: { step: 4, taskClass: "review", reviews: 2 }, planGen: T0 } as never)
  tr.link("ses_rt_o2", { parentSessionID: "ses_rt", firstText: "[step 4]", role: "oracle" })
  check("verdicts: an earlier reviewer attempt of step N is skipped; the work attempt is reviewed", tr.verdict("ses_rt_o2", { verdict: "go", blockers: 0 }) === work.attemptID)
}
{
  // Finding 4: caches are bounded and the member-minute clocks go at close.
  const { CACHE_MAX } = await import(`${APEX}/core/metrics-attempts.ts`)
  let at = T0
  const D = join(dir, "bounded")
  const tr: any = new AttemptTracker(D, 1111, () => at, NOT_ALIVE)
  for (let index = 0; index < 1500; index++) tr.reported(`ses_stranger_${index}`)
  check("misses: bounded", typeof CACHE_MAX === "number" && tr.misses.size === CACHE_MAX, tr.misses.size)
  const ref = tr.open({ rootID: ROOT, stepID: 1, parentSessionID: "ses_b", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 1 } })
  tr.link("ses_b_c", { parentSessionID: "ses_b", firstText: "[step 1]", role: "fixer" })
  tr.ended("ses_b_c")
  tr.reported("ses_b_c")
  tr.close(ref.attemptID, { outcome: "delivered", blockedMin: 0 })
  check("close: the link time and the child's report and end times are dropped", !tr.linkedAt.has(ref.attemptID) && !tr.reportAt.has("ses_b_c") && !tr.endedAt.has("ses_b_c"))
}
{
  // memberMinutes: the run's end when no report came, and the restart path (link read from the file).
  let at = T0
  const D = join(dir, "member-paths")
  const tr = new AttemptTracker(D, 1111, () => at, NOT_ALIVE)
  const ended = tr.open({ rootID: ROOT, stepID: 1, parentSessionID: "ses_mp", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 1 } })
  tr.link("ses_mp_e", { parentSessionID: "ses_mp", firstText: "[step 1]", role: "fixer" })
  at += 3 * MIN
  tr.ended("ses_mp_e")
  at += 10 * MIN
  tr.close(ended.attemptID, { outcome: "delivered", blockedMin: 0 })
  check("memberMin: with no report, it ends at the run's end", rowsOf(D, "close").find((row) => row.attemptID === ended.attemptID)?.memberMin === 3)
  const restarted = tr.open({ rootID: ROOT, stepID: 2, parentSessionID: "ses_mp", goalVersion: 1, role: "fixer", briefLen: 1, line: { step: 2 } })
  tr.link("ses_mp_r", { parentSessionID: "ses_mp", firstText: "[step 2]", role: "fixer" })
  at += 7 * MIN
  const after = new AttemptTracker(D, 2222, () => at, NOT_ALIVE)
  after.close(restarted.attemptID, { outcome: "delivered", blockedMin: 0 })
  at += 2 * MIN
  after.close(restarted.attemptID, { outcome: "delivered", blockedMin: 0 })
  const closes = rowsOf(D, "close").filter((row) => row.attemptID === restarted.attemptID)
  check("memberMin after a restart: from the link in the file to the close, repeated on a later close", closes.length === 2 && closes[0].memberMin === 7 && closes[1].memberMin === 7, closes)
}
console.log(`\n${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
