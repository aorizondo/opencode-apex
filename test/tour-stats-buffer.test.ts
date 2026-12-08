/**
 * `core/tour-stats.ts` — recogida con búfer en memoria (oracle, 7): los hooks no tocan el disco;
 * el volcado escribe todo de una vez y no duplica nada.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const T = await import(`${APEX}/core/tour-stats.ts`)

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

const dir = mkdtempSync(join(tmpdir(), "apex-stats-buf-"))
const file = join(dir, "apex-stats.json")
const today = new Date().toISOString().slice(0, 10)

try {
  console.log("\n## El camino caliente no escribe")

  T.enableStats(true, file)
  T.countStat("t", "x", 2)
  T.countStat("t", "x", 2)
  check("contar no toca el disco", !existsSync(file))
  check("las cuentas esperan en el búfer", T.pendingStatOps() === 2)

  T.flushStats()
  check("el volcado escribe el fichero", existsSync(file))
  check("suma correcta tras el volcado", T.totalsOf(T.readStats(file)).t?.x === 4)
  check("el búfer se vacía", T.pendingStatOps() === 0)

  console.log("\n## Volcados sucesivos no duplican")

  T.countStat("t", "x", 1)
  T.flushStats()
  check("el segundo volcado suma solo lo nuevo", T.totalsOf(T.readStats(file)).t?.x === 5)
  T.flushStats()
  check("un volcado vacío no cambia nada", T.totalsOf(T.readStats(file)).t?.x === 5)

  console.log("\n## Distintos y medidores")

  T.countDistinctStat("t", "d", "fp1")
  T.countDistinctStat("t", "d", "fp1")
  T.countDistinctStat("t", "d", "fp2")
  T.flushStats()
  check("huellas distintas: una cuenta por huella", T.totalsOf(T.readStats(file)).t?.d === 2)
  T.countDistinctStat("t", "d", "fp2")
  T.flushStats()
  check("la misma huella otra vez: no cuenta", T.totalsOf(T.readStats(file)).t?.d === 2)

  T.gaugeStat("t", "g", 1)
  T.gaugeStat("t", "g", 9)
  T.flushStats()
  check("medidor: vale el último", T.readStats(file).gauges.t?.g === 9)

  console.log("\n## applyOps (puro)")

  const empty = { version: 1, days: {}, gauges: {}, seen: {} }
  const applied = T.applyOps(empty, [{ kind: "bump", module: "m", key: "k", by: 3, day: today }], new Date())
  check("aplica una cuenta sobre un almacén vacío", T.totalsOf(applied).m?.k === 3)
  check("el almacén de entrada no cambia", (empty.days as Record<string, unknown>)[today] === undefined)

  console.log("\n## Apagado")

  T.enableStats(false)
  T.countStat("t", "x", 100)
  check("apagado: no se cuenta", T.pendingStatOps() === 0)
  check("apagado: el total no cambia", T.totalsOf(T.readStats(file)).t?.x === 5)
} finally {
  T.enableStats(false)
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
