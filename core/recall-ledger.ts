/**
 * Recall ledger (WORKBENCH §2, W4): one JSON line per recall decision, in
 * `<stateDirectory>/apex/memory/recall-AAAA-MM.jsonl` (one file per month, UTC).
 *
 * It records what the OpenCode DB lacks: which wiki entries were selected for a root session and whether they
 * were delivered (`deliver`) or held out (`holdout`, WORKBENCH D8). IDs, counts and hashes only: the query
 * is stored as its hash, and no entry text is ever written. Empty selections are logged too (`ids: []`).
 */

import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { stateDirectory } from "./server-endpoint.js"

export type RecallArm = "deliver" | "holdout"
/** The delivery path: the person's message (`prompt`), a repeated tool error (`error`), an advisor hint (`hint`). */
export type RecallKind = "prompt" | "error" | "hint"

export interface RecallLine {
  at: number
  sessionID: string
  rootID: string
  kind: RecallKind
  /** Only `prompt` can be held out; `error` and `hint` are always `deliver`. */
  arm: RecallArm
  /** Keys of the selected entries (empty when nothing was selected). */
  ids: string[]
  /** Length of the rendered (redacted) message; 0 when nothing was selected. */
  chars: number
  /** sha256 of the query, 12 hex. The query text is never stored. */
  queryHash: string
  /** Best lexical score of the query over the index (0 when the query matches nothing). */
  topScore: number
  latencyMs: number
  /** Which order chose `ids`: lexical, or hybrid (only after the eval gate passed). */
  ranker: "lexical" | "hybrid"
  /**
   * Shadow ranking (WORKBENCH D9): the embedding order of the same query, logged but never delivered. Absent when the
   * semantic query did not run or timed out. Eval (memory.embeddings.eval) reads only rows that carry it.
   */
  shadowIds?: string[]
  /** Time of the semantic query (daemon round trip), ms. Absent when it did not run. A timeout or failure counts as budget + 1. */
  semanticMs?: number
  /** Why the semantic query failed (`timeout`, `daemon-not-running`, ...). Absent on success. Eval counts these as failures. */
  semanticError?: string
  /**
   * First row written for the root after its recall state was created (`start`: a new root, or a new process that lost
   * the state) or cleared by a compaction (`compaction`). Absent on every other row and on rows written before 2.5.2.
   * It tells a repeated entry after a compaction (intended) from one after a restart (a duplicate).
   */
  reset?: "start" | "compaction"
}

/** `<stateDirectory>/apex/memory` (WORKBENCH §2). */
export function memoryDirectory(base: string = stateDirectory()): string {
  return join(base, "apex", "memory")
}

/** `recall-AAAA-MM.jsonl` of an instant (UTC month). */
export const recallLedgerFile = (dir: string, at: number): string => join(dir, `recall-${new Date(at).toISOString().slice(0, 7)}.jsonl`)

const digest = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex")

/** sha256 of the query, first 12 hex. */
export const queryHash = (query: string): string => digest(query).slice(0, 12)

/**
 * Arm of a root session: `hash(rootID) mod 100 < holdoutPct` (WORKBENCH D8). Deterministic, so a root stays in
 * one arm for its whole life. 0 = every root is delivered; 100 = every root is held out. Out-of-range values clamp.
 */
export function armOf(rootID: string, holdoutPct: number): RecallArm {
  const pct = Number.isFinite(holdoutPct) ? Math.min(100, Math.max(0, holdoutPct)) : 0
  if (pct <= 0) return "deliver"
  const bucket = parseInt(digest(rootID).slice(0, 8), 16) % 100
  return bucket < pct ? "holdout" : "deliver"
}

/** Appends a line to the month of its `at`. A failure is logged and ignored: recall never fails on its ledger. */
export function appendRecall(line: RecallLine, dir: string = memoryDirectory()): boolean {
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(recallLedgerFile(dir, line.at), `${JSON.stringify(line)}\n`, "utf8")
    return true
  } catch (error) {
    console.error(`[apex.recall] could not write the recall ledger, ignored: ${String(error)}`)
    return false
  }
}

/** All lines of all months, in file order. Broken lines are skipped. */
export function readRecallLedger(dir: string = memoryDirectory()): RecallLine[] {
  let names: string[]
  try {
    names = readdirSync(dir)
      .filter((name) => /^recall-\d{4}-\d{2}\.jsonl$/.test(name))
      .sort()
  } catch {
    return []
  }
  const out: RecallLine[] = []
  for (const name of names) {
    for (const raw of readFileSync(join(dir, name), "utf8").split("\n")) {
      if (!raw.trim()) continue
      try {
        out.push(JSON.parse(raw) as RecallLine)
      } catch {
        // line truncated by a cut: ignored
      }
    }
  }
  return out
}
