/**
 * Low-risk exploration (METRICS.md §7, F4): the pure draw (off by default, `low` only, next
 * candidate, propensity), the link hook, the `explore` line in the ledger, and exploration rows kept
 * apart in the stats.
 * Run: bun test/explore.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const E = await import(`${APEX}/core/explore.ts`)
const T = await import(`${APEX}/core/metrics-attempts.ts`)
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

const NOW = Date.UTC(2026, 11, 10, 12)
const CANDIDATES = ["p/a", "p/b", "p/c"]

// --- The draw -----------------------------------------------------------------

check("off by default: rate 0 never explores", E.decideExplore({ rate: 0, roll: 0, risk: "low", requested: "p/a", candidates: CANDIDATES }) === undefined)
check("only low risk is eligible", E.decideExplore({ rate: 0.5, roll: 0, risk: "medium", requested: "p/a", candidates: CANDIDATES }) === undefined)
check("no risk declared is not eligible", E.decideExplore({ rate: 0.5, roll: 0, requested: "p/a", candidates: CANDIDATES }) === undefined)
check("one candidate has nothing to try", E.decideExplore({ rate: 0.5, roll: 0, risk: "low", requested: "p/a", candidates: ["p/a"] }) === undefined)

const explored = E.decideExplore({ rate: 0.05, roll: 0.01, risk: "low", requested: "p/a", candidates: CANDIDATES })
check("a draw under the rate explores the next candidate", explored?.explored === true && explored.model === "p/b", explored)
check("the explored arm records the rate as propensity", explored?.propensity === 0.05, explored)

const wrap = E.decideExplore({ rate: 0.05, roll: 0.01, risk: "low", requested: "p/c", candidates: CANDIDATES })
check("the next candidate wraps around", wrap?.model === "p/a", wrap)

const kept = E.decideExplore({ rate: 0.05, roll: 0.5, risk: "low", requested: "p/a", candidates: CANDIDATES })
check("a draw over the rate keeps the requested model", kept?.explored === false && kept.model === "p/a", kept)
check("the kept arm records 1 − rate as propensity", Math.abs((kept?.propensity ?? 0) - 0.95) < 1e-12, kept)

// --- Link hook ----------------------------------------------------------------

const ref = { attemptID: "r1:1:1", rootID: "r1", stepID: 1, role: "explore", risk: "low" }
const calls: string[] = []
E.setLinkHook(async (info: { childSessionID: string }) => void calls.push(info.childSessionID))
await E.runLinkHook({ ref, childSessionID: "ses-1", requested: "p/a" })
check("the hook runs on link", calls.join() === "ses-1", calls)
E.setLinkHook(undefined)
await E.runLinkHook({ ref, childSessionID: "ses-2", requested: "p/a" })
check("no hook means nothing runs", calls.length === 1, calls)
E.setLinkHook(async () => {
  throw new Error("boom")
})
let thrown = false
try {
  await E.runLinkHook({ ref, childSessionID: "ses-3", requested: "p/a" })
} catch {
  thrown = true
}
check("a failing hook does not stop the delegation", thrown === false)
E.setLinkHook(undefined)

// --- Ledger and stats ---------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "apex-explore-"))
const tracker = new T.AttemptTracker(dir, 1, () => NOW)

function delegate(root: string, child: string, model: string, actual: string) {
  const attempt = tracker.open({
    rootID: root,
    stepID: 1,
    parentSessionID: `parent-${root}`,
    goalVersion: 1,
    role: "explore",
    briefLen: 20,
    line: { step: 1, taskClass: "read-only-investigation", risk: "low", expectedMin: 10 },
  })
  tracker.link(child, { parentSessionID: `parent-${root}`, firstText: "[step 1] look", role: "explore", requestedModel: model })
  return attempt
}

const explorer = delegate("rootX", "ses-x", "p/a", "p/b")
tracker.explore("ses-x", { explored: true, propensity: 0.05, model: "p/b" })
tracker.close(explorer.attemptID, { outcome: "delivered", blockedMin: 0, actualModel: "p/b", wallMin: 4 })
tracker.note(explorer.attemptID, { verified: true })

const live = delegate("rootY", "ses-y", "p/a", "p/a")
tracker.explore("ses-y", { explored: false, propensity: 0.95 })
tracker.close(live.attemptID, { outcome: "delivered", blockedMin: 0, actualModel: "p/a", wallMin: 6 })
tracker.note(live.attemptID, { verified: true })

const views = tracker.views()
const view = views.find((v: { attemptID: string }) => v.attemptID === explorer.attemptID)
check("the explore line joins the attempt", view?.explore?.explored === true && view.explore.propensity === 0.05 && view.explore.model === "p/b", view?.explore)

const items = S.doneList(views, [], NOW)
check("both attempts reach the figures", items.length === 2, items.length)
check("the explored attempt carries its propensity", items.find((d: { explored: boolean }) => d.explored)?.propensity === 0.05)

const rows = S.statRows(items)
const labels = rows.map((row: { label: string }) => row.label)
check("explored rows are labelled apart", labels.some((label: string) => label.includes("[explor.]")), labels)
check("live rows stay without the tag", labels.some((label: string) => label === "explore · p/a") && !labels.some((label: string) => label === "explore · p/b"), labels)
check("the explored member gets its own row", labels.includes("explore · p/b [explor.]"), labels)

const table = S.renderSwarmStats(items, { days: 30 })
check("the panel shows the exploration block", table.includes("[explor.]"), table)

// Stats without exploration are unchanged: no explored rows at all.
const plain = S.statRows(items.filter((d: { explored: boolean }) => !d.explored))
check("no explored attempts, no explored rows", plain.every((row: { label: string }) => !row.label.includes("[explor.]")))

console.log(`\n${passed} ✓  ${failed} ✗`)
if (failed) process.exit(1)
