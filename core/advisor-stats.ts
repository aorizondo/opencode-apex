/**
 * Apex Advisor — resumen para `/advisor-stats` (módulo puro, sin I/O).
 *
 * Cuenta lo que queda en el registro de auditoría (las últimas 100 evaluaciones) y el
 * estado de los fallos de modelo: modelo en uso, fallos seguidos, cortacircuitos y
 * bloqueos por cuota. Las cifras de pistas, consultas y propuestas (LEARN 2–3) no
 * existen todavía y no aparecen.
 */

import type { FailoverSnapshot } from "./advisor-failover.js"

/** Forma mínima de una entrada del registro de auditoría de advisor.ts. */
export interface StatsEntry {
  readonly timestamp: number
  readonly action: string
  readonly verdict: "allow" | "deny" | "ask"
  readonly reason: string
  readonly latencyMs: number
}

export interface StatsInput {
  readonly audit: readonly StatsEntry[]
  readonly failover: FailoverSnapshot
  /** Proveedores bloqueados por cuota ahora mismo: providerID → hasta cuándo (epoch ms). */
  readonly blocked: Record<string, number>
  /** Hasta cuándo está abierto el cortacircuitos (undefined = cerrado). */
  readonly breakerUntil?: number
  readonly now: number
  /** Tamaño máximo del registro (para el encabezado). */
  readonly maxEntries?: number
}

/** Motivo con que el advisor.ts anota una evaluación saltada por el cortacircuitos. */
export const BREAKER_SKIP_PREFIX = "breaker open"
/** Prefix of audit entries written before the English text; still counted. */
const LEGACY_BREAKER_SKIP_PREFIX = "cortacircuitos"
/** Sufijo con que se anota un veredicto servido desde la caché. */
export const CACHED_SUFFIX = " (cached)"

const utc = (ms: number): string => new Date(ms).toISOString().slice(11, 16) + " UTC"

export interface StatsCounts {
  readonly total: number
  readonly allow: number
  readonly deny: number
  readonly cached: number
  readonly noDecision: number
  readonly skippedByBreaker: number
  readonly averageLatencyMs?: number
}

/** Cuenta las entradas del registro por tipo. */
export function countAudit(audit: readonly StatsEntry[]): StatsCounts {
  let allow = 0
  let deny = 0
  let cached = 0
  let noDecision = 0
  let skippedByBreaker = 0
  let latencySum = 0
  let latencyN = 0
  for (const entry of audit) {
    if (entry.reason.startsWith(BREAKER_SKIP_PREFIX) || entry.reason.startsWith(LEGACY_BREAKER_SKIP_PREFIX)) {
      skippedByBreaker++
      continue
    }
    if (entry.verdict === "ask") {
      noDecision++
      continue
    }
    if (entry.verdict === "allow") allow++
    else deny++
    if (entry.reason.endsWith(CACHED_SUFFIX)) cached++
    latencySum += entry.latencyMs
    latencyN++
  }
  return {
    total: audit.length,
    allow,
    deny,
    cached,
    noDecision,
    skippedByBreaker,
    ...(latencyN > 0 ? { averageLatencyMs: Math.round(latencySum / latencyN) } : {}),
  }
}

/** Texto para el usuario: pocas líneas, cifras directas. */
export function renderAdvisorStats(input: StatsInput): string {
  const counts = countAudit(input.audit)
  const max = input.maxEntries ?? 100
  const decisions = counts.allow + counts.deny
  const lines: string[] = []

  lines.push(`[apex · advisor] last ${counts.total} evaluations (max ${max} in the log)`)
  lines.push(
    `decisions: ${decisions} (allow ${counts.allow} · deny ${counts.deny}) · from cache: ${counts.cached}` +
      (counts.averageLatencyMs !== undefined ? ` · average latency: ${counts.averageLatencyMs} ms` : ""),
  )
  lines.push(`no decision (timeout or error): ${counts.noDecision} · skipped by breaker: ${counts.skippedByBreaker}`)

  const f = input.failover
  const model = f.model ?? "(OpenCode default model)"
  lines.push(`model in use: ${model} · candidate ${f.candidate}`)

  const open = input.breakerUntil !== undefined && input.breakerUntil > input.now
  lines.push(
    `consecutive failures: ${f.failures} · breaker: ${open ? `open until ${utc(input.breakerUntil!)}` : "closed"} · times opened: ${f.trips}`,
  )
  if (f.lastFailure) lines.push(`last failure: ${f.lastFailure}${f.lastFailureAt ? ` (${utc(f.lastFailureAt)})` : ""}`)

  const blocked = Object.entries(input.blocked).filter(([, until]) => until > input.now)
  lines.push(
    blocked.length > 0
      ? `quota blocks: ${blocked.map(([provider, until]) => `${provider} until ${utc(until)}`).join(" · ")}`
      : "quota blocks: none",
  )

  return lines.join("\n")
}
