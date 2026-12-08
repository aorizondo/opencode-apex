/**
 * `core/advisor-stats.ts` — cifras de `/advisor-stats` a partir del registro de auditoría.
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const S = await import(`${APEX}/core/advisor-stats.ts`)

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

const now = Date.UTC(2026, 11, 8, 12, 0, 0)
const audit = [
  { timestamp: now, action: "shell", verdict: "allow", reason: "vale (cached)", latencyMs: 0 },
  { timestamp: now, action: "shell", verdict: "allow", reason: "vale", latencyMs: 100 },
  { timestamp: now, action: "shell", verdict: "deny", reason: "no", latencyMs: 300 },
  { timestamp: now, action: "shell", verdict: "ask", reason: "sin decisión del advisor (timeout/error)", latencyMs: 10000 },
  { timestamp: now, action: "shell", verdict: "ask", reason: "cortacircuitos abierto hasta 12:10 UTC", latencyMs: 0 },
]

// ===========================================================================
console.log("\n## Conteo")

const counts = S.countAudit(audit)
check("total", counts.total === 5)
check("allow / deny", counts.allow === 2 && counts.deny === 1)
check("cacheadas", counts.cached === 1)
check("sin decisión (plazo o error) no cuenta como decisión", counts.noDecision === 1)
check("saltadas por cortacircuitos", counts.skippedByBreaker === 1)
check("latencia media de las decisiones", counts.averageLatencyMs === 133, String(counts.averageLatencyMs))
check("sin decisiones, sin latencia media", S.countAudit([]).averageLatencyMs === undefined)

// ===========================================================================
console.log("\n## Texto")

const failover = { failures: 1, openUntil: 0, trips: 2, candidate: 1, model: "opencode/big-pickle", lastFailure: "timeout", lastFailureAt: now }
const quiet = S.renderAdvisorStats({ audit, failover, blocked: {}, now, maxEntries: 100 })
check("encabezado con el número de evaluaciones", quiet.includes("últimas 5 evaluaciones (máximo 100"))
check("decisiones y desde caché", quiet.includes("decisiones: 3 (allow 2 · deny 1) · desde caché: 1"))
check("modelo en uso", quiet.includes("modelo en uso: opencode/big-pickle · candidato 1"))
check("cortacircuitos cerrado", quiet.includes("cortacircuitos: cerrado · veces abierto: 2"))
check("sin bloqueos", quiet.includes("bloqueos por cuota: ninguno"))
check("último fallo con hora UTC", quiet.includes("último fallo: timeout (12:00 UTC)"))

const open = S.renderAdvisorStats({
  audit,
  failover: { ...failover, openUntil: now + 600_000 },
  blocked: { opencode: now + 3_600_000, viejo: now - 1 },
  breakerUntil: now + 600_000,
  now,
})
check("cortacircuitos abierto con su hora", open.includes("cortacircuitos: abierto hasta 12:10 UTC"))
check("bloqueos vivos listados, los vencidos no", open.includes("bloqueos por cuota: opencode hasta 13:00 UTC") && !open.includes("viejo"))

const noModel = S.renderAdvisorStats({ audit: [], failover: { failures: 0, openUntil: 0, trips: 0, candidate: 0 }, blocked: {}, now })
check("sin modelo anotado, lo dice", noModel.includes("(modelo por defecto de OpenCode)"))

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
