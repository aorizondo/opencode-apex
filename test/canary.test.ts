/**
 * Canary battery (METRICS.md §10, F4): task format and loader, the shipped example, the runner
 * with an injected instance factory (no real spawn), guards, canary lines kept out of stats, and
 * the `/apex-swarm canary` answer.
 * Run: bun test/canary.test.ts
 */

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const C = await import(`${APEX}/core/canary.ts`)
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

const NOW = Date.UTC(2026, 11, 10, 12)
const good = { id: "fix-typo", prompt: "Fix the typo in README.", doneWhen: "grep -q correct README.md", expected: "README says correct" }

// --- Validation ---------------------------------------------------------------

check("a complete task validates", C.validateCanaryTask(good, "a.json").task?.id === "fix-typo")
check("missing prompt is named", C.validateCanaryTask({ ...good, prompt: "" }, "a.json").errors.join().includes("a.json: prompt is required"))
check("bad id is refused", C.validateCanaryTask({ ...good, id: "Bad Id" }, "a.json").errors.some((e: string) => e.includes("id must be")))
check("non-object is refused", C.validateCanaryTask([1], "a.json").errors[0] === "a.json: not a JSON object")
check("prompt over the limit is refused", C.validateCanaryTask({ ...good, prompt: "x".repeat(4001) }, "a.json").errors.some((e: string) => e.includes("over 4000")))

// --- Loader -------------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "apex-canary-"))
writeFileSync(join(dir, "a.json"), JSON.stringify(good))
writeFileSync(join(dir, "b.json"), JSON.stringify({ ...good, id: "other-task" }))
writeFileSync(join(dir, "c.json"), "{ not json")
writeFileSync(join(dir, "d.json"), JSON.stringify({ ...good, id: "fix-typo" }))
writeFileSync(join(dir, "notes.txt"), "ignored")
const loaded = C.loadCanaryTasks(dir)
check("loader keeps good tasks in name order", loaded.tasks.map((t: { id: string }) => t.id).join() === "fix-typo,other-task", loaded.tasks)
check("loader reports bad JSON and duplicates", loaded.errors.includes("c.json: invalid JSON") && loaded.errors.includes("d.json: duplicate id fix-typo"), loaded.errors)
check("loader reports a missing folder", C.loadCanaryTasks(join(dir, "nope")).errors[0].includes("not found"))

const shipped = C.loadCanaryTasks()
check("shipped battery loads with no errors", shipped.errors.length === 0, shipped.errors)
check("shipped battery has the example task", shipped.tasks.some((t: { id: string }) => t.id === "example-echo"))

// --- Runner: guards -----------------------------------------------------------

const ledger = mkdtempSync(join(tmpdir(), "apex-canary-ledger-"))
let factoryCalls = 0
const fakeFactory = (outcome: (task: { id: string }) => { passed: boolean; minutes: number } | Error) => async (model: string) => {
  factoryCalls++
  return {
    run: async (task: { id: string }) => {
      const result = outcome(task)
      if (result instanceof Error) throw result
      return result
    },
    close: async () => {},
  }
}
const base = { tasks: loaded.tasks, models: ["p/m1"], ledgerDir: ledger, now: () => NOW, factory: fakeFactory(() => ({ passed: true, minutes: 1 })) }

let refused = ""
try {
  await C.runCanary({ ...base, confirm: true, liveServer: true })
} catch (error) {
  refused = String(error)
}
check("refuses inside the live server", refused.includes("live server"), refused)
refused = ""
try {
  await C.runCanary({ ...base, confirm: false, liveServer: false })
} catch (error) {
  refused = String(error)
}
check("refuses without confirm", refused.includes("confirm"), refused)
check("guards run before any instance starts", factoryCalls === 0, factoryCalls)

// --- Runner: paired runs ------------------------------------------------------

const out = await C.runCanary({
  ...base,
  models: ["p/m1", "p/m2"],
  confirm: true,
  liveServer: false,
  factory: fakeFactory((task: { id: string }) => (task.id === "other-task" ? { passed: false, minutes: 3.456 } : { passed: true, minutes: 2 })),
})
check("one row per task and model", out.rows.length === 4 && out.runID === `canary-${NOW}`, out.rows)
check("one fresh instance per pair", factoryCalls === 4, factoryCalls)
check("minutes are rounded to hundredths", out.rows.some((r: { minutes: number }) => r.minutes === 3.46), out.rows)

const lines = L.readLedger(ledger).filter((line: { t: string }) => line.t === "canary")
check("four canary lines in the ledger", lines.length === 4, lines.length)
check("canary lines carry firstTry and the model", lines.some((l: { model: string; task: string; firstTry: boolean }) => l.model === "p/m2" && l.task === "other-task" && l.firstTry === false))

// --- Runner: failures ---------------------------------------------------------

const broke = await C.runCanary({
  ...base,
  confirm: true,
  liveServer: false,
  factory: fakeFactory(() => new Error("sandbox crashed")),
})
check("a failing run is recorded as not passed", broke.rows.every((r: { passed: boolean }) => r.passed === false))
check("the error is kept in the ledger line", L.readLedger(ledger).some((l: { t: string; error?: string }) => l.t === "canary" && String(l.error).includes("sandbox crashed")))

let factoryError = ""
const beforeFactory = L.readLedger(ledger).length
try {
  await C.runCanary({ ...base, confirm: true, liveServer: false, factory: async () => { throw new Error("spawn failed") } })
} catch (error) {
  factoryError = String(error)
}
check("factory failure stops the run with its message", factoryError.includes("spawn failed"), factoryError)
check("factory failure writes nothing", L.readLedger(ledger).length === beforeFactory)

// --- Stats keep canary lines apart --------------------------------------------

const views = L.mergeAttempts(L.readLedger(ledger))
check("canary lines are not attempts", views.length === 0, views.length)
check("canary lines do not reach the figures", S.doneList(views, [], NOW).length === 0)

// --- /apex-swarm canary -------------------------------------------------------

check("canary without confirm asks for confirm=yes", C.canaryCommand(["p/m1"]).includes("confirm=yes"))
check("canary with confirm prints the shell command", /bun \S*scripts\/canary\.ts --confirm p\/m1/.test(C.canaryCommand(["p/m1", "confirm=yes"])), C.canaryCommand(["p/m1", "confirm=yes"]))
check("canary command path is absolute (resolved from the package root)", /bun \//.test(C.canaryCommand(["p/m1", "confirm=yes"])), C.canaryCommand(["p/m1", "confirm=yes"]))
check("canary without a model shows usage", C.canaryCommand([]).startsWith("Usage:"))
check("canary refuses a model without provider", C.canaryCommand(["gpt"]).startsWith("Usage:"))
check("swarm command routes canary", S.swarmCommand("canary p/m1 confirm=yes", { get: () => ({ views: [], baselines: [] }), dir: ledger }, NOW).includes("scripts/canary.ts --confirm"))

console.log(`\n${passed} ✓  ${failed} ✗`)
if (failed) process.exit(1)
