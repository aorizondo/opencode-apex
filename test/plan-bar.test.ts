/**
 * Plan bar (plan.bar, 2.4.12): the pure rows of gui/plan-bar-model.ts, the check state in plan.view, the setting.
 * Run: bun test/plan-bar.test.ts
 */
import { barRows, barDuration, stepNote, type BarStep, type BarView } from "../gui/plan-bar-model.js"
import { planView } from "../core/plan-live.js"
import { createPlan } from "../core/plan-tree.js"
import { settingEntry } from "../core/settings-schema.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

const step = (id: number, status: BarStep["status"], extra: Partial<BarStep> = {}): BarStep => ({ id, title: `step ${id}`, status, depth: 0, ...extra })
const view = (steps: BarStep[], extra: Partial<BarView> = {}): BarView => ({
  goal: "ship it",
  steps,
  progress: { done: steps.filter((s) => s.status === "delivered" || s.status === "skipped").length, total: steps.length },
  createdAt: 0,
  elapsedMs: 0,
  now: 125_000,
  ...extra,
})

console.log("rows")
{
  check("no plan: nothing is drawn", barRows(null, 30) === null && barRows(undefined, 30) === null && barRows(view([]), 30) === null)
  const rows = barRows(view([step(1, "delivered", { check: "pass" }), step(2, "in-progress", { owner: "subagent", specialist: "fixer", ownerState: "needs" }), step(3, "pending"), step(4, "pending", { waitingOn: [3] })]), 40)!
  check("header has progress and elapsed, then the goal", rows[0]!.text === "Plan 1/4 · 2 min" && rows[1]!.text === "ship it", rows.slice(0, 2))
  check("the active child that NEEDS something says so, in warn tone", rows.some((r) => r.text.includes("▶ 2. step 2 · fixer needs an answer") && r.tone === "warn"), rows)
  check("a verified step reads as verified", rows.some((r) => r.text.includes("✓ 1. step 1 · verified") && r.tone === "good"), rows)
  check("every row fits the width", barRows(view([step(1, "in-progress", { title: "x".repeat(200) })]), 20)!.every((r) => r.text.length <= 20))
  check("all finished: header only", barRows(view([step(1, "delivered"), step(2, "skipped")]), 30)!.length === 2)
  const many = view(Array.from({ length: 20 }, (_, i) => step(i + 1, i === 12 ? "in-progress" : "pending")))
  const crowded = barRows(many, 30, 5)!
  check("at most max step rows, the active one always shown, the rest counted", crowded.filter((r) => /^\s*[·▶]/.test(r.text)).length === 5 && crowded.some((r) => r.text.startsWith("▶ 13.")) && crowded.at(-1)!.text === "+15 more open", crowded.map((r) => r.text))
  check("a closed plan says closed", barRows(view([step(1, "delivered")], { closedAt: 60_000 }), 40)![0]!.text === "Plan 1/1 · 1 min · closed")
  check("ready steps come before steps waiting on others", (() => {
    const r = barRows(view([step(1, "pending", { waitingOn: [9] }), step(2, "pending"), step(3, "pending")]), 30, 2)!
    return r.some((x) => x.text.includes("2. step 2")) && r.some((x) => x.text.includes("3. step 3")) && !r.some((x) => x.text.includes("1. step 1"))
  })())
  check("children indent, capped", barRows(view([step(1, "in-progress", { depth: 9 })]), 40)!.some((r) => r.text.startsWith("      ▶")))
}

console.log("notes")
{
  check("failed check, timeout and not-run are told apart from verified", stepNote(step(1, "in-progress", { check: "fail" })) === "check failed" && stepNote(step(1, "in-progress", { check: "timeout" })) === "check failed" && stepNote(step(1, "pending", { check: "not-run" })) === "check not run" && stepNote(step(1, "delivered", { check: "pass" })) === "verified")
  check("a step the person owns says so", stepNote(step(1, "blocked", { owner: "person" })) === "waiting for you" && stepNote(step(1, "blocked", { owner: "person" }), "es") === "esperándote")
  check("duration", barDuration(0, "en") === "0 s" && barDuration(3_600_000 + 4 * 60_000, "en") === "1 h 04 min" && barDuration(192_000, "es") === "3 min")
}

console.log("plan.view carries the check")
{
  const plan = createPlan({ goal: "g", steps: [{ title: "a", check: "true", checkBy: { sessionID: "s", agent: "build" } }, { title: "b" }] }, 1_000)
  plan.steps[0]!.checked = { state: "pass", at: 2_000 }
  const out = planView(plan, 3_000)!
  check("the step with a result has it, the other has none", out.steps[0]!.check === "pass" && out.steps[1]!.check === undefined)
}

console.log("setting")
{
  const entry = settingEntry("plan.bar")
  check("plan.bar is a described boolean, on by default since 2.5.0-beta.1, not sensitive", entry?.type === "boolean" && entry.default === true && !entry.sensitive, entry)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed ? 1 : 0)
