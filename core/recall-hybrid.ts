/**
 * Hybrid recall ranking (WORKBENCH D9, W14): lexical and embedding rankings merged by reciprocal rank fusion.
 *
 * Pure: no I/O, no runtime. The hook (core/wiki-recall.ts, memory lane) calls the daemon with a 300 ms timeout and
 * falls back to the lexical order when the semantic list is missing. Shadow mode only logs `shadowIds`
 * (core/recall-ledger.ts); the hybrid order is used only after the eval gate passes (scripts/recall-eval.ts).
 */

/** RRF constant (WORKBENCH D9). */
export const RRF_K = 60

/** Reciprocal rank fusion of ranked id lists. Ties keep the order of first appearance (lexical first). */
export function rrfScores(rankings: readonly (readonly string[])[], k: number = RRF_K): Map<string, number> {
  const scores = new Map<string, number>()
  for (const ranking of rankings) {
    const seen = new Set<string>()
    ranking.forEach((id, index) => {
      if (seen.has(id)) return
      seen.add(id)
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1))
    })
  }
  return scores
}

/** Hybrid order: RRF over the lexical and semantic lists, best first, at most `limit` ids. */
export function hybridRank(lexical: readonly string[], semantic: readonly string[], limit = 10, k: number = RRF_K): string[] {
  const scores = rrfScores([lexical, semantic], k)
  const order = new Map<string, number>()
  ;[...lexical, ...semantic].forEach((id) => {
    if (!order.has(id)) order.set(id, order.size)
  })
  return [...scores.keys()]
    .sort((a, b) => (scores.get(b)! - scores.get(a)!) || (order.get(a)! - order.get(b)!))
    .slice(0, limit)
}

/** nDCG@k with binary relevance. 0 when nothing relevant is ranked. */
export function ndcgAt(ranked: readonly string[], relevant: ReadonlySet<string>, k: number): number {
  let dcg = 0
  ranked.slice(0, k).forEach((id, index) => {
    if (relevant.has(id)) dcg += 1 / Math.log2(index + 2)
  })
  const ideal = Math.min(relevant.size, k)
  let best = 0
  for (let i = 0; i < ideal; i++) best += 1 / Math.log2(i + 2)
  return best === 0 ? 0 : dcg / best
}

/** Recall@k: share of the relevant ids that appear in the first k. 0 when there are no relevant ids. */
export function recallAt(ranked: readonly string[], relevant: ReadonlySet<string>, k: number): number {
  if (relevant.size === 0) return 0
  const hits = ranked.slice(0, k).filter((id) => relevant.has(id)).length
  return hits / relevant.size
}

/** Nearest-rank percentile (p in 0..100). 0 for no values. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil((p / 100) * sorted.length) - 1
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!
}

/** One labelled query: the relevant ids and the two rankings to compare (lexical order, semantic order). */
export interface EvalCase {
  readonly query: string
  readonly relevant: readonly string[]
  readonly lexical: readonly string[]
  readonly semantic: readonly string[]
}

export interface EvalMetrics {
  readonly ndcg3: number
  readonly r3: number
}

export interface EvalGate {
  readonly cases: number
  readonly lexical: EvalMetrics
  readonly hybrid: EvalMetrics
  readonly p95Ms: number
  readonly staleBefore: number
  readonly staleAfter: number
  readonly gate: "pass" | "fail"
  /** Why the gate failed; empty on pass. */
  readonly reasons: readonly string[]
}

/** The W14 gate (WORKBENCH §3): hybrid nDCG@3 ≥ lexical +10 % relative, p95 ≤ 300 ms, no rise in stale deliveries. */
export const GATE_MIN_RELATIVE_GAIN = 0.1
export const GATE_MAX_P95_MS = 300
/** Fewer labelled deliveries than this and the gate fails (WORKBENCH §3 W14: at least 50 labels). */
export const GATE_MIN_LABELLED = 50
/** Share of semantic queries that failed or timed out above which the gate fails. */
export const GATE_MAX_FAILURE_RATE = 0.05
/** A stored gate older than this is ignored by the hook (the wiki and the model drift). */
export const GATE_MAX_AGE_MS = 30 * 86_400_000
/** A stored gate is ignored when the indexed entry count moved by more than this share since the eval. */
export const GATE_MAX_ENTRY_DRIFT = 0.2

export function evaluateCases(
  cases: readonly EvalCase[],
  p95Ms: number,
  stale: { before: number; after: number },
  failureRate = 0,
): EvalGate {
  const mean = (values: number[]): number => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length)
  const lexical = {
    ndcg3: mean(cases.map((c) => ndcgAt(c.lexical, new Set(c.relevant), 3))),
    r3: mean(cases.map((c) => recallAt(c.lexical, new Set(c.relevant), 3))),
  }
  const hybrid = {
    ndcg3: mean(cases.map((c) => ndcgAt(hybridRank(c.lexical, c.semantic, 10), new Set(c.relevant), 3))),
    r3: mean(cases.map((c) => recallAt(hybridRank(c.lexical, c.semantic, 10), new Set(c.relevant), 3))),
  }
  const reasons: string[] = []
  if (cases.length === 0) reasons.push("no labelled cases")
  if (lexical.ndcg3 === 0) reasons.push("lexical nDCG@3 is zero: no signal to compare")
  else if (hybrid.ndcg3 < lexical.ndcg3 * (1 + GATE_MIN_RELATIVE_GAIN)) reasons.push("hybrid nDCG@3 is below lexical +10%")
  if (p95Ms > GATE_MAX_P95_MS) reasons.push(`p95 ${Math.round(p95Ms)} ms is above ${GATE_MAX_P95_MS} ms`)
  if (failureRate > GATE_MAX_FAILURE_RATE) reasons.push(`semantic query failed in ${Math.round(failureRate * 100)} % of attempts (limit ${GATE_MAX_FAILURE_RATE * 100} %)`)
  if (stale.after > stale.before) reasons.push("stale deliveries rose")
  return {
    cases: cases.length,
    lexical,
    hybrid,
    p95Ms,
    staleBefore: stale.before,
    staleAfter: stale.after,
    gate: reasons.length === 0 ? "pass" : "fail",
    reasons,
  }
}

/** What the eval stored next to the gate (embed-client.ts writes it): the model, the daemon dim, the index size, when. */
export interface StoredGateFacts {
  readonly gate: "pass" | "fail"
  readonly cases: number
  readonly model: string
  readonly dim?: number
  readonly indexed: number
  readonly at: number
}

/** What the hook knows now: the model it queries, the daemon's dim when it has been seen, the indexed entry count. */
export interface GateCurrent {
  readonly model: string
  readonly dim?: number
  readonly indexed: number
}

/**
 * Why a stored gate must not order the recall, or undefined when it may. A gate counts only if it passed, was run for
 * this model (and this dim, when both sides know it), still has at least GATE_MIN_LABELLED cases, is younger than
 * GATE_MAX_AGE_MS, and the indexed entry count moved by at most GATE_MAX_ENTRY_DRIFT since the eval.
 */
export function gateMismatch(stored: StoredGateFacts | undefined, now: number, current: GateCurrent): string | undefined {
  if (!stored) return "no eval gate"
  if (stored.gate !== "pass") return "gate did not pass"
  if (stored.model !== current.model) return "gate was run for another model"
  if (stored.dim !== undefined && current.dim !== undefined && stored.dim !== current.dim) return "gate was run for another dim"
  if (stored.cases < GATE_MIN_LABELLED) return `gate has fewer than ${GATE_MIN_LABELLED} labelled cases`
  if (now - stored.at > GATE_MAX_AGE_MS) return "gate expired"
  const base = Math.max(stored.indexed, 1)
  if (Math.abs(current.indexed - stored.indexed) / base > GATE_MAX_ENTRY_DRIFT) return "indexed entries changed since the eval"
  return undefined
}
