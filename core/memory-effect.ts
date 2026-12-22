/**
 * Recall effect and relevance labels (WORKBENCH §2 `memory.effect` / `memory.label`, D8, W10; read by W14).
 *
 * memory.effect (computeEffect, pure): reads the recall ledger (core/recall-ledger.ts) over `days`. Only roots with a
 * non-empty selection are compared (ledger lines with ids.length > 0); a root's arm is its first line's arm. Per-root
 * session metrics come from a StatsLoader (the DB join, WORKBENCH D2). Without a loader the metrics are null and only
 * the counts are real.
 *
 * Label record format: one JSON line per label in `<memoryDir>/labels.jsonl`:
 *   { v: 1, at: <epoch ms written>, deliveryAt: <ledger line `at`>, sessionID: <ledger sessionID>,
 *     id: <entry key that was delivered>, relevant: boolean, source: "person" | "judge" }
 * A label addresses one delivery: (deliveryAt, sessionID, id) must match a ledger line (wb-memory-rpc checks it).
 * effectiveLabels(): per (deliveryAt, sessionID, id), a "person" label beats a "judge" label; among equal sources the
 * latest record (last line) wins. The embeddings gate (W14) reads effectiveLabels and needs at least 50 of them.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { RecallLine } from "./recall-ledger.js"

export const LABELS_FILE = "labels.jsonl"
const DAY_MS = 86_400_000
const TOP_ENTRIES = 20

export type LabelSource = "person" | "judge"

export interface LabelRecord {
  readonly v: 1
  readonly at: number
  readonly deliveryAt: number
  readonly sessionID: string
  readonly id: string
  readonly relevant: boolean
  readonly source: LabelSource
}

/** Per-root session metrics from the DB (WORKBENCH D2). Undefined fields are unknown for that root. */
export interface SessionStats {
  readonly steps: number
  readonly tokens: number
  readonly toolCalls: number
  readonly toolErrors: number
  readonly corrections: number
  /** Steps until the session went idle, undefined when it never did. */
  readonly stepsToIdle?: number
}

/** Stats of the given roots that started at or after `sinceMs`. Missing roots are simply absent. */
export type StatsLoader = (rootIDs: readonly string[], sinceMs: number) => Map<string, SessionStats>

/** The default: no DB join yet, so every metric is null. */
export const noStats: StatsLoader = () => new Map()

// Type aliases below: the RPC replies must be assignable to Record<string, unknown> (WbHandler).
export type ArmSummary = {
  /** Roots with a non-empty selection in this arm. */
  readonly n: number
  /** Roots of this arm that have stats. */
  readonly withStats: number
  readonly stepsToIdle: number | null
  readonly tokensPerStep: number | null
  readonly toolErrRate: number | null
  readonly corrections: number | null
}

export type EffectResult = {
  readonly window: { readonly days: number; readonly since: number; readonly until: number }
  readonly arms: { readonly deliver: ArmSummary; readonly holdout: ArmSummary }
  /** deliver minus holdout of the per-root tokens per step: difference and 95 % interval; null below 2 roots per arm with stats. */
  readonly ci: { readonly tokensPerStep: { readonly diff: number; readonly lo: number; readonly hi: number } | null }
  readonly perEntry: readonly { readonly id: string; readonly deliveries: number; readonly roots: number }[]
}

const mean = (values: readonly number[]): number | null => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length)

function variance(values: readonly number[]): number {
  const m = mean(values) ?? 0
  return values.length < 2 ? 0 : values.reduce((acc, v) => acc + (v - m) ** 2, 0) / (values.length - 1)
}

function summarize(roots: readonly string[], arm: "deliver" | "holdout", stats: Map<string, SessionStats>, armOfRoot: Map<string, string>): ArmSummary {
  const mine = roots.filter((root) => armOfRoot.get(root) === arm)
  const withStats = mine.map((root) => stats.get(root)).filter((s): s is SessionStats => s !== undefined)
  const steps = withStats.reduce((acc, s) => acc + s.steps, 0)
  const tokens = withStats.reduce((acc, s) => acc + s.tokens, 0)
  const calls = withStats.reduce((acc, s) => acc + s.toolCalls, 0)
  const errors = withStats.reduce((acc, s) => acc + s.toolErrors, 0)
  const idle = withStats.map((s) => s.stepsToIdle).filter((v): v is number => v !== undefined)
  const corrections = withStats.map((s) => s.corrections)
  return {
    n: mine.length,
    withStats: withStats.length,
    stepsToIdle: mean(idle),
    tokensPerStep: steps > 0 ? tokens / steps : null,
    toolErrRate: calls > 0 ? errors / calls : null,
    corrections: mean(corrections),
  }
}

/** Effect of recall over the ledger lines of the last `days` (see the header). Pure: `now` and the stats are inputs. */
export function computeEffect(ledger: readonly RecallLine[], days: number, now: number, stats: Map<string, SessionStats> = new Map()): EffectResult {
  const since = now - days * DAY_MS
  const lines = ledger.filter((line) => line.at >= since && line.at <= now && line.ids.length > 0)
  const armOfRoot = new Map<string, string>()
  for (const line of lines) if (!armOfRoot.has(line.rootID)) armOfRoot.set(line.rootID, line.arm)
  const roots = [...armOfRoot.keys()]
  const deliver = summarize(roots, "deliver", stats, armOfRoot)
  const holdout = summarize(roots, "holdout", stats, armOfRoot)

  const perRootTps = (arm: string): number[] =>
    roots
      .filter((root) => armOfRoot.get(root) === arm)
      .map((root) => stats.get(root))
      .filter((s): s is SessionStats => s !== undefined && s.steps > 0)
      .map((s) => s.tokens / s.steps)
  const a = perRootTps("deliver")
  const b = perRootTps("holdout")
  let ci: EffectResult["ci"]["tokensPerStep"] = null
  if (a.length >= 2 && b.length >= 2) {
    const diff = (mean(a) ?? 0) - (mean(b) ?? 0)
    const se = Math.sqrt(variance(a) / a.length + variance(b) / b.length)
    ci = { diff, lo: diff - 1.96 * se, hi: diff + 1.96 * se }
  }

  const counts = new Map<string, { deliveries: number; roots: Set<string> }>()
  for (const line of lines) {
    if (line.arm !== "deliver") continue
    for (const id of line.ids) {
      const row = counts.get(id) ?? { deliveries: 0, roots: new Set<string>() }
      row.deliveries++
      row.roots.add(line.rootID)
      counts.set(id, row)
    }
  }
  const perEntry = [...counts.entries()]
    .map(([id, row]) => ({ id, deliveries: row.deliveries, roots: row.roots.size }))
    .sort((x, y) => y.deliveries - x.deliveries || x.id.localeCompare(y.id))
    .slice(0, TOP_ENTRIES)

  return { window: { days, since, until: now }, arms: { deliver, holdout }, ci: { tokensPerStep: ci }, perEntry }
}

export function labelsPath(memoryDir: string): string {
  return join(memoryDir, LABELS_FILE)
}

/** Appends one label record. Creates the dir on first write. */
export function appendLabel(memoryDir: string, record: LabelRecord): void {
  mkdirSync(memoryDir, { recursive: true })
  appendFileSync(labelsPath(memoryDir), `${JSON.stringify(record)}\n`, "utf8")
}

/** All label records in file order. Broken lines are skipped. */
export function readLabels(memoryDir: string): LabelRecord[] {
  let text: string
  try {
    text = readFileSync(labelsPath(memoryDir), "utf8")
  } catch {
    return []
  }
  const out: LabelRecord[] = []
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue
    try {
      out.push(JSON.parse(raw) as LabelRecord)
    } catch {
      // truncated line: ignored
    }
  }
  return out
}

/** One label per delivery: a person label beats a judge label; among equal sources the last record wins. */
export function effectiveLabels(records: readonly LabelRecord[]): LabelRecord[] {
  const best = new Map<string, LabelRecord>()
  for (const record of records) {
    const key = `${record.deliveryAt}|${record.sessionID}|${record.id}`
    const current = best.get(key)
    if (!current || record.source === "person" || current.source !== "person") best.set(key, record)
  }
  return [...best.values()]
}
