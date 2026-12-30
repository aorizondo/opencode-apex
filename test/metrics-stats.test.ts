/**
 * Swarm figures (METRICS.md §5–§9, F2): first-try rule, Beta intervals, calibration, `k of n`
 * tables, segments as views, baseline cut, advice by class/size/keywords, the ledger cache and
 * the 50 ms latency target. Fixture ledger written through appendLine (the F1 writer).
 * Run: bun test/metrics-stats.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const L = await import(`${APEX}/core/metrics-ledger.ts`)
const S = await import(`${APEX}/core/metrics-stats.ts`)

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

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 10, 12)
const dir = mkdtempSync(join(tmpdir(), "apex-stats-"))
let seq = 0

/** One closed, linked attempt written to the fixture ledger. */
function attempt(o: {
  role: string
  model: string
  cls: string
  expected?: number
  wall?: number
  first?: boolean
  daysAgo?: number
  tunes?: number
  rationale?: string
  promptHash?: string
  outcome?: string
  folder?: string
}) {
  seq++
  const at = NOW - (o.daysAgo ?? 1) * DAY - seq * 1000
  const rootID = `root${seq}`
  const attemptID = `${rootID}:1:1`
  const target = o.folder ?? dir
  L.appendLine(target, {
    t: "open", v: 1, at, attemptID, rootID, stepID: 1, goalVersion: 1, attempt: 1, pid: 1, planGen: 1,
    taskClass: o.cls,
    ...(o.expected !== undefined ? { expectedMin: o.expected, size: L.sizeOf(o.expected) } : {}),
    rationale: o.rationale ?? "",
    briefLen: 10,
    ...(o.promptHash ? { promptHash: o.promptHash } : {}),
  })
  L.appendLine(target, { t: "link", v: 1, at: at + 1, attemptID, childSessionID: `ses${seq}`, role: o.role, requestedModel: o.model })
  for (let i = 0; i < (o.tunes ?? 0); i++) L.appendLine(target, { t: "tune", v: 1, at: at + 1, attemptID, from: o.model, to: "p/z", by: "build" })
  L.appendLine(target, {
    t: "close", v: 1, at: at + 2, attemptID, outcome: o.outcome ?? "delivered", actualModel: o.model,
    wallMin: o.wall ?? 14, blockedMin: 0, costUSD: 0.1,
  })
  L.appendLine(target, { t: "note", v: 1, at: at + 3, attemptID, verified: o.first !== false })
}

// --- Beta, posterior and calibration -------------------------------------------

check("Beta(1,1) median is one half", Math.abs(S.betaQuantile(0.5, 1, 1) - 0.5) < 1e-9)
check("Beta quantiles are symmetric", Math.abs(S.betaQuantile(0.1, 4, 7) - (1 - S.betaQuantile(0.9, 7, 4))) < 1e-6)
const p912 = S.posterior(9, 12, 0.7)
check("80 % interval of 9 of 12 brackets the rate", p912.lo < 9 / 12 && p912.hi > 9 / 12 && p912.lo > 0 && p912.hi < 1, p912)
check("calibration of a perfect estimate is 1", Math.abs((S.cellOf([{ first: true, minutes: 20, expected: 20, tunes: 0, segments: {} }, { first: false, minutes: 20, expected: 20, tunes: 0, segments: {} }], 0.5).calib ?? 0) - 1) < 1e-9)
check("confidence labels of §8", S.confidenceOf(1) === "prior" && S.confidenceOf(3) === "low" && S.confidenceOf(7) === "medium" && S.confidenceOf(12, { lo: 0.8 }, { hi: 0.5 }) === "high" && S.confidenceOf(12, { lo: 0.5 }, { hi: 0.6 }) === "medium")

// --- Fixture ---------------------------------------------------------------------

for (let i = 0; i < 9; i++) attempt({ role: "fixer", model: "p/m#high", cls: "bounded-edit", expected: 20, wall: 14, rationale: "migrate schema table", daysAgo: 2 + i })
for (let i = 0; i < 3; i++) attempt({ role: "fixer", model: "p/m#high", cls: "bounded-edit", expected: 20, wall: 14, first: false, rationale: "migrate schema table", daysAgo: 12 + i })
attempt({ role: "explore", model: "p/x", cls: "bounded-edit", expected: 20, wall: 9, first: true, daysAgo: 5 })
for (let i = 0; i < 3; i++) attempt({ role: "explore", model: "p/x", cls: "bounded-edit", expected: 20, wall: 9, first: false, tunes: 1, daysAgo: 6 + i })
for (let i = 0; i < 5; i++) attempt({ role: "fixer", model: "p/m#high", cls: "bounded-edit", expected: 60, wall: 50, first: false, daysAgo: 20 + i })
attempt({ role: "fixer", model: "p/o#low", cls: "git-ops", expected: 5, wall: 4, daysAgo: 3 })
attempt({ role: "fixer", model: "p/m#high", cls: "read-only-investigation", expected: 5, wall: 4, daysAgo: 3 })
for (let i = 0; i < 16; i++) attempt({ role: "explore", model: "p/y", cls: "visual", expected: 10, wall: 10, daysAgo: 1 + i })
attempt({ role: "fixer", model: "p/m#high", cls: "bounded-edit", expected: 20, wall: 12, outcome: "interrupted", daysAgo: 4 })

const cache = new S.LedgerCache(dir)
const snap = cache.get()
const items = S.doneList(snap.views, snap.baselines, NOW)

check("first try needs verified, no corrections, no escalations", items.filter((d: any) => d.cls === "bounded-edit" && d.first).length === 10, items.length)
check("an interrupted attempt is not counted", items.every((d: any) => d.attemptID !== undefined) && items.filter((d: any) => d.label === "fixer · p/m#high" && d.cls === "bounded-edit").length === 9 + 3 + 5 + 0)
check("a tune is an escalation, not first try", items.filter((d: any) => d.label === "explore · p/x" && d.first).length === 1 && items.filter((d: any) => d.label === "explore · p/x").every((d: any, i: number) => i === 0 || d.tunes === 1))

// --- /apex-swarm stats ----------------------------------------------------------

const table = S.renderSwarmStats(items, { days: 30 })
check("stats table has the §9 columns", ["member", "class", "tasks", "first try", "escalations", "median min", "cost", "calibration"].every((h) => table.includes(h)))
check("stats shows k of n with interval", table.includes("1 of 4 [") && table.includes(" %]"), table)
check("stats shows the class baseline", table.includes("(base)"))
check("stats warns below 15 attempts", table.includes("With n < 15"))
check("stats reads calibration as real over estimate", table.includes("×") && table.includes("real = N×"))
const withSegment = S.renderSwarmStats(items, { days: 30, segment: "prompt" })
check("segment is a view under each member", withSegment.includes("↳ no data"), withSegment)
check("empty window says so", S.renderSwarmStats([], { days: 7 }).includes("No closed attempts"))
check("class filter keeps one class", S.renderSwarmStats(items.filter((d: any) => d.cls === "visual"), { days: 30, cls: "visual" }).includes("class visual") && !S.renderSwarmStats(items.filter((d: any) => d.cls === "visual"), { days: 30 }).includes("bounded-edit"))
check("days window drops old attempts", S.doneList(snap.views, snap.baselines, NOW, 7).length < items.length)

check("command: stats with options", S.swarmCommand("stats class=bounded-edit days=30", cache, NOW).includes("class bounded-edit"))
check("command: bad option is refused", S.swarmCommand("stats class=nope", cache, NOW).includes("Invalid option"))
check("command: no argument is stats", S.swarmCommand("", cache, NOW).includes("[apex · swarm]"))
check("command: ambiguous member is refused", S.swarmCommand("baseline fixer", cache, NOW).includes("matches"))
check("command: unknown member is refused", S.swarmCommand("baseline nadie", cache, NOW).includes("No member"))

// --- apex_swarm_advice ----------------------------------------------------------

// Sizes: S, M, L are adjacent in pairs (S~M, M~L). M-queries take S-free M and L attempts: fixer 9 of 17, explore 1 of 4.
const advice = S.adviceReport({ class: "bounded-edit", size: "M", keywords: "migrate schema table" }, cache, NOW)
// 2.5.2: fixer 9 of 17 against explore 1 of 4 overlap at 80 %, so no lean (decision 11; the lean cases are below).
check("advice: members as k of n, no lean while the intervals overlap", advice.startsWith("[apex · swarm] bounded-edit/M") && advice.includes("fixer · p/m#high: 9 of 17 first-try") && advice.includes("no lean: 80% intervals overlap"), advice)
check("advice: keywords mark similar attempts", /12 similar/.test(advice) && advice.includes("21 closed"), advice)
check("advice: size adjacency keeps M and L away from S", S.adviceReport({ class: "bounded-edit", size: "S" }, cache, NOW).includes("bounded-edit/S (S and adjacent), last 30 days: 16 closed"))
check("advice: under 15 per member, no lean", S.adviceReport({ class: "bounded-edit", size: "S" }, cache, NOW).includes("no lean"))
check("advice: class filter", !S.adviceReport({ class: "read-only-investigation", size: "S" }, cache, NOW).includes("bounded-edit"))
check("advice: no data says so", S.adviceReport({ class: "external-research" }, cache, NOW).includes("no closed attempts"))
const lean = S.adviceReport({ class: "visual" }, cache, NOW)
check("advice: one member alone gets no lean, whatever its n", lean.includes("no lean: no other member to compare") && lean.includes("explore · p/y: 16 of 16"), lean)
check("advice: bad class and size are answered, not thrown", S.adviceReport({ class: "nope" }, cache, NOW).startsWith("Unknown class") && S.adviceReport({ class: "git-ops", size: "XL" }, cache, NOW).startsWith("Unknown size"))
check("advice: text is under the model budget", advice.length < 600, advice.length)

// --- Cache -----------------------------------------------------------------------

const again = cache.get()
check("cache: unchanged files are not reread", again === snap)
attempt({ role: "explore", model: "p/x", cls: "visual", expected: 10, wall: 10, daysAgo: 1 })
const fresh = cache.get()
check("cache: an appended line is seen on the next call", fresh !== snap && fresh.views.length === snap.views.length + 1)

const started = performance.now()
for (let i = 0; i < 30; i++) S.adviceReport({ class: "bounded-edit", size: "M", keywords: "migrate schema table" }, cache, NOW)
const perCall = (performance.now() - started) / 30
check("advice answers in under 50 ms per call", perCall < 50, `${perCall.toFixed(2)} ms`)

// --- Baseline --------------------------------------------------------------------

const before = S.doneList(cache.get().views, cache.get().baselines, NOW).filter((d: any) => d.label === "explore · p/x").length
const set = S.swarmCommand("baseline explore p/x", cache, NOW)
check("baseline: confirmed and written", set.includes("Baseline of explore"), set)
const after = cache.get()
check("baseline: one line in the ledger", after.baselines.length === 1 && after.baselines[0].member === "explore|p/x|")
check("baseline: earlier attempts stop counting for that member", S.doneList(after.views, after.baselines, NOW).filter((d: any) => d.label === "explore · p/x").length === 0 && before > 0)
check("baseline: other members keep their history", S.doneList(after.views, after.baselines, NOW).some((d: any) => d.label === "fixer · p/m#high"))

// --- Latency with a larger ledger (2000 lines) ---------------------------------

const big = mkdtempSync(join(tmpdir(), "apex-stats-big-"))
for (let i = 0; i < 400; i++) attempt({ role: i % 2 ? "fixer" : "explore", model: "p/m#high", cls: "bounded-edit", expected: 20, wall: 12, rationale: `task ${i} migrate schema`, folder: big, daysAgo: 1 + (i % 60) })
const bigCache = new S.LedgerCache(big)
S.adviceReport({ class: "bounded-edit", size: "M", keywords: "migrate" }, bigCache, NOW)
const t0 = performance.now()
for (let i = 0; i < 20; i++) S.adviceReport({ class: "bounded-edit", size: "M", keywords: "migrate schema" }, bigCache, NOW)
const big50 = (performance.now() - t0) / 20
check("advice under 50 ms on a 400-attempt ledger", big50 < 50, `${big50.toFixed(2)} ms`)

// --- 2.5.2 aggregation (plan-2.5.2 decisions 8 to 14) -----------------------------

const A = await import(`${APEX}/core/metrics-attempts.ts`)
const MIN = 60_000
const safe = (name: string, fn: () => boolean, detail?: () => unknown) => {
  try {
    check(name, fn(), detail?.())
  } catch (error) {
    check(name, false, String(error))
  }
}
let rseq = 0
/** One attempt from raw rows: open, link, tune, corrections, closes, extra notes, then the `verified` note. */
function raw(folder: string, o: {
  role?: string
  openRole?: string
  model?: string
  actual?: string
  cls?: string
  expected?: number
  daysAgo?: number
  linkAfterMs?: number
  planGen?: number | null
  verified?: boolean | null
  notes?: object[]
  closes?: string[]
  corrections?: string[]
  tune?: [string, string]
  reviews?: number
  stepID?: number
  rootID?: string
  memberMin?: number
  needs?: string[]
  costUSD?: number
}): string {
  rseq++
  const at = NOW - (o.daysAgo ?? 1) * DAY - rseq * 1000
  const rootID = o.rootID ?? `raw${rseq}`
  const stepID = o.stepID ?? 1
  const attemptID = `${rootID}:${stepID}:${rseq}`
  const role = o.role ?? "fixer"
  const model = o.model ?? "p/a#high"
  L.appendLine(folder, {
    t: "open", v: 1, at, attemptID, rootID, stepID, goalVersion: 1, attempt: 1, pid: 1,
    ...(o.planGen === null ? {} : { planGen: o.planGen ?? 1 }),
    ...(o.openRole ? { role: o.openRole } : {}),
    taskClass: o.cls ?? "bounded-edit",
    expectedMin: o.expected ?? 20, size: L.sizeOf(o.expected ?? 20),
    ...(o.reviews ? { reviews: o.reviews } : {}),
    rationale: "", briefLen: 10,
  })
  L.appendLine(folder, { t: "link", v: 1, at: at + (o.linkAfterMs ?? 1000), attemptID, childSessionID: `rses${rseq}`, role, requestedModel: model })
  if (o.tune) L.appendLine(folder, { t: "tune", v: 1, at: at + 2000, attemptID, from: o.tune[0], to: o.tune[1], by: "build" })
  for (const kind of o.needs ?? []) L.appendLine(folder, { t: "needs", v: 1, at: at + 2500, attemptID, kind })
  for (const phase of o.corrections ?? []) L.appendLine(folder, { t: "correction", v: 1, at: at + 3000, attemptID, phase })
  for (const [i, outcome] of (o.closes ?? ["delivered"]).entries())
    L.appendLine(folder, { t: "close", v: 1, at: at + 4000 + i, attemptID, outcome, actualModel: o.actual ?? model, wallMin: 30, memberMin: o.memberMin ?? 6, blockedMin: 0, costUSD: o.costUSD ?? 0.1 })
  for (const note of o.notes ?? []) L.appendLine(folder, { t: "note", v: 1, at: at + 5000, attemptID, ...note })
  if (o.verified !== null) L.appendLine(folder, { t: "note", v: 1, at: at + 6000, attemptID, verified: o.verified ?? true })
  return attemptID
}
const doneOf = (folder: string) => {
  const s = new S.LedgerCache(folder).get()
  return S.doneList(s.views, s.baselines, NOW, undefined, s.history)
}
const byID = (list: any[], id: string) => list.find((d: any) => d.attemptID === id)

console.log("\n2.5.2 aggregation")

// Decision 8: unjudged.
const fUn = mkdtempSync(join(tmpdir(), "apex-stats-unjudged-"))
const unID = raw(fUn, { verified: null })
raw(fUn, {})
raw(fUn, { verified: false })
safe("unjudged: no verified is neither first nor failed", () => byID(doneOf(fUn), unID)?.first === undefined, () => byID(doneOf(fUn), unID))
safe("unjudged: k of n leaves it out", () => {
  const c = S.cellOf(doneOf(fUn), 0.5)
  return c.n === 2 && c.k === 1 && c.unjudged === 1
}, () => S.cellOf(doneOf(fUn), 0.5))
safe("unjudged: advice prints it as its own count", () => /1 of 2 first-try[^\n]*1 unjudged/.test(S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fUn), NOW)), () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fUn), NOW))

// Decision 9: the initial member.
const fTune = mkdtempSync(join(tmpdir(), "apex-stats-tune-"))
const tuneID = raw(fTune, { model: "p/small#low", actual: "p/big#high", tune: ["p/small#low", "p/big#high"], memberMin: 9 })
safe("tune: first-try is charged to the member it started on, not to the target", () => {
  const d = byID(doneOf(fTune), tuneID)
  return d?.member === "fixer|p/small|low" && d.first === false && d.effective === "fixer|p/big|high"
}, () => byID(doneOf(fTune), tuneID))

// Decision 10: reviewers.
const fRev = mkdtempSync(join(tmpdir(), "apex-stats-review-"))
const targetID = raw(fRev, { rootID: "rv", stepID: 3, daysAgo: 2 })
const oracleID = raw(fRev, { rootID: "rv", stepID: 4, role: "oracle", model: "p/o#high", cls: "review", reviews: 3, notes: [{ oracle: { verdict: "no-go", blockers: 2 } }] })
L.appendLine(fRev, { t: "note", v: 1, at: NOW - DAY, attemptID: targetID, review: { verdict: "no-go", blockers: 2, by: oracleID, round: 1 } })
safe("reviewer: no first-try of its own", () => byID(doneOf(fRev), oracleID)?.first === undefined && byID(doneOf(fRev), oracleID)?.reviewer === true, () => byID(doneOf(fRev), oracleID))
safe("reviewer: a correct no-go does not lower anything of the reviewer's; the line has n, go and no-go", () => {
  const text = S.adviceReport({ class: "review" }, new S.LedgerCache(fRev), NOW)
  const line = text.split("\n").find((l: string) => l.startsWith("oracle · p/o#high")) ?? ""
  return !line.includes("first-try") && line.includes("n 1") && line.includes("go 0") && line.includes("no-go 1")
}, () => S.adviceReport({ class: "review" }, new S.LedgerCache(fRev), NOW))

// Decision 8: the first verdict received.
safe("review: a no-go as the first verdict received makes the reviewed attempt not first", () => byID(doneOf(fRev), targetID)?.first === false, () => byID(doneOf(fRev), targetID))
const fRev2 = mkdtempSync(join(tmpdir(), "apex-stats-review2-"))
const goFirst = raw(fRev2, { rootID: "g", stepID: 1, notes: [{ review: { verdict: "go", blockers: 0, by: "x:2:1", round: 1 } }, { review: { verdict: "no-go", blockers: 1, by: "x:2:2", round: 2 } }] })
safe("review: a go first and a no-go later leaves it accepted at first review", () => {
  return byID(doneOf(fRev2), goFirst)?.first === true && byID(doneOf(fRev2), goFirst)?.firstReview === "go"
}, () => byID(doneOf(fRev2), goFirst))
safe("review: accepted at first review counted over reviewed steps", () => S.adviceReport({ class: "review" }, new S.LedgerCache(fRev), NOW).includes("accepted at first review: 0 of 1"), () => S.adviceReport({ class: "review" }, new S.LedgerCache(fRev), NOW))

// Decision 8: corrections, failures, verified.
const fCorr = mkdtempSync(join(tmpdir(), "apex-stats-corr-"))
const running = raw(fCorr, { corrections: ["running"] })
const delivered = raw(fCorr, { corrections: ["delivered"] })
const failedThen = raw(fCorr, { closes: ["failed", "delivered"] })
const flipped = raw(fCorr, { notes: [{ verified: false }] })
safe("correction in phase running does not count against first-try", () => byID(doneOf(fCorr), running)?.first === true, () => byID(doneOf(fCorr), running))
safe("correction in phase delivered does", () => byID(doneOf(fCorr), delivered)?.first === false)
safe("failed then delivered is not first", () => byID(doneOf(fCorr), failedThen)?.first === false, () => byID(doneOf(fCorr), failedThen))
safe("verified false then true is not first", () => byID(doneOf(fCorr), flipped)?.first === false, () => byID(doneOf(fCorr), flipped))

// Decision 11: lean and order.
const fLean = mkdtempSync(join(tmpdir(), "apex-stats-lean-"))
for (let i = 0; i < 18; i++) raw(fLean, { model: "p/a#high" })
for (let i = 0; i < 18; i++) raw(fLean, { model: "p/b#high", verified: i < 2 })
const fOver = mkdtempSync(join(tmpdir(), "apex-stats-over-"))
for (let i = 0; i < 16; i++) raw(fOver, { model: "p/a#high", verified: i < 10 })
for (let i = 0; i < 16; i++) raw(fOver, { model: "p/b#high", verified: i < 8 })
safe("lean: given when n >= 15 and the intervals do not overlap", () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fLean), NOW).includes("lean: fixer · p/a#high"), () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fLean), NOW))
safe("lean: none when the intervals overlap, though n >= 15", () => {
  const text = S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fOver), NOW)
  return text.includes("no lean") && !text.includes("lean: fixer")
}, () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fOver), NOW))
const fOrder = mkdtempSync(join(tmpdir(), "apex-stats-order-"))
raw(fOrder, { model: "p/c#high" })
for (let i = 0; i < 6; i++) raw(fOrder, { model: "p/d#high", verified: i < 4 })
safe("order: a member with n >= 5 is listed before a member with 1 of 1", () => {
  const text = S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fOrder), NOW)
  return text.indexOf("fixer · p/d#high") > 0 && text.indexOf("fixer · p/d#high") < text.indexOf("fixer · p/c#high")
}, () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fOrder), NOW))
safe("header: the size filter is this size and adjacent", () => S.adviceReport({ class: "bounded-edit", size: "M" }, new S.LedgerCache(fOrder), NOW).includes("M and adjacent"))
const fNeeds = mkdtempSync(join(tmpdir(), "apex-stats-needs-"))
raw(fNeeds, { needs: ["permission"] })
safe("member line shows its NEEDS count", () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fNeeds), NOW).includes("1 NEEDS"), () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fNeeds), NOW))

// Decision 12: window and baseline.
const fWin = mkdtempSync(join(tmpdir(), "apex-stats-window-"))
raw(fWin, { daysAgo: 40 })
raw(fWin, { daysAgo: 2 })
safe("window: an attempt older than 30 days is not counted, and the header names the window", () => {
  const text = S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fWin), NOW)
  return text.includes("last 30 days") && text.includes(": 1 closed")
}, () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fWin), NOW))
const fBase = mkdtempSync(join(tmpdir(), "apex-stats-base-"))
for (let i = 0; i < 2; i++) raw(fBase, { daysAgo: 10 })
safe("baseline: saving the tiers writes a baseline row", () => new A.AttemptTracker(fBase, 1, () => NOW - 5 * DAY).baseline(["fast"]) === true)
for (let i = 0; i < 3; i++) raw(fBase, { daysAgo: 2 })
safe("baseline: attempts since the last baseline row are counted apart", () => {
  const text = S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fBase), NOW)
  return text.includes("5 closed") && text.includes("3 since tiers saved")
}, () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fBase), NOW))
safe("baseline: a tiers row does not cut any member's history", () => doneOf(fBase).length === 5)

// Decision 13: flagged history.
const fFlag = mkdtempSync(join(tmpdir(), "apex-stats-flag-"))
raw(fFlag, {})
raw(fFlag, {})
const late = raw(fFlag, { linkAfterMs: 121_000, planGen: null })
const mismatch = raw(fFlag, { openRole: "explore" })
const legacy = raw(fFlag, { planGen: null, role: "explore" })
safe("flagged: each kind is marked", () => byID(doneOf(fFlag), late)?.flag === "late-link" && byID(doneOf(fFlag), mismatch)?.flag === "role-mismatch" && byID(doneOf(fFlag), legacy)?.flag === "class-role", () => doneOf(fFlag).map((d: any) => d.flag))
safe("flagged: left out of advice and counted on their own line", () => {
  const text = S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fFlag), NOW)
  return text.includes(": 2 closed") && /left out: 3 flagged \(1 late link, 1 role mismatch, 1 class\/role\)/.test(text)
}, () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fFlag), NOW))
const fLegacyOk = mkdtempSync(join(tmpdir(), "apex-stats-legacy-"))
const legacyGit = raw(fLegacyOk, { planGen: null, role: "fixer", cls: "git-ops" })
const legacyFine = raw(fLegacyOk, { planGen: null, role: "git-ops", cls: "git-ops" })
safe("flagged: legacy git-ops by another role is flagged, by git-ops is not", () => byID(doneOf(fLegacyOk), legacyGit)?.flag === "class-role" && byID(doneOf(fLegacyOk), legacyFine)?.flag === undefined)

// Decision 14: firstTry of apex_stats from the ledger.
safe("stats: firstTry is computed from the ledger", () => {
  const t = S.ledgerFirstTry(new S.LedgerCache(fFlag).get(), NOW)
  return t.k === 2 && t.n === 2 && t.flagged === 3 && t.unjudged === 0
}, () => S.ledgerFirstTry(new S.LedgerCache(fFlag).get(), NOW))
safe("stats: unjudged in its own column of /apex-swarm stats", () => {
  const items = doneOf(fUn)
  return S.renderSwarmStats(items, { days: 30 }).includes("unjudged")
})

// --- 2.5.2 review corrections ------------------------------------------------------

console.log("\n2.5.2 review corrections")

// Finding 1: a 2.5.1 cache left on globalThis by a reload is not used.
{
  const bag = globalThis as Record<symbol, unknown>
  const OLD = Symbol.for("apex.metrics.stats.v1")
  const keep = bag[OLD]
  let reached = false
  const stale = { dir: L.ledgerDirectory(), get: () => { reached = true; return { views: [{ attemptID: "x", open: { taskClass: "bounded-edit", at: NOW }, role: "fixer", requestedModel: "p/a", tunes: [], needs: [], corrections: 0, close: { outcome: "delivered" } }], baselines: [], cards: [] } } }
  bag[OLD] = stale
  safe("reload: a cache of the 2.5.1 shape under the old key does not reach toDone", () => {
    const cache = S.sharedLedgerCache()
    S.adviceReport({ class: "bounded-edit" }, cache, NOW)
    return cache !== stale && cache instanceof S.LedgerCache && !reached
  })
  bag[OLD] = keep
}

// Finding 2: the reviewer's line counts verdicts given.
const fGiven = mkdtempSync(join(tmpdir(), "apex-stats-given-"))
raw(fGiven, { role: "oracle", model: "p/o#high", cls: "review", notes: [{ oracle: { verdict: "no-go", blockers: 1 } }, { oracle: { verdict: "go", blockers: 0 } }] })
safe("reviewer: no-go then go on one attempt prints go 1, no-go 1, n 1", () => {
  const line = S.adviceReport({ class: "review" }, new S.LedgerCache(fGiven), NOW).split("\n").find((l: string) => l.startsWith("oracle · p/o#high")) ?? ""
  return line.includes("n 1,") && line.includes(", go 1, no-go 1")
}, () => S.adviceReport({ class: "review" }, new S.LedgerCache(fGiven), NOW))

// Findings 3 and 4: the proposals' input applies history and leaves flagged attempts out.
const fProp = mkdtempSync(join(tmpdir(), "apex-stats-prop-"))
const propFailed = raw(fProp, { closes: ["failed", "delivered"] })
const propFlag = raw(fProp, { planGen: null, role: "explore" })
raw(fProp, {})
safe("proposals' input: failed then delivered is not first", () => byID(S.proposalItems(new S.LedgerCache(fProp).get(), NOW), propFailed)?.first === false)
safe("proposals' input: a flagged attempt is left out", () => {
  const items = S.proposalItems(new S.LedgerCache(fProp).get(), NOW)
  return items.length === 2 && !byID(items, propFlag)
})
safe("flagged: in neither k nor n of a cell", () => {
  const c = S.cellOf(doneOf(fProp), 0.5)
  return c.n === 2 && c.k === 1 && c.unjudged === 0
}, () => S.cellOf(doneOf(fProp), 0.5))
safe("stats table: a flagged attempt is in neither k nor n, and the table says how many were left out", () => {
  const table = S.renderSwarmStats(doneOf(fProp), { days: 30 })
  return table.includes("1 of 2 [") && /left out: 1 flagged/.test(table) && !table.includes("explore")
}, () => S.renderSwarmStats(doneOf(fProp), { days: 30 }))

// Finding 5: late link only for rows written before 2.5.2.
const fLate = mkdtempSync(join(tmpdir(), "apex-stats-late-"))
const lateNew = raw(fLate, { linkAfterMs: 300_000 })
const lateOld = raw(fLate, { linkAfterMs: 300_000, planGen: null })
safe("late link: a 2.5.2 row (with planGen) is not flagged; a legacy one is", () => byID(doneOf(fLate), lateNew)?.flag === undefined && byID(doneOf(fLate), lateOld)?.flag === "late-link", () => doneOf(fLate).map((d: any) => d.flag))

// Finding 6: the legacy join by reviews=N skips reviewer attempts, and lands on the reviewed one.
const fJoin = mkdtempSync(join(tmpdir(), "apex-stats-join-"))
const joinTarget = raw(fJoin, { rootID: "lj", stepID: 3, planGen: null, daysAgo: 3 })
const joinOracle = raw(fJoin, { rootID: "lj", stepID: 3, planGen: null, role: "oracle", model: "p/o#high", cls: "review", daysAgo: 2, notes: [{ oracle: { verdict: "go", blockers: 0 } }] })
raw(fJoin, { rootID: "lj", stepID: 4, planGen: null, role: "oracle", model: "p/o#high", cls: "review", reviews: 3, notes: [{ oracle: { verdict: "no-go", blockers: 1 } }] })
safe("legacy join: the no-go of a review with reviews=3 makes step 3's worker attempt not first", () => byID(doneOf(fJoin), joinTarget)?.first === false && byID(doneOf(fJoin), joinTarget)?.firstReview === "no-go", () => byID(doneOf(fJoin), joinTarget))
safe("legacy join: a reviewer's attempt on that step receives nothing", () => byID(doneOf(fJoin), joinOracle)?.firstReview === undefined, () => byID(doneOf(fJoin), joinOracle))

// Finding 8: no confidence word next to "no lean".
safe("no lean: the line gives the judged n and the reason, no confidence word", () => {
  const text = S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fOver), NOW)
  const last = text.split("\n").at(-1) ?? ""
  return last.startsWith("judged n 32. no lean:") && !text.includes("confidence")
}, () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fOver), NOW))
safe("lean: still names its confidence", () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fLean), NOW).includes("confidence: high (judged n 36). lean: fixer · p/a#high"), () => S.adviceReport({ class: "bounded-edit" }, new S.LedgerCache(fLean), NOW))

// Finding 9: a 2.5.1 card (no `unjudged` field) says "retried" only when its own data shows a correction or a failure.
{
  const card = (o: object) => ({ t: "card", v: 1, at: NOW, id: "c:1", taskClass: "bounded-edit", summary: "migrate schema table", approach: "use the migrate helper", traps: [], member: "fixer|p/a|high", attempts: 1, minutes: 5, outcome: "delivered", firstTry: false, ...o })
  const items = doneOf(fUn)
  const caseOf = (c: object) => (S.adviceText(items, { cls: "bounded-edit", keywords: "migrate schema table" }, [c]).split("\n").find((l: string) => l.startsWith("case:")) ?? "")
  safe("2.5.1 card with no correction or failure does not say retried", () => !caseOf(card({})).includes("retried") && caseOf(card({})).includes("first try unknown"), () => caseOf(card({})))
  safe("a card that shows a correction or a failure says retried", () => caseOf(card({ traps: ["corrected 1×"] })).includes("retried") && caseOf(card({ outcome: "failed" })).includes("retried"))
  safe("a 2.5.2 unjudged card says unjudged", () => caseOf(card({ unjudged: true })).includes("unjudged"))
}

// Finding 12: an explored attempt is charged to the explored model, also when it is tuned afterwards. The tune row's
// `from` may name the tier's model (swarm.ts falls back to it when the session reports no model).
const fExp = mkdtempSync(join(tmpdir(), "apex-stats-explored-"))
const explored = raw(fExp, { model: "p/a#high", actual: "p/c#high", tune: ["p/a#high", "p/c#high"] })
L.appendLine(fExp, { t: "explore", v: 1, at: NOW - DAY, attemptID: explored, explored: true, propensity: 0.05, model: "p/b#high" })
safe("explored then tuned: charged to the explored model, not to the tier's nor the target", () => {
  const d = byID(doneOf(fExp), explored)
  return d?.member === "fixer|p/b|high" && d.first === false && d.effective === "fixer|p/c|high"
}, () => byID(doneOf(fExp), explored))

console.log(`\n${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
