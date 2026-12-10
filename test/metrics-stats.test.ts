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
    t: "open", v: 1, at, attemptID, rootID, stepID: 1, goalVersion: 1, attempt: 1, pid: 1,
    taskClass: o.cls,
    ...(o.expected !== undefined ? { expectedMin: o.expected, size: L.sizeOf(o.expected) } : {}),
    rationale: o.rationale ?? "",
    briefLen: 10,
    ...(o.promptHash ? { promptHash: o.promptHash } : {}),
  })
  L.appendLine(target, { t: "link", v: 1, at: at + 1, attemptID, childSessionID: `ses${seq}`, role: o.role, requestedModel: o.model })
  for (let i = 0; i < (o.tunes ?? 0); i++) L.appendLine(target, { t: "tune", v: 1, at: at + 1, attemptID, from: "a", to: "b", by: "build" })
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
check("stats table has the §9 columns", ["integrante", "clase", "tareas", "primer intento", "escalados", "mediana min", "coste", "calibración"].every((h) => table.includes(h)))
check("stats shows k of n with interval", table.includes("1 de 4 [") && table.includes(" %]"), table)
check("stats shows the class baseline", table.includes("(base)"))
check("stats warns below 15 attempts", table.includes("Con n < 15"))
check("stats reads calibration as real over estimate", table.includes("×") && table.includes("real = N×"))
const withSegment = S.renderSwarmStats(items, { days: 30, segment: "prompt" })
check("segment is a view under each member", withSegment.includes("↳ sin datos"), withSegment)
check("empty window says so", S.renderSwarmStats([], { days: 7 }).includes("Sin intentos cerrados"))
check("class filter keeps one class", S.renderSwarmStats(items.filter((d: any) => d.cls === "visual"), { days: 30, cls: "visual" }).includes("clase visual") && !S.renderSwarmStats(items.filter((d: any) => d.cls === "visual"), { days: 30 }).includes("bounded-edit"))
check("days window drops old attempts", S.doneList(snap.views, snap.baselines, NOW, 7).length < items.length)

check("command: stats with options", S.swarmCommand("stats class=bounded-edit days=30", cache, NOW).includes("clase bounded-edit"))
check("command: bad option is refused", S.swarmCommand("stats class=nope", cache, NOW).includes("Opción no válida"))
check("command: no argument is stats", S.swarmCommand("", cache, NOW).includes("[apex · swarm]"))
check("command: ambiguous member is refused", S.swarmCommand("baseline fixer", cache, NOW).includes("coincide"))
check("command: unknown member is refused", S.swarmCommand("baseline nadie", cache, NOW).includes("No hay integrante"))

// --- apex_swarm_advice ----------------------------------------------------------

// Sizes: S, M, L are adjacent in pairs (S~M, M~L). M-queries take S-free M and L attempts: fixer 9 of 17, explore 1 of 4.
const advice = S.adviceReport({ class: "bounded-edit", size: "M", keywords: "migrate schema table" }, cache, NOW)
check("advice: members as k of n, lean from 15 attempts", advice.startsWith("[apex · swarm] bounded-edit/M") && advice.includes("fixer · p/m#high: 9 of 17 first-try") && advice.includes("lean: fixer · p/m#high"), advice)
check("advice: keywords mark similar attempts", /12 similar/.test(advice) && advice.includes("21 closed"), advice)
check("advice: size adjacency keeps M and L away from S", S.adviceReport({ class: "bounded-edit", size: "S" }, cache, NOW).includes("bounded-edit/S: 16 closed"))
check("advice: under 15 per member, no lean", S.adviceReport({ class: "bounded-edit", size: "S" }, cache, NOW).includes("no lean"))
check("advice: class filter", !S.adviceReport({ class: "read-only-investigation", size: "S" }, cache, NOW).includes("bounded-edit"))
check("advice: no data says so", S.adviceReport({ class: "external-research" }, cache, NOW).includes("no closed attempts"))
const lean = S.adviceReport({ class: "visual" }, cache, NOW)
check("advice: lean at 15 or more attempts", lean.includes("lean: explore · p/y"), lean)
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
check("baseline: confirmed and written", set.includes("Baseline de explore"), set)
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

console.log(`\n${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
