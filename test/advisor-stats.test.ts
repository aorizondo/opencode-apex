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
console.log("\n## Counts")

const counts = S.countAudit(audit)
check("total", counts.total === 5)
check("allow / deny", counts.allow === 2 && counts.deny === 1)
check("cached", counts.cached === 1)
check("no decision (timeout or error) is not a decision", counts.noDecision === 1)
check("skipped by breaker", counts.skippedByBreaker === 1)
check("average latency of decisions", counts.averageLatencyMs === 133, String(counts.averageLatencyMs))
check("no decisions, no average latency", S.countAudit([]).averageLatencyMs === undefined)

// ===========================================================================
console.log("\n## Text")

const failover = { failures: 1, openUntil: 0, trips: 2, candidate: 1, model: "opencode/big-pickle", lastFailure: "timeout", lastFailureAt: now }
const quiet = S.renderAdvisorStats({ audit, failover, blocked: {}, now, maxEntries: 100 })
check("header with the evaluation count", quiet.includes("last 5 evaluations (max 100"))
check("decisions and from cache", quiet.includes("decisions: 3 (allow 2 · deny 1) · from cache: 1"))
check("model in use", quiet.includes("model in use: opencode/big-pickle · candidate 1"))
check("breaker closed", quiet.includes("breaker: closed · times opened: 2"))
check("no quota blocks", quiet.includes("quota blocks: none"))
check("last failure with UTC time", quiet.includes("last failure: timeout (12:00 UTC)"))

const open = S.renderAdvisorStats({
  audit,
  failover: { ...failover, openUntil: now + 600_000 },
  blocked: { opencode: now + 3_600_000, viejo: now - 1 },
  breakerUntil: now + 600_000,
  now,
})
check("breaker open with its time", open.includes("breaker: open until 12:10 UTC"))
check("live quota blocks listed, expired ones not", open.includes("quota blocks: opencode until 13:00 UTC") && !open.includes("viejo"))

const noModel = S.renderAdvisorStats({ audit: [], failover: { failures: 0, openUntil: 0, trips: 0, candidate: 0 }, blocked: {}, now })
check("no model noted, says so", noModel.includes("(OpenCode default model)"))

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
