/**
 * Workbench TUI tabs (WORKBENCH.md §3 W9): the pure formatting behind Models, Tools, Failures and Stuck
 * (client/tui-wb-format.ts). Covers sparklines and bars, k of n with intervals (risk 4: no "best" model), fixed-width
 * cells, and that every table row fits 80 columns while the same cells also draw at 160. No Solid, no RPC.
 * Run: sh /tmp/opencode/build/t.sh test/wb-tui-workbench.test.ts
 */
import { bar, cell, count, gateLine, kOfN, ms, pct, rateChange, row, rungLabel, sinceLabel, sparkline, usd, windowLabel } from "../client/tui-wb-format.js"

let passed = 0
let failed = 0
const check = (name: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${JSON.stringify({ actual, expected })}`)
  }
}

/** Both terminal widths the TUI is read at. A table row must fit the narrow one; the wide one leaves room. */
const COLUMNS = [80, 160]
const fits = (line: string) => COLUMNS.every((columns) => line.length <= columns)

console.log("sparkline")
check("one character per value, scaled to the largest", sparkline([0, 5, 10]), "▁▅█")
check("missing values draw a dot and do not break the scale", sparkline([null, 4, undefined, 8]), "·▅·█")
check("all zero stays at the lowest level", sparkline([0, 0]), "▁▁")
check("empty input is empty", sparkline([]), "")

console.log("bar")
check("fills by fraction and keeps the width", bar(0.5, 6), "███░░░")
check("empty and full bars", [bar(0, 4), bar(1, 4)], ["░░░░", "████"])
check("out-of-range and missing fractions clamp", [bar(3, 4), bar(-1, 4), bar(null, 4)], ["████", "░░░░", "░░░░"])

console.log("k of n and percentages")
check("count, rate and interval", kOfN(12, 15, 0.55, 0.92), "12/15 80% (55%–92%)")
check("zero samples say so without a rate", kOfN(0, 0, 0, 0), "0/0")
check("missing percentage is a dash", pct(null), "–")
check("percentage rounds", pct(0.256), "26%")

console.log("value formats")
check("milliseconds", [ms(850), ms(1500), ms(null)], ["850ms", "1.5s", "–"])
check("decimal separator follows the language", [ms(1500, "es"), usd(0.4, "es"), count(12_400, "es")], ["1,5s", "$0,40", "12,4k"])
check("dollars", usd(0.4), "$0.40")
check("counts", [count(950), count(12_400), count(3_100_000)], ["950", "12.4k", "3.1M"])
check("window label", [windowLabel(7), windowLabel(1), windowLabel(30, "es_CU.UTF-8")], ["last 7 days", "last day", "últimos 30 días"])
check("rate change", rateChange(0.4, 0.12), "failure rate 40% → 12%")
check("rate change in Spanish", rateChange(0.4, 0.12, "es"), "tasa de fallos 40% → 12%")
check("rate change with no calls on one side", rateChange(null, 0.5), "failure rate – → 50%")

console.log("cells")
check("pads to width", cell("abc", 6), "abc   ")
check("right aligns", cell("abc", 6, true), "   abc")
check("cuts with an ellipsis", cell("abcdefgh", 6), "abcde…")
check("collapses whitespace", cell("a\n  b", 4), "a b ")

console.log("rows at 80 and 160 columns")
const models = row([
  cell("openrouter/some-very-long-model-name", 16),
  cell("default", 8),
  cell("12", 5, true),
  bar(0.8, 6),
  cell(kOfN(12, 15, 0.55, 0.92), 19),
  cell(ms(2400), 6, true),
  cell(usd(1.25), 7, true),
])
check("Models row is 73 cells", models.length, 73)
check("Models row fits 80 and 160", fits(models), true)

const tools = row([cell("bash", 22), cell("120", 6, true), cell("3", 6, true), cell("1", 6, true), bar(0.025, 8), cell("3%", 4, true), cell("40ms", 6, true), cell("1.2s", 6, true)])
check("Tools row is 71 cells", tools.length, 71)
check("Tools row fits 80 and 160", fits(tools), true)

const stuck = row([cell(">ses_abc123", 10), cell("build", 8), cell("stalled, compacted", 20), cell("1 h 05 min", 10, true), cell("level 2", 7), cell("cancel the job", 14), cell("no", 4)])
check("Stuck row is 79 cells", stuck.length, 79)
check("Stuck row fits 80 and 160", fits(stuck), true)

const failure = row([cell("a1b2c3d4e5f6", 16), cell("tool-misuse", 12), cell("9", 5, true), cell("build, plan · bash, read", 40)])
check("Failures key line is 76 cells", failure.length, 76)
check("Failures key line fits 80 and 160", fits(failure), true)

console.log("stuck labels and the gate")
check("open gate", gateLine({ detections: 60, reviewed: 50, falsePositives: 1, open: true }), "Automatic actions allowed: 50 of 60 detections reviewed, 1 false alarm")
check("closed gate", gateLine({ detections: 4, reviewed: 0, falsePositives: 0, open: false }), "Automatic actions not allowed yet: 0 of 4 detections reviewed, 0 false alarms")
check("closed gate in Spanish", gateLine({ detections: 4, reviewed: 0, falsePositives: 2, open: false }, "es"), "Acciones automáticas aún no permitidas: 0 de 4 detecciones revisadas, 2 falsas alarmas")
check("no history", gateLine(undefined), "Automatic actions: no history yet")
check("rung label", [rungLabel(2), rungLabel(2, "es"), rungLabel(undefined)], ["level 2", "nivel 2", "–"])
check("elapsed time with units", [sinceLabel(12 * 60_000), sinceLabel(42_000), sinceLabel(65 * 60_000), sinceLabel(undefined)], ["12 min", "42 s", "1 h 05 min", "–"])

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
