/**
 * `core/advisor-failover.ts` — candidatos del advisor, cortacircuitos y bloqueos por cuota.
 *
 * Usa un fichero de estado temporal para los bloqueos; el cortacircuitos es estado de
 * proceso (ver el módulo), así que cada caso parte de un acierto que lo cierra.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const F = await import(`${APEX}/core/advisor-failover.ts`)
const M = await import(`${APEX}/core/model-tiers.ts`)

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

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// ===========================================================================
console.log("\n## Candidatos de modelo (advisor.model)")

check("modelo suelto → él mismo", same(F.advisorCandidates("opencode/big-pickle"), ["opencode/big-pickle"]))
check("sin configuración → ninguno (modelo por defecto de OpenCode)", F.advisorCandidates(undefined).length === 0)
check(
  "tier:fast sin swarm.tiers → los de fábrica, en orden",
  same(F.advisorCandidates("tier:fast"), [...new Set(M.DEFAULT_TIERS.fast)]),
)
check(
  "tier:fast sigue swarm.tiers configurado (antes ignoraba la configuración)",
  same(
    F.advisorCandidates("tier:fast", null, { fast: ["custom/a#low", "custom/b#low"] }),
    ["custom/a#low", "custom/b#low", ...M.DEFAULT_TIERS.fast],
  ),
)
check(
  "tier:fast con swarm.tiers: lo aprendido va primero, luego lo configurado",
  same(
    F.advisorCandidates("tier:fast", { tiers: { fast: ["learned/x#low"] }, known: [] }, { fast: "custom/a#low" }).slice(0, 2),
    ["learned/x#low", "custom/a#low"],
  ),
)
check(
  "tier:fast con swarm.tiers: el nivel configurado sustituye a un fast de fábrica como primero",
  F.advisorCandidates("tier:fast", null, { fast: ["custom/a#low"] })[0] === "custom/a#low",
)
check(
  "tier:orchestrator sin configurar sigue de fábrica aunque haya otro nivel configurado",
  same(F.advisorCandidates("tier:orchestrator", null, { fast: ["custom/a#low"] }), [...new Set(M.DEFAULT_TIERS.orchestrator)]),
)
check("nivel desconocido → se descarta", F.advisorCandidates("tier:nope").length === 0)
check(
  "lista: modelo y nivel, sin repetir",
  same(
    F.advisorCandidates(["opencode/a/x", "tier:fast", "opencode/a/x"]),
    [...new Set(["opencode/a/x", ...M.DEFAULT_TIERS.fast])],
  ),
)
check("entradas vacías se ignoran", same(F.advisorCandidates(["  ", "opencode/a/x"]), ["opencode/a/x"]))

// ===========================================================================
console.log("\n## Elección del candidato (bloqueos y rotación)")

const dir = mkdtempSync(join(tmpdir(), "apex-advfo-"))
try {
  const cands = ["alfa/uno", "beta/dos"]
  const now = Date.now()
  check("primer candidato disponible", F.chooseAdvisorModel(cands, null, 0, now) === "alfa/uno")
  check("rotación desde el índice 1", F.chooseAdvisorModel(cands, null, 1, now) === "beta/dos")
  check("índice fuera de rango da la vuelta", F.chooseAdvisorModel(cands, null, 3, now) === "beta/dos")
  check("sin candidatos → undefined", F.chooseAdvisorModel([], null, 0, now) === undefined)

  const file = join(dir, "apex-swarm.json")
  M.writeState(file, M.withBlock({ tiers: {}, known: [] }, "alfa", now + 60_000))
  const learned = M.readState(file, now)
  check("proveedor bloqueado por cuota queda fuera", F.chooseAdvisorModel(cands, learned, 0, now) === "beta/dos")
  M.writeState(file, M.withBlock(M.withBlock({ tiers: {}, known: [] }, "alfa", now + 60_000), "beta", now + 60_000))
  const bothBlocked = M.readState(file, now)
  check("todos bloqueados → undefined", F.chooseAdvisorModel(cands, bothBlocked, 0, now) === undefined)
  check("el bloqueo vence", F.chooseAdvisorModel(cands, bothBlocked, 0, now + 120_000) === "alfa/uno")

  // Bloqueo por cuota en el fichero común
  const quotaFile = join(dir, "quota.json")
  F.blockAdvisorProvider("gamma", now, quotaFile)
  check("blockAdvisorProvider deja el bloqueo en el fichero", "gamma" in F.advisorBlockedProviders(now, quotaFile))
  F.blockAdvisorProvider("delta", now, quotaFile, 5 * 60_000)
  check(
    "enfriamiento del swarm (swarm.quotaCooldownMinutes) se respeta",
    "delta" in F.advisorBlockedProviders(now + 4 * 60_000, quotaFile) && !("delta" in F.advisorBlockedProviders(now + 6 * 60_000, quotaFile)),
  )
  check(
    "el bloqueo dura el enfriamiento",
    F.advisorBlockedProviders(now + F.ADVISOR_QUOTA_COOLDOWN_MS - 1, quotaFile).gamma !== undefined &&
      F.advisorBlockedProviders(now + F.ADVISOR_QUOTA_COOLDOWN_MS + 1, quotaFile).gamma === undefined,
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
console.log("\n## Cortacircuitos")

const cfg = { breakerAfterFailures: 3, breakerMinutes: 10 }
const t0 = 1_000_000_000
F.recordAdvisorSuccess()
check("cerrado al inicio", F.advisorBreakerUntil(t0) === undefined)
check("1er fallo no abre", F.recordAdvisorFailure("timeout", cfg, t0) === false)
check("2º fallo no abre", F.recordAdvisorFailure("timeout", cfg, t0) === false)
const before = F.advisorCandidateIndex()
check("3er fallo abre", F.recordAdvisorFailure("timeout", cfg, t0) === true)
check("abierto hasta t0 + breakerMinutes", F.advisorBreakerUntil(t0) === t0 + 10 * 60_000)
check("cerrado al vencer", F.advisorBreakerUntil(t0 + 10 * 60_000 + 1) === undefined)
check("un corte pasa al siguiente candidato", F.advisorCandidateIndex() === before + 1)
F.recordAdvisorSuccess()
check("un acierto cierra", F.advisorBreakerUntil(t0) === undefined)
F.recordAdvisorFailure("timeout", cfg, t0)
F.recordAdvisorFailure("timeout", cfg, t0)
F.recordAdvisorSuccess()
check("un acierto reinicia la cuenta", F.recordAdvisorFailure("timeout", cfg, t0) === false)
F.recordAdvisorSuccess()

// ===========================================================================
console.log("\n## Modelo en uso y proveedor")

check("providerOf sin barra → el texto", F.providerOf("solo") === "solo")
check("providerOf proveedor/modelo", F.providerOf("opencode/big-pickle") === "opencode")
F.noteAdvisorModel("opencode/big-pickle")
check("modelo en uso anotado", F.advisorModelInUse() === "opencode/big-pickle")

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
