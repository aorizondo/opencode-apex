/**
 * `memory.*` methods of `apex-ui` (WORKBENCH.md §2; W10 memory backend, W14 embeddings).
 *
 * list / get / update / supersede / restore: core/memory-admin.ts. effect / label: core/memory-effect.ts.
 * `memory.label` checks that the delivery exists in the recall ledger before it writes the record.
 * `memory.embeddings.status` and `.eval` stay not-implemented until the W14 glue step.
 * Every write publishes `memory.updated` through setMemoryUpdatedSink (memory-admin.ts).
 */
import { readRecallLedger, memoryDirectory } from "./recall-ledger.js"
import { stateDirectory } from "./server-endpoint.js"
import { evaluateCases, GATE_MIN_LABELLED, hybridRank, percentile, type EvalCase } from "./recall-hybrid.js"
import { embedDimKnown, forgetEmbedIndex, recallRuntime, indexable } from "./wiki-recall-hook.js"
import { loadRecallIndex } from "./wiki-recall.js"
import { writeEmbedGate } from "./embed-client.js"
import {
  defaultAdminDeps,
  getEntry,
  listEntries,
  LIST_LIMIT_MAX,
  publishMemoryUpdated,
  restoreEntry,
  supersedeEntry,
  updateEntry,
  type ListInput,
  type MemoryAdminDeps,
} from "./memory-admin.js"
import { appendLabel, computeEffect, effectiveLabels, noStats, readLabels, type StatsLoader } from "./memory-effect.js"
import type { EmptyInput, WbHandlers } from "./workbench-rpc.js"

export interface MemoryListInput {
  scope: "global" | "project"
  q?: string
  state?: string
  sort?: string
  /** Rows to return (1..LIST_LIMIT_MAX, default LIST_LIMIT). The reply's `total` counts every match. */
  limit?: number
}

export interface MemoryGetInput {
  id: string
}

export interface MemoryUpdateInput {
  id: string
  text: string
}

export interface MemorySupersedeInput {
  id: string
  by?: string
}

export interface MemoryRestoreInput {
  id: string
  version: number
}

export interface MemoryEffectInput {
  days: number
}

export interface MemoryLabelInput {
  deliveryAt: number
  sessionID: string
  id: string
  relevant: boolean
}

/** Overrides for tests and the glue step. Defaults: the apex state dir, the clock, and no DB stats yet. */
export interface MemoryHandlerDeps {
  readonly admin: MemoryAdminDeps
  readonly memoryDir: string
  readonly stats: StatsLoader
}

const STATES = ["active", "superseded", "stale", "all"] as const
const SORTS = ["recent", "deliveries", "title"] as const

function resolveDeps(deps?: Partial<MemoryHandlerDeps>): MemoryHandlerDeps {
  const base = stateDirectory()
  return {
    admin: deps?.admin ?? defaultAdminDeps(base),
    memoryDir: deps?.memoryDir ?? memoryDirectory(base),
    stats: deps?.stats ?? noStats,
  }
}

const invalid = (error: string) => ({ error, code: "invalid-input" as const })

export { GATE_MIN_LABELLED }
const STATUS_TIMEOUT_MS = 5000
const REMOVE_TIMEOUT_MS = 15_000

/** `memory.embeddings.status`: {mode, model, indexed, stale} from the daemon index; off = no daemon call. */
async function embeddingsStatus(): Promise<Record<string, unknown>> {
  const runtime = recallRuntime()
  const embeddings = runtime?.embeddings
  if (!runtime || !embeddings || embeddings.mode === "off") return { mode: "off", model: embeddings?.model ?? null, indexed: null, stale: null }
  try {
    const index = loadRecallIndex(runtime.wikiDir)
    const reply = await embeddings.client.call("status", { model: embeddings.model, entries: indexable(index) }, STATUS_TIMEOUT_MS)
    return { mode: embeddings.mode, model: embeddings.model, indexed: reply.indexed ?? null, stale: reply.stale ?? null }
  } catch (error) {
    return { error: String((error as Error)?.message ?? "embedding status failed"), code: (error as { code?: string })?.code ?? "failed" }
  }
}

/**
 * `memory.embeddings.eval`: joins the shadow rows of the recall ledger (rows with `shadowIds`) with the effective
 * labels (person over judge). Only delivered and labelled entries count (a known limit: an entry that was never
 * delivered cannot be labelled). Stores the gate in embed-gate.json, where the recall hook reads it.
 */
async function embeddingsEval(deps: MemoryHandlerDeps): Promise<Record<string, unknown>> {
  const now = deps.admin.now()
  const runtime = recallRuntime()
  const ledger = readRecallLedger(deps.memoryDir).filter((row) => row.shadowIds !== undefined && row.ranker === "lexical" && row.ids.length > 0)
  const labels = new Map<string, boolean>()
  for (const label of effectiveLabels(readLabels(deps.memoryDir))) labels.set(`${label.deliveryAt}|${label.sessionID}|${label.id}`, label.relevant)

  const cases: EvalCase[] = []
  let staleBefore = 0
  let staleAfter = 0
  for (const row of ledger) {
    const known = row.ids.filter((id) => labels.has(`${row.at}|${row.sessionID}|${id}`))
    if (known.length === 0) continue
    const relevant = row.ids.filter((id) => labels.get(`${row.at}|${row.sessionID}|${id}`) === true)
    const irrelevant = new Set(row.ids.filter((id) => labels.get(`${row.at}|${row.sessionID}|${id}`) === false))
    const shadow = row.shadowIds ?? []
    cases.push({ query: row.queryHash, relevant, lexical: row.ids, semantic: shadow })
    staleBefore += row.ids.slice(0, 3).filter((id) => irrelevant.has(id)).length
    staleAfter += hybridRank(row.ids, shadow, 10).slice(0, 3).filter((id) => irrelevant.has(id)).length
  }

  // Every semantic attempt counts, labelled or not: timeouts and failures carry budget + 1 ms and an error code.
  const attempts = readRecallLedger(deps.memoryDir).filter((row) => row.semanticMs !== undefined)
  const latencies = attempts.map((row) => row.semanticMs!)
  const failures = attempts.filter((row) => row.semanticError !== undefined).length
  const failureRate = attempts.length === 0 ? 0 : failures / attempts.length

  // The gate records the state it ran on: model, the daemon's dim (when the daemon reports it), the indexed count.
  const model = runtime?.embeddings?.model ?? ""
  const entries = runtime ? indexable(loadRecallIndex(runtime.wikiDir)) : []
  const indexed = entries.length
  let dim = embedDimKnown()
  if (runtime?.embeddings) {
    try {
      const status = await runtime.embeddings.client.call("status", { model, entries }, STATUS_TIMEOUT_MS, { spawn: false })
      if (typeof status.dim === "number") dim = status.dim
    } catch {
      // No daemon: the dim stays the one the hook has seen, or unknown (the gate then matches on the model only).
    }
  }

  const gate = evaluateCases(cases, percentile(latencies, 95), { before: staleBefore, after: staleAfter }, failureRate)
  const reasons = [...gate.reasons]
  if (cases.length < GATE_MIN_LABELLED) reasons.unshift(`fewer than ${GATE_MIN_LABELLED} labelled deliveries (${cases.length})`)
  if (attempts.length === 0) reasons.push("no semantic latency samples")
  const result = {
    ...gate,
    cases: cases.length,
    reasons,
    gate: reasons.length === 0 ? ("pass" as const) : ("fail" as const),
    at: now,
    model,
    indexed,
    ...(dim !== undefined ? { dim } : {}),
  }
  writeEmbedGate(deps.memoryDir, result)
  return result
}

/**
 * `memory.embeddings.remove`: asks the daemon to delete the local embeddings runtime (daemon/embed.ts `remove`). Works
 * whatever the mode: the person may remove the runtime while recall stays lexical. Switch-gated like the other methods.
 */
async function embeddingsRemove(): Promise<Record<string, unknown>> {
  const embeddings = recallRuntime()?.embeddings
  if (!embeddings) return { error: "embeddings are not configured", code: "not-configured" }
  try {
    const reply = await embeddings.client.call("remove", {}, REMOVE_TIMEOUT_MS, { spawn: false })
    forgetEmbedIndex()
    return { removed: reply.removed ?? false, runtime: reply.runtime ?? null }
  } catch (error) {
    return { error: String((error as Error)?.message ?? "embedding runtime removal failed"), code: (error as { code?: string })?.code ?? "failed" }
  }
}

export function memoryHandlers(overrides?: Partial<MemoryHandlerDeps>): WbHandlers {
  return {
    "memory.list": async (input: MemoryListInput) => {
      const deps = resolveDeps(overrides)
      if (input?.scope !== "global" && input?.scope !== "project") return invalid("scope must be global or project")
      if (input.state !== undefined && !(STATES as readonly string[]).includes(input.state)) return invalid(`state must be one of ${STATES.join(", ")}`)
      if (input.sort !== undefined && !(SORTS as readonly string[]).includes(input.sort)) return invalid(`sort must be one of ${SORTS.join(", ")}`)
      if (input.q !== undefined && typeof input.q !== "string") return invalid("q must be text")
      if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > LIST_LIMIT_MAX)) return invalid(`limit must be a whole number 1..${LIST_LIMIT_MAX}`)
      const listInput: ListInput = { scope: input.scope, q: input.q, state: input.state, sort: input.sort, limit: input.limit }
      return listEntries(deps.admin, listInput)
    },
    "memory.get": async (input: MemoryGetInput) => {
      const deps = resolveDeps(overrides)
      if (typeof input?.id !== "string" || input.id === "") return invalid("id is required")
      return getEntry(deps.admin, input.id)
    },
    "memory.update": async (input: MemoryUpdateInput) => {
      const deps = resolveDeps(overrides)
      if (typeof input?.id !== "string" || input.id === "") return invalid("id is required")
      return updateEntry(deps.admin, input.id, input.text)
    },
    "memory.supersede": async (input: MemorySupersedeInput) => {
      const deps = resolveDeps(overrides)
      if (typeof input?.id !== "string" || input.id === "") return invalid("id is required")
      return supersedeEntry(deps.admin, input.id, input.by)
    },
    "memory.restore": async (input: MemoryRestoreInput) => {
      const deps = resolveDeps(overrides)
      if (typeof input?.id !== "string" || input.id === "") return invalid("id is required")
      return restoreEntry(deps.admin, input.id, input.version)
    },
    "memory.effect": async (input: MemoryEffectInput) => {
      const deps = resolveDeps(overrides)
      const days = input?.days
      if (!Number.isInteger(days) || days < 1 || days > 365) return invalid("days must be a whole number 1..365")
      const now = deps.admin.now()
      const ledger = readRecallLedger(deps.memoryDir)
      const roots = [...new Set(ledger.filter((line) => line.at >= now - days * 86_400_000 && line.ids.length > 0).map((line) => line.rootID))]
      const stats = deps.stats(roots, now - days * 86_400_000)
      return computeEffect(ledger, days, now, stats)
    },
    "memory.label": async (input: MemoryLabelInput) => {
      const deps = resolveDeps(overrides)
      if (!Number.isFinite(input?.deliveryAt)) return invalid("deliveryAt is required")
      if (typeof input.sessionID !== "string" || input.sessionID === "") return invalid("sessionID is required")
      if (typeof input.id !== "string" || input.id === "") return invalid("id is required")
      if (typeof input.relevant !== "boolean") return invalid("relevant must be true or false")
      const delivered = readRecallLedger(deps.memoryDir).some(
        (line) => line.at === input.deliveryAt && line.sessionID === input.sessionID && line.ids.includes(input.id),
      )
      if (!delivered) return { error: "no recall delivery matches deliveryAt, sessionID and id", code: "not-found" }
      const now = deps.admin.now()
      appendLabel(deps.memoryDir, {
        v: 1,
        at: now,
        deliveryAt: input.deliveryAt,
        sessionID: input.sessionID,
        id: input.id,
        relevant: input.relevant,
        source: "person",
      })
      publishMemoryUpdated({ op: "label", id: input.id })
      return { status: "ok" }
    },
    "memory.embeddings.status": async (_input: EmptyInput) => embeddingsStatus(),
    "memory.embeddings.eval": async (_input: EmptyInput) => embeddingsEval(resolveDeps(overrides)),
    "memory.embeddings.remove": async (_input: EmptyInput) => embeddingsRemove(),
  }
}
