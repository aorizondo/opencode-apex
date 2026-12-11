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
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`)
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
// ===========================================================================
console.log("\n## Modelos técnicos del mantenimiento (solo módulos encendidos)")

const off = F.technicalSpecs({ advisorOn: false, learnOn: true, advisorModel: "opencode/a", librarianModel: "tier:fast" })
check("advisor apagado: ni advisor ni bibliotecario se revisan", off.advisor === undefined && off.librarian === undefined)
const noLearn = F.technicalSpecs({ advisorOn: true, learnOn: false, advisorModel: "opencode/a" })
check("aprendizaje apagado: el advisor sí, el bibliotecario no", noLearn.advisor === "opencode/a" && noLearn.librarian === undefined)
const defaults = F.technicalSpecs({ advisorOn: true, learnOn: true })
check("sin configurar: el bibliotecario revisa tier:fast, el advisor nada", defaults.librarian === "tier:fast" && defaults.advisor === undefined)
const custom = F.technicalSpecs({ advisorOn: true, learnOn: true, librarianModel: ["opencode/b", "tier:deep"] })
check("bibliotecario configurado: su lista", same(custom.librarian, ["opencode/b", "tier:deep"]))
check(
  "specIsTiered: solo si la primera entrada es un nivel",
  F.specIsTiered("tier:fast") && F.specIsTiered(["tier:deep", "x/y"]) && !F.specIsTiered("opencode/a") && !F.specIsTiered(undefined) && !F.specIsTiered(["x/y", "tier:fast"]),
)

// ===========================================================================
console.log("\n## Fallo de cuota en una sesión del advisor")

const recorder = () => {
  const c = { blocked: [] as string[], advanced: 0 }
  const deps = { block: (p: string) => void c.blocked.push(p), advance: () => void c.advanced++ }
  return { c, deps }
}
const quotaError = { type: "provider.quota" }
{
  const { c, deps } = recorder()
  const got = F.handleAdvisorQuotaFailure({ error: quotaError, noted: "notaprov/x", inUse: "usoprov/y" }, deps)
  check("con nota: bloquea el proveedor de la nota, no el del advisor en uso", got === "notaprov" && same(c.blocked, ["notaprov"]) && c.advanced === 1, c)
}
{
  const { c, deps } = recorder()
  const got = F.handleAdvisorQuotaFailure({ error: quotaError, inUse: "usoprov/y" }, deps)
  check("sin nota: cae al modelo del advisor en uso", got === "usoprov" && same(c.blocked, ["usoprov"]), c)
}
{
  const { c, deps } = recorder()
  const got = F.handleAdvisorQuotaFailure({ error: quotaError }, deps)
  check("sin modelo conocido: no bloquea nada", got === undefined && c.blocked.length === 0 && c.advanced === 0, c)
}
{
  const { c, deps } = recorder()
  const got = F.handleAdvisorQuotaFailure({ error: { type: "provider.rate-limit", status: 429 }, noted: "p/x" }, deps)
  check("error que no es de cuota: no bloquea (cuenta como fallo de modelo)", got === undefined && c.blocked.length === 0 && c.advanced === 0, c)
}

// Un fallo llega a dos reclamantes del bus: solo uno lo trata (core/event-claim.ts, advisor.turn).
{
  const { claimForInstance } = await import(`${APEX}/core/event-claim.ts`)
  const { c, deps } = recorder()
  const event = { id: "evt_advisor_quota_once", type: "session.execution.failed", data: { sessionID: "ses_adv_once", error: quotaError } }
  for (let i = 0; i < 2; i++)
    if (claimForInstance(event, "advisor.turn")) F.handleAdvisorQuotaFailure({ error: quotaError, noted: "oncep/x" }, deps)
  check("dos reclamos del mismo fallo: un solo bloqueo y un solo avance", same(c.blocked, ["oncep"]) && c.advanced === 1, c)

  const file = mkdtempSync(join(tmpdir(), "apex-advquota-"))
  try {
    const quotaFile = join(file, "quota.json")
    const now = Date.now()
    F.handleAdvisorQuotaFailure({ error: quotaError, noted: "filep/x" }, { block: (p: string) => F.blockAdvisorProvider(p, now, quotaFile), advance: () => {} })
    check("el bloqueo llega al fichero común, con el enfriamiento del advisor", "filep" in F.advisorBlockedProviders(now, quotaFile))
  } finally {
    rmSync(file, { recursive: true, force: true })
  }
}

// ===========================================================================
console.log("\n## Librarian quota failure: one owner (swarm on → swarm.ts, swarm off → advisor.ts)")
{
  const blocked: string[] = []
  const block = (p: string) => void blocked.push(p)
  check(
    "swarm on: advisor.ts leaves it to the swarm",
    F.handleLibrarianQuotaFailure({ swarmOn: true, error: quotaError, noted: "libp/x" }, { block }) === undefined && blocked.length === 0,
    blocked,
  )
  check(
    "swarm off: advisor.ts blocks the provider of the librarian session's model",
    F.handleLibrarianQuotaFailure({ swarmOn: false, error: quotaError, noted: "libp/x" }, { block }) === "libp" && same(blocked, ["libp"]),
    blocked,
  )
  const before = blocked.length
  check(
    "swarm off, not a quota failure: nothing blocked",
    F.handleLibrarianQuotaFailure({ swarmOn: false, error: { type: "provider.rate-limit", status: 429 }, noted: "libp/x" }, { block }) === undefined && blocked.length === before,
  )
  check(
    "swarm off, no model note: nothing blocked",
    F.handleLibrarianQuotaFailure({ swarmOn: false, error: quotaError }, { block }) === undefined && blocked.length === before,
  )

  // The model note expires: the session's own model (session.get) is the fallback, only for the librarian agent.
  check("librarianSessionModel: valid note wins", F.librarianSessionModel("note/x", { agent: "apex-librarian", model: { providerID: "live", id: "y" } }, "apex-librarian") === "note/x")
  check("librarianSessionModel: expired note falls back to session.get", F.librarianSessionModel(undefined, { agent: "apex-librarian", model: { providerID: "live", id: "y" } }, "apex-librarian") === "live/y")
  check("librarianSessionModel: another agent's session is not the librarian's", F.librarianSessionModel(undefined, { agent: "build", model: { providerID: "live", id: "y" } }, "apex-librarian") === undefined)
  check("librarianSessionModel: no model known", F.librarianSessionModel(undefined, { agent: "apex-librarian" }, "apex-librarian") === undefined && F.librarianSessionModel(undefined, undefined, "apex-librarian") === undefined)
  const fromInfo = F.librarianSessionModel(undefined, { agent: "apex-librarian", model: { providerID: "live", id: "y" } }, "apex-librarian")
  const lookedUp: string[] = []
  check(
    "swarm off, note expired: the provider from session.get is blocked",
    F.handleLibrarianQuotaFailure({ swarmOn: false, error: quotaError, noted: fromInfo }, { block: (p: string) => void lookedUp.push(p) }) === "live" && same(lookedUp, ["live"]),
    lookedUp,
  )

  const { claimForInstance } = await import(`${APEX}/core/event-claim.ts`)
  const event = { id: "evt_librarian_quota_once", type: "session.execution.failed", data: { sessionID: "ses_lib_once", error: quotaError } }
  const once: string[] = []
  for (let i = 0; i < 2; i++)
    if (claimForInstance(event, "advisor.librarianFailed"))
      F.handleLibrarianQuotaFailure({ swarmOn: false, error: quotaError, noted: "libonce/x" }, { block: (p: string) => void once.push(p) })
  check("two claims of the same failure: one block", same(once, ["libonce"]), once)
  // Both claim keys are independent: the librarian claim does not consume the swarm's or the advisor's.
  check("the swarm and advisor.turn claims stay available", claimForInstance(event, "swarm.failed") && claimForInstance(event, "advisor.turn"))
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
