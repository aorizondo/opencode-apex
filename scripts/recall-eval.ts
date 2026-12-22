/**
 * Eval harness of the W14 gate (WORKBENCH §3): lexical vs hybrid recall over labelled deliveries.
 *
 * Input: a JSONL file, one labelled delivery per line (ids and numbers only, plus the query text the labels were made for):
 *   {"query": "…", "relevant": ["id"], "lexical": ["id", …], "semantic": ["id", …],
 *    "semanticMs": 12, "stale": ["id"]}
 *   - relevant: ids the person or the judge marked relevant (memory.label, scripts/recall-label.ts).
 *   - lexical / semantic: the ranked ids of the two rankings (semantic from the daemon's /workbench/embed/query).
 *   - semanticMs: the daemon's query time for this delivery (p95 is taken over these).
 *   - stale: ids the wiki flags as stale; a stale id in the top 3 is a stale delivery.
 *
 * Prints nDCG@3 and R@3 for both rankings, p95 of semanticMs, the stale counts and the gate verdict
 * (core/recall-hybrid.ts evaluateCases). Exit 0 on pass; with --strict, exit 1 on fail. Reads files only.
 *
 * Usage: bun scripts/recall-eval.ts <cases.jsonl> [--json] [--strict]
 */

import { readFileSync } from "node:fs"
import { evaluateCases, hybridRank, percentile, type EvalCase } from "../core/recall-hybrid.js"

interface Case extends EvalCase {
  readonly semanticMs: number | undefined
  readonly stale: readonly string[]
}

const DELIVERED_TOP = 3

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : undefined

/** One case per line; a bad line stops the run with its number (the content is not echoed). */
export function parseCases(text: string): Case[] {
  return text
    .split("\n")
    .map((line, i) => ({ line: line.trim(), no: i + 1 }))
    .filter((item) => item.line !== "")
    .map(({ line, no }) => {
      let raw: Record<string, unknown>
      try {
        raw = JSON.parse(line) as Record<string, unknown>
      } catch {
        throw new Error(`line ${no}: not JSON`)
      }
      const relevant = strings(raw.relevant)
      const lexical = strings(raw.lexical)
      const semantic = strings(raw.semantic)
      const stale = raw.stale === undefined ? [] : strings(raw.stale)
      if (typeof raw.query !== "string" || !relevant || !lexical || !semantic || !stale) throw new Error(`line ${no}: wrong shape`)
      const semanticMs = typeof raw.semanticMs === "number" ? raw.semanticMs : undefined
      return { query: raw.query, relevant, lexical, semantic, semanticMs, stale }
    })
}

/** Stale ids in the first `DELIVERED_TOP` of a ranking. */
export const staleDelivered = (ranked: readonly string[], stale: readonly string[]): number =>
  ranked.slice(0, DELIVERED_TOP).filter((id) => stale.includes(id)).length

function main(): void {
  const args = process.argv.slice(2)
  const file = args.find((a) => !a.startsWith("--"))
  if (!file) {
    console.error("usage: bun scripts/recall-eval.ts <cases.jsonl> [--json] [--strict]")
    process.exit(2)
  }
  const cases = parseCases(readFileSync(file, "utf8"))
  const latencies = cases.flatMap((c) => (c.semanticMs === undefined ? [] : [c.semanticMs]))
  const p95 = percentile(latencies, 95)
  const staleBefore = cases.reduce((sum, c) => sum + staleDelivered(c.lexical, c.stale), 0)
  const staleAfter = cases.reduce((sum, c) => sum + staleDelivered(hybridRank(c.lexical, c.semantic, 10), c.stale), 0)
  const gate = evaluateCases(cases, p95, { before: staleBefore, after: staleAfter })
  const result = { ...gate, latencySamples: latencies.length }

  if (args.includes("--json")) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    const pct = (n: number) => `${(n * 100).toFixed(1)} %`
    console.log(`cases ${gate.cases} (latency samples ${latencies.length})`)
    console.log(`lexical  nDCG@3 ${gate.lexical.ndcg3.toFixed(3)}  R@3 ${pct(gate.lexical.r3)}`)
    console.log(`hybrid   nDCG@3 ${gate.hybrid.ndcg3.toFixed(3)}  R@3 ${pct(gate.hybrid.r3)}`)
    console.log(`p95 ${Math.round(p95)} ms  stale in top ${DELIVERED_TOP}: lexical ${staleBefore}, hybrid ${staleAfter}`)
    console.log(`gate ${gate.gate}${gate.reasons.length ? `: ${gate.reasons.join("; ")}` : ""}`)
  }
  if (args.includes("--strict") && gate.gate === "fail") process.exit(1)
}

if (import.meta.main) main()
