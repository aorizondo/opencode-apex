/**
 * `core/registry.ts` — bloqueo por ficha: un bloqueo caducado se retira sin carrera (oracle, 7),
 * y uno vivo no se roba.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const R = await import(`${APEX}/core/registry.ts`)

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

const dir = mkdtempSync(join(tmpdir(), "apex-lock-"))
try {
  console.log("\n## Bloqueo caducado")

  const file = join(dir, "ses_stale.json")
  const lock = `${file}.lock`
  mkdirSync(lock)
  const old = new Date(Date.now() - 60 * 60_000)
  utimesSync(lock, old, old)
  const ran = R.withFileLock(file, () => 42, 200, 10_000)
  check("un bloqueo de hace una hora se retira y la sección corre", ran === 42)
  check("el bloqueo retirado no queda en disco", !existsSync(lock))

  console.log("\n## Bloqueo vivo")

  mkdirSync(lock)
  const ranLive = R.withFileLock(file, () => 7, 30, 10_000)
  check("un bloqueo fresco no se roba: la sección corre sin él tras esperar", ranLive === 7)
  check("el bloqueo vivo sigue en su sitio", existsSync(lock))
  rmSync(lock, { recursive: true, force: true })

  console.log("\n## removeStaleLock")

  mkdirSync(lock)
  check("retirar uno fresco devuelve busy y lo deja", R.removeStaleLock(lock, 10_000) === "busy" && existsSync(lock))
  check("retirar uno que ya no existe devuelve retry", (rmSync(lock, { recursive: true, force: true }), R.removeStaleLock(lock, 10_000) === "retry"))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
