/**
 * Cifras del tour para advisor y swarm (docs/design/TOUR.md, «Cifras»): los contadores suben en
 * el almacén inyectado y `apex_stats` los muestra con su etiqueta.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const T = await import(`${APEX}/core/tour-stats.ts`)
const advisor = await import(`${APEX}/advisor.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), "apex-tour-counters-"))
const file = join(dir, "apex-stats.json")

try {
  console.log("\n## Advisor: permisos resueltos sin preguntar")

  T.enableStats(true, file)
  // Resuelto por el advisor (de ask a allow), desde caché.
  const allowed = { effect: "ask" as string }
  const before1 = allowed.effect
  allowed.effect = "allow"
  advisor.countDecided(before1, allowed, true)
  // Resuelto por el advisor en vivo, denegado.
  const denied = { effect: "ask" as string }
  const before2 = denied.effect
  denied.effect = "deny"
  advisor.countDecided(before2, denied, false)
  // Sin decisión (la persona decide): no cuenta.
  const asked = { effect: "ask" as string }
  advisor.countDecided("ask", asked, false)
  // No estaba en `ask` antes: no es una decisión del advisor.
  advisor.countDecided("allow", { effect: "allow" }, false)
  T.flushStats(file)

  const totals = T.totalsOf(T.readStats(file))
  check("allow desde caché cuenta allowed y cached", totals.advisor?.allowed === 1 && totals.advisor?.cached === 1, JSON.stringify(totals.advisor))
  check("deny en vivo cuenta denied, sin cached", totals.advisor?.denied === 1, JSON.stringify(totals.advisor))
  check("sin decisión no cuenta", totals.advisor?.allowed === 1 && totals.advisor?.denied === 1)

  console.log("\n## Contadores de swarm, pasos y cortacircuitos")

  T.countStat("swarm", "attempts")
  T.countStat("swarm", "role.explore")
  T.countStat("swarm", "failovers")
  T.countStat("swarm", "repicks", 2)
  T.countStat("swarm", "tierSwitches", 1)
  T.countStat("swarm", "tunes")
  T.countStat("swarm", "firstTry")
  T.countStat("advisor", "hints")
  T.countStat("advisor", "asks")
  T.countStat("advisor", "breakerOpens")
  T.countStat("advisor", "unanswered")
  T.flushStats(file)

  const after = T.totalsOf(T.readStats(file))
  check("swarm suma attempts, failovers y firstTry", after.swarm?.attempts === 1 && after.swarm?.failovers === 1 && after.swarm?.firstTry === 1)
  check("advisor suma hints, asks y breakerOpens", after.advisor?.hints === 1 && after.advisor?.asks === 1 && after.advisor?.breakerOpens === 1)

  console.log("\n## Render en apex_stats")

  const report = T.statsReport({ version: "test", modules: { advisor: true, swarm: true }, stats: T.readStats(file) })
  check("el informe trae la línea de Advisor", report.rendered.some((line: string) => line.startsWith("Advisor: ") && line.includes("allowed=1")), report.rendered.join(" | "))
  check("el informe trae la línea de Swarm", report.rendered.some((line: string) => line.startsWith("Swarm: ") && line.includes("attempts=1")), report.rendered.join(" | "))
  check("apex_stats: repicks y tierSwitches ya no salen en totals (no se cuentan desde 2.5.2)", report.totals.swarm !== undefined && !("repicks" in report.totals.swarm) && !("tierSwitches" in report.totals.swarm), report.totals.swarm)
  const swarmLine = report.rendered.find((line: string) => line.startsWith("Swarm: ")) ?? ""
  check("Swarm: la frase dice qué cuenta (encargos abiertos, sin repicks ni tierSwitches)", swarmLine.includes("delegations opened") && !swarmLine.includes("repicks") && !swarmLine.includes("tierSwitches") && !swarmLine.includes("tasks delegated by role"), swarmLine)
  const withLedger = T.statsReport({ version: "test", modules: { swarm: true }, stats: T.readStats(file), swarmFirstTry: { k: 3, n: 4, unjudged: 2, flagged: 1 } })
  const ledgerLine = withLedger.rendered.find((line: string) => line.startsWith("Swarm: ")) ?? ""
  check("Swarm: firstTry sale del ledger, no del contador", ledgerLine.includes("firstTry=3 of 4 judged") && ledgerLine.includes("unjudged=2") && withLedger.totals.swarm?.firstTry === 3, ledgerLine)
  const recallReport = T.statsReport({ version: "test", modules: {}, stats: { version: 1, days: { "2026-12-01": { recall: { deliveries: 4 } } }, gauges: {}, seen: {} } })
  check("Recall: la frase dice que cuenta mensajes enviados", recallReport.rendered.some((line: string) => line.startsWith("Recall: ") && line.includes("messages sent")), recallReport.rendered)
  console.log("\n## Apagado: no cuenta")

  T.enableStats(false)
  advisor.countDecided("ask", { effect: "allow" }, false)
  check("apagado: nada en la cola", T.pendingStatOps() === 0)
} finally {
  T.enableStats(false)
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
