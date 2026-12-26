/**
 * Pure helpers of the Memory tab (client/tui-wb-memory-format.ts): cycles, "no data yet" for null metrics, the interval
 * text, the project-scope notice, label text, restore choices, the line diff shown before an edit, and the row mark.
 * No RPC, no Solid rendering. Run: timeout 180 /usr/bin/bun test/wb-memory-ui.test.ts
 */
import {
  diffLines,
  diffText,
  intervalText,
  labelText,
  metricText,
  nextOf,
  restoreChoices,
  rowLine,
  scopeNotice,
  MEMORY_STATES,
  type MemoryRow,
} from "../client/tui-wb-memory-format.js"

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

console.log("cycles")
{
  check("nextOf moves to the next state", nextOf(MEMORY_STATES, "all") === "active")
  check("nextOf wraps to the first state", nextOf(MEMORY_STATES, "stale") === "all")
  check("nextOf of an unknown value starts the cycle", nextOf(["a", "b"], "zz") === "a")
}

console.log("metrics")
{
  check("a null metric reads no data yet", metricText(null) === "no data yet")
  check("an undefined metric reads no data yet", metricText(undefined) === "no data yet")
  check("a number keeps its digits", metricText(12.345, 1) === "12.3" && metricText(0.5, 3) === "0.500")
  check("zero is a number, not no data", metricText(0) === "0.0")
  check("a null interval reads no data yet", intervalText(null) === "no data yet")
  check("Spanish reads aún sin datos and uses a decimal comma", metricText(null, 1, "es") === "aún sin datos" && metricText(12.5, 1, "es_CU.UTF-8") === "12,5")
  check(
    "an interval shows difference and bounds",
    intervalText({ diff: -10, lo: -20, hi: 0 }) === "-10.0 tokens per step (95% range: -20.0 to 0.0)",
    intervalText({ diff: -10, lo: -20, hi: 0 }),
  )
}

console.log("scope")
{
  check("project asked and global applied gives the notice", scopeNotice("project", "global") !== undefined)
  check("project asked and project applied gives no notice", scopeNotice("project", "project") === undefined)
  check("global asked gives no notice", scopeNotice("global", "global") === undefined)
}

console.log("labels")
{
  check("no label reads not rated yet", labelText(null, null) === "not rated yet")
  check("relevant person label", labelText(true, "person") === "relevant (you)")
  check("not relevant judge label", labelText(false, "judge") === "not relevant (automatic)")
  check("labels read Spanish", labelText(true, "person", "es") === "relevante (tú)" && labelText(null, null, "es") === "sin valorar")
}

console.log("restore")
{
  check("no earlier version gives no choices", restoreChoices(0).length === 0)
  check("versions 0..n-1 are the choices", JSON.stringify(restoreChoices(3)) === "[0,1,2]", restoreChoices(3))
  check("a negative count gives no choices", restoreChoices(-2).length === 0)
}

console.log("diff")
{
  const same = diffLines(["a", "b"], ["a", "b"])
  check("identical texts keep every line", same.every((line) => line.op === " ") && same.length === 2, same)
  const change = diffLines(["a", "old", "c"], ["a", "new", "c"])
  check(
    "a changed line shows as removed then added",
    JSON.stringify(change) ===
      JSON.stringify([
        { op: " ", text: "a" },
        { op: "-", text: "old" },
        { op: "+", text: "new" },
        { op: " ", text: "c" },
      ]),
    change,
  )
  const grow = diffLines([], ["x", "y"])
  check("added lines into an empty text", grow.length === 2 && grow.every((line) => line.op === "+"), grow)
  const shrink = diffLines(["x"], [])
  check("removed lines to an empty text", shrink.length === 1 && shrink[0]!.op === "-", shrink)
  check("diffText prefixes each line with its op", diffText(change) === "  a\n- old\n+ new\n  c", diffText(change))
}

console.log("rows")
{
  const base: MemoryRow = { id: "b:1", title: "Deploy", source: "user", kind: "fact", deliveries: 3, lastDelivered: null, stale: false, chars: 10, at: 0 }
  check("a plain row shows its delivery count", rowLine(base) === "  Deploy · recalled 3 times", rowLine(base))
  check("a superseded row carries the ⊘ mark", rowLine({ ...base, superseded: "x" }).startsWith("⊘ "))
  check("a stale row carries the ◌ mark", rowLine({ ...base, stale: true }).startsWith("◌ "))
  check("a row counts once and in Spanish", rowLine({ ...base, deliveries: 1 }) === "  Deploy · recalled once" && rowLine(base, "es") === "  Deploy · recordada 3 veces")
  const long = rowLine({ ...base, title: "x".repeat(400) })
  check("a long title is cut so the row stays on one line", long.includes("…") && long.length < 140 && long.endsWith("· recalled 3 times"), long.length)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
