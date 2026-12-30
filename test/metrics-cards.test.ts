/**
 * Case cards, advice with cards, rework and tier proposals (METRICS.md §8, §10, F3). Fixture ledgers
 * are written through AttemptTracker, the plugin's writer. No model, no network.
 * Run: bun test/metrics-cards.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const L = await import(`${APEX}/core/metrics-ledger.ts`)
const A = await import(`${APEX}/core/metrics-attempts.ts`)
const S = await import(`${APEX}/core/metrics-stats.ts`)
const P = await import(`${APEX}/core/metrics-proposals.ts`)
const { assess } = await import(`${APEX}/swarm.ts`)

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

let seq = 0
/** One delegation through the tracker: open, link, optional NEEDS and tune, close, card, note, card. */
function delegate(
  tracker: InstanceType<typeof A.AttemptTracker>,
  o: {
    rootID: string
    stepID: number
    role?: string
    model?: string
    cls: string
    expected?: number
    rationale: string
    wall?: number
    outcome?: "delivered" | "failed" | "interrupted"
    verified?: boolean
    closeNote?: string
    needs?: string[]
    tune?: [string, string]
  },
): string {
  seq++
  const parent = `parent${seq}`
  const child = `child${seq}`
  const role = o.role ?? "fixer"
  const model = o.model ?? "p/m#high"
  const ref = tracker.open({
    rootID: o.rootID,
    stepID: o.stepID,
    parentSessionID: parent,
    goalVersion: 1,
    role,
    briefLen: 10,
    line: { step: o.stepID, taskClass: o.cls, ...(o.expected !== undefined ? { expectedMin: o.expected } : {}), rationale: o.rationale },
  })
  tracker.link(child, { parentSessionID: parent, firstText: `[step ${o.stepID}] ${o.rationale}`, role, requestedModel: model })
  for (const kind of o.needs ?? []) tracker.needs(child, kind)
  if (o.tune) tracker.tune(child, o.tune[0], o.tune[1], "build")
  tracker.close(ref.attemptID, { outcome: o.outcome ?? "delivered", actualModel: model, wallMin: o.wall ?? 14, blockedMin: 0, costUSD: 0.1 })
  tracker.card(ref.attemptID)
  if (o.verified !== undefined || o.closeNote) {
    tracker.note(ref.attemptID, { verified: o.verified, closeNote: o.closeNote })
    tracker.card(ref.attemptID)
  }
  return ref.attemptID
}

const cardLines = (dir: string, id: string) => L.readLedger(dir).filter((line: { t: string; id?: string }) => line.t === "card" && line.id === id)

// --- Cards ----------------------------------------------------------------------

console.log("\n1. Tarjetas")
const dir = mkdtempSync(join(tmpdir(), "apex-cards-"))
const tracker = new A.AttemptTracker(dir, 1, () => NOW)

delegate(tracker, { rootID: "r1", stepID: 1, cls: "bounded-edit", expected: 20, rationale: "migrate schema table", verified: true, closeNote: "use the migrate helper; set swarm.stateFile in the temp dir" })
delegate(tracker, { rootID: "r1", stepID: 2, cls: "bounded-edit", expected: 20, rationale: "rename the export", wall: 9 })
delegate(tracker, { rootID: "r1", stepID: 3, cls: "bounded-edit", expected: 20, rationale: "fix the parser", wall: 30, verified: true, needs: ["blocked-on-api"], tune: ["p/m#low", "p/m#high"] })
delegate(tracker, { rootID: "r1", stepID: 4, cls: "bounded-edit", expected: 20, rationale: "stopped halfway", outcome: "interrupted" })

check("card written at close, before the note: firstTry false, no approach", cardLines(dir, "r1:2").length === 1 && cardLines(dir, "r1:2")[0].firstTry === false && cardLines(dir, "r1:2")[0].approach === undefined)
check("card written at close and again at the note: two lines", cardLines(dir, "r1:1").length === 2)
check("an interrupted attempt writes no card", cardLines(dir, "r1:4").length === 0)

const cache = new S.LedgerCache(dir)
const cards = cache.get().cards
const card1 = cards.find((c: { id: string }) => c.id === "r1:1")
check("cache keeps one card per step, the last one", cards.length === 3 && card1?.firstTry === true, cards)
check("card carries the approach and the member", card1?.approach?.includes("migrate helper") && card1?.member === "fixer|p/m|high", card1)
check("card carries minutes, estimate, size and summary", card1?.minutes === 14 && card1?.expectedMin === 20 && card1?.size === "M" && card1?.summary === "migrate schema table", card1)
const card3 = cards.find((c: { id: string }) => c.id === "r1:3")
check("traps: needs and escalation, at most three", card3?.traps.includes("needs: blocked-on-api") && card3?.traps.some((t: string) => t.startsWith("escalated:")) && card3?.traps.length <= 3, card3)
check("cards are not attempts: the joins skip them", S.doneList(cache.get().views, cache.get().baselines, NOW).length === 3)

// Tour counter: a first try is counted once per attempt, though the attempt writes two cards.
{
  const T = await import(`${APEX}/core/tour-stats.ts`)
  const statsDir = mkdtempSync(join(tmpdir(), "apex-cards-stats-"))
  const statFile = join(statsDir, "apex-stats.json")
  const tracker2 = new A.AttemptTracker(statsDir, 1, () => NOW)
  T.enableStats(true, statFile)
  delegate(tracker2, { rootID: "r9", stepID: 1, cls: "bounded-edit", expected: 20, rationale: "rename a helper", verified: true, closeNote: "done" })
  T.enableStats(false)
  T.flushStats(statFile)
  const firstTries = T.totalsOf(T.readStats(statFile)).swarm?.firstTry
  check("firstTry counted once for an attempt with two cards", cardLines(statsDir, "r9:1").length === 2 && firstTries === 1, { cards: cardLines(statsDir, "r9:1").length, firstTries })
}

// --- Advice with cards ----------------------------------------------------------

console.log("\n2. Consulta con tarjetas")
const advDir = mkdtempSync(join(tmpdir(), "apex-cards-adv-"))
const advTracker = new A.AttemptTracker(advDir, 1, () => NOW)
for (let i = 1; i <= 16; i++)
  delegate(advTracker, {
    rootID: `adv${i}`,
    stepID: 1,
    cls: "bounded-edit",
    expected: 20,
    rationale: "migrate schema table",
    wall: 14,
    verified: true,
    closeNote: "run the migration before the tests",
  })
const advCache = new S.LedgerCache(advDir)
const report = S.adviceReport({ class: "bounded-edit", size: "M", keywords: "migrate schema table" }, advCache, NOW)
const reportLines = report.split("\n")
check("advice: the matching card is the fifth line", reportLines.length <= 5 && reportLines.at(-1)?.startsWith("case: fixer · p/m#high, first try, 14 min: run the migration"), report)
check("advice: no card for unrelated keywords", !S.adviceReport({ class: "bounded-edit", size: "M", keywords: "deploy certificate" }, advCache, NOW).includes("case:"))
check("advice: a card without approach is not matched", S.matchCard([{ ...card1, approach: undefined }], { cls: "bounded-edit", size: "M" }, S.terms("migrate schema table")) === undefined)
check("advice: under 5 lines, under the model budget", report.length < 600 && reportLines.length <= 5, report.length)

// --- Rework (experimental) ------------------------------------------------------

console.log("\n3. Rework")
const rwDir = mkdtempSync(join(tmpdir(), "apex-cards-rw-"))
const rwTracker = new A.AttemptTracker(rwDir, 1, () => NOW)
delegate(rwTracker, { rootID: "rw", stepID: 9, cls: "mechanical-refactor", expected: 10, rationale: "rename the field", outcome: "failed" })
delegate(rwTracker, { rootID: "rw", stepID: 9, cls: "mechanical-refactor", expected: 10, rationale: "rename the field", verified: true })
delegate(rwTracker, { rootID: "rw", stepID: 10, cls: "mechanical-refactor", expected: 10, rationale: "other step", verified: true })
const rwCache = new S.LedgerCache(rwDir)
const rwItems = S.doneList(rwCache.get().views, rwCache.get().baselines, NOW)
const rwText = S.renderSwarmStats(rwItems, { days: 30 })
check("rework: one re-delegation of three closed delegations, marked experimental", rwText.includes("rework (experimental, unvalidated): 1 of 3"), rwText)
check("rework: the re-delegated attempt is number 2", rwItems.filter((d: { attempt?: number }) => d.attempt === 2).length === 1)

// --- Tier proposals ---------------------------------------------------------------

console.log("\n4. Propuestas de niveles")
const done = (model: string, first: boolean, i: number) => ({
  attemptID: `x${model}${i}`,
  at: NOW,
  member: `fixer|${model}|high`,
  label: `fixer · ${model}#high`,
  cls: "bounded-edit",
  first,
  tunes: 0,
  segments: {},
  text: "",
  minutes: 12,
  expected: 10,
  costUSD: 0.05,
})
const series = (model: string, k: number, n: number) => Array.from({ length: n }, (_, i) => done(model, i < k, i))
const tiers = [{ tier: "fast", candidates: ["p/a#high", "p/b#high"] }]

const clear = [...series("p/a", 4, 20), ...series("p/b", 17, 20)]
const proposals = P.tierProposals(clear, tiers)
check("proposal: challenger with clearly higher first-try (n ≥ 15, intervals apart)", proposals.length === 1 && proposals[0].includes("put p/b#high first, keep p/a#high"), proposals)
check("proposal: no proposal below 15 attempts for the first candidate", P.tierProposals([...series("p/a", 2, 10), ...series("p/b", 9, 20)], tiers).length === 0)
check("proposal: no proposal below 15 attempts for the challenger", P.tierProposals([...series("p/a", 4, 20), ...series("p/b", 5, 10)], tiers).length === 0)
check("proposal: overlapping intervals, no proposal", P.tierProposals([...series("p/a", 9, 20), ...series("p/b", 11, 20)], tiers).length === 0)
check("proposal text says it is not applied", P.proposalText(proposals, "apex_swarm_models").includes("not applied") && P.proposalText([], "x") === "")

const learned = (over: object = {}) => ({ tiers: {}, known: ["p/a", "p/b"], lastReview: NOW - 8 * DAY, ...over })
const catalog = new Map<string, string[]>([
  ["p/a", ["high"]],
  ["p/b", ["high"]],
])
const due = assess({ tiers: { fast: ["p/a#high", "p/b#high"] } }, learned(), catalog, [], ["fast"], NOW, clear)
check("review: a due review carries the proposal", due.proposals.length === 1 && due.proposals[0].includes("p/b#high"), due)
const early = assess({ tiers: { fast: ["p/a#high", "p/b#high"] } }, learned({ lastReview: NOW }), catalog, [], ["fast"], NOW, clear)
check("review: no proposal before reviewDays", early.proposals.length === 0, early)

// --- 2.5.2: card id and unjudged ----------------------------------------------

console.log("\n4. 2.5.2")
{
  const C = await import(`${APEX}/core/metrics-cards.ts`)
  const genDir = mkdtempSync(join(tmpdir(), "apex-cards-gen-"))
  const id = "rg:5:1"
  L.appendLine(genDir, { t: "open", v: 1, at: NOW - 60_000, attemptID: id, rootID: "rg", stepID: 5, planGen: 1765000000000, goalVersion: 1, attempt: 1, pid: 1, taskClass: "bounded-edit", briefLen: 10 })
  L.appendLine(genDir, { t: "link", v: 1, at: NOW - 59_000, attemptID: id, childSessionID: "cg", role: "fixer", requestedModel: "p/m#high" })
  L.appendLine(genDir, { t: "close", v: 1, at: NOW - 1000, attemptID: id, outcome: "delivered", actualModel: "p/m#high", wallMin: 1, blockedMin: 0 })
  const view = L.mergeAttempts(L.readLedger(genDir))[0]
  let built: any
  try {
    built = C.cardFromView(view, NOW)
  } catch (error) {
    built = String(error)
  }
  check("card id agrees with cardKey (root, generation, step)", built?.id === L.cardKey(view.open) && built?.id === "rg:1765000000000:5", built?.id)
  check("a card with no verified note says unjudged", built?.unjudged === true && built?.firstTry === false, built)
  check("a card written by the tracker before the note says unjudged", cardLines(dir, "r1:2")[0]?.unjudged === true, cardLines(dir, "r1:2")[0])
}
console.log(`\n${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
