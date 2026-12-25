/**
 * Apply, snapshot, revert and watch of proposals (WORKBENCH D10, W12). Every apply snapshots the previous state
 * through the kind's adapter and opens a watch window. Calls are serialised: the daily cap is read and counted
 * under one lock, so two passes cannot both take the last slot.
 *
 * Adapters are injected. The memory one takes `MemoryOps` (core/memory-admin.ts is wired by the glue step, not
 * imported here). The route one writes the swarm state file with the same `commitState` the swarm uses.
 */

import { commitState, readState } from "./model-tiers.js"
import { routeFindings, type TierCandidates } from "./metrics-proposals.js"
import type { Done } from "./metrics-stats.js"
import {
  applyDecision,
  autoRetryDue,
  DAY_MS,
  effectiveCeiling,
  MAX_PROPOSAL_FAILURES,
  type Observed,
  rank,
  readProposals,
  regressed,
  routeProposal,
  saveProposal,
  type Autonomy,
  type Proposal,
  type ProposalKind,
  type Snapshot,
  type WatchWindow,
} from "./proposals.js"

/** Memory operations the engine needs. `version` is the memory's current version; `restore` puts one back. */
export interface MemoryOps {
  version(id: string): Promise<number>
  supersede(id: string, by?: string): Promise<void>
  restore(id: string, version: number): Promise<void>
}

export interface ProposalAdapter {
  snapshot(proposal: Proposal): Promise<Snapshot>
  apply(proposal: Proposal): Promise<void>
  /**
   * Optional, after a successful apply: the snapshot to keep, enriched with what the apply left behind (the memory's
   * version), so `restore` can tell the state it is about to overwrite is still the one the apply made.
   */
  seal?(proposal: Proposal, snapshot: Snapshot): Promise<Snapshot>
  restore(proposal: Proposal, snapshot: Snapshot): Promise<void>
}

/** A restore the adapter refuses on purpose (later edits would be lost): not a failure, nothing is retried. */
export class RevertRefused extends Error {}

/**
 * Adapters that optional modules add when they load (the Hex tuner, core/hex-adapter.ts): a leaf registry, so the engine
 * does not import them. `deps.adapters` wins.
 */
const extraAdapters: Partial<Record<ProposalKind, ProposalAdapter>> = {}
export function registerProposalAdapter(kind: ProposalKind, adapter: ProposalAdapter | undefined): void {
  if (adapter) extraAdapters[kind] = adapter
  else delete extraAdapters[kind]
}
const adapterOf = (deps: ApplyDeps, kind: ProposalKind): ProposalAdapter | undefined => deps.adapters[kind] ?? extraAdapters[kind]

export interface ApplyDeps {
  readonly dir: string
  readonly autonomy: () => Autonomy
  readonly cap: () => number
  readonly watchDays: () => number
  readonly adapters: Partial<Record<ProposalKind, ProposalAdapter>>
  /** Pushes `proposals.updated` (rpc-ui.ts). */
  readonly emit: (name: string, payload: unknown) => void
  /** Quiet synthetic note for an unattended apply or revert: no description, no visible prompt. */
  readonly note: (text: string) => Promise<void>
  readonly now: () => number
}

export type EngineResult = { readonly ok: true; readonly proposal: Proposal } | { readonly ok: false; readonly code: string; readonly reason: string }

let lock: Promise<unknown> = Promise.resolve()

/** One at a time, in call order. Used by every public entry point. */
export function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = lock.then(task, task)
  lock = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

const fail = (code: string, reason: string): EngineResult => ({ ok: false, code, reason })

function remember(deps: ApplyDeps, next: Proposal): void {
  saveProposal(deps.dir, next)
  deps.emit("proposals.updated", { id: next.id, status: next.status, kind: next.kind, mode: next.mode ?? null })
}

function watchFor(proposal: Proposal, deps: ApplyDeps, now: number): WatchWindow {
  const bar = typeof proposal.payload.bar === "number" ? proposal.payload.bar : undefined
  return { until: now + deps.watchDays() * DAY_MS, ...(bar !== undefined ? { bar } : {}) }
}

async function applyNow(id: string, by: "person" | "auto", deps: ApplyDeps, all: readonly Proposal[]): Promise<EngineResult> {
  const proposal = all.find((p) => p.id === id)
  if (!proposal) return fail("not-found", `no proposal ${id}`)
  const autonomy = deps.autonomy()
  const now = deps.now()
  const decision = applyDecision(proposal, by, { autonomy, cap: deps.cap(), all, now })
  if (!decision.ok) return fail(decision.code, decision.reason)
  const ceiling = effectiveCeiling(proposal, autonomy)
  // Invariant: the mode used never exceeds the ceiling or the autonomy setting.
  if (!ceiling || rank(decision.mode) > rank(ceiling) || rank(decision.mode) > rank(proposal.ceiling)) return fail("ceiling", "over the autonomy ceiling")
  const adapter = adapterOf(deps, proposal.kind)
  if (!adapter) return fail("no-adapter", `no adapter for ${proposal.kind}; the change stays pending`)
  let snapshot: Snapshot
  try {
    snapshot = await adapter.snapshot(proposal)
    await adapter.apply(proposal)
    // The change is made: a failed seal only means the revert will not be guarded, never that the apply failed.
    if (adapter.seal) snapshot = await adapter.seal(proposal, snapshot).catch(() => snapshot)
  } catch (error) {
    // One ledger line per failed attempt; the auto pass waits before the next one (autoRetryDue).
    const failures = (proposal.failures ?? 0) + 1
    remember(deps, { ...proposal, updatedAt: now, failures, reason: `apply failed (${failures}/${MAX_PROPOSAL_FAILURES}): ${String(error)}` })
    return fail("apply-failed", String(error))
  }
  // The quiet note is kept in `reason` too, so the Proposals tab shows what the person was told.
  const quiet = decision.mode === "unattended" ? `[apex · workbench] applied unattended: ${proposal.evidence}. Revert with proposals.revert ${proposal.id}.` : undefined
  const next: Proposal = {
    ...proposal,
    status: "applied",
    mode: decision.mode,
    appliedAt: now,
    updatedAt: now,
    snapshot,
    watch: watchFor(proposal, deps, now),
    reason: quiet,
    // A success starts a new count: an automatic revert of this apply gets its own MAX_PROPOSAL_FAILURES tries.
    failures: undefined,
  }
  remember(deps, next)
  if (quiet) await deps.note(quiet)
  return { ok: true, proposal: next }
}

/** The person approves a pending proposal (`supervised`), or the engine applies it (`unattended`). */
export function applyProposal(id: string, by: "person" | "auto", deps: ApplyDeps): Promise<EngineResult> {
  return serialized(() => applyNow(id, by, deps, readProposals(deps.dir)))
}

async function restoreNow(proposal: Proposal, reason: string, deps: ApplyDeps): Promise<EngineResult> {
  const adapter = adapterOf(deps, proposal.kind)
  if (!adapter) return fail("no-adapter", `no adapter for ${proposal.kind}`)
  try {
    await adapter.restore(proposal, proposal.snapshot)
  } catch (error) {
    // Refused on purpose: the proposal stays applied, no failure is counted and the auto pass does not retry.
    if (error instanceof RevertRefused) return fail("edited-since", error.message)
    const failures = (proposal.failures ?? 0) + 1
    remember(deps, { ...proposal, updatedAt: deps.now(), failures, reason: `revert failed (${failures}/${MAX_PROPOSAL_FAILURES}): ${String(error)}` })
    return fail("revert-failed", String(error))
  }
  const next: Proposal = { ...proposal, status: "reverted", updatedAt: deps.now(), reason, revertProposed: false, watch: undefined, failures: undefined }
  remember(deps, next)
  return { ok: true, proposal: next }
}

/**
 * Restores the snapshot of an applied proposal. The person may revert under every autonomy setting, `manual` included:
 * restoring a snapshot is the safe direction. Applying stays refused under `manual` (applyDecision).
 */
export function revertProposal(id: string, deps: ApplyDeps): Promise<EngineResult> {
  return serialized(async () => {
    const proposal = readProposals(deps.dir).find((p) => p.id === id)
    if (!proposal) return fail("not-found", `no proposal ${id}`)
    if (proposal.status !== "applied") return fail("not-applied", `proposal is ${proposal.status}`)
    return restoreNow(proposal, "reverted by the person", deps)
  })
}

/** Engine pass: applies every pending proposal the rules allow, oldest first. Returns the ids applied. */
export function autoApply(deps: ApplyDeps): Promise<string[]> {
  return serialized(async () => {
    const applied: string[] = []
    const pending = readProposals(deps.dir)
      .filter((p) => p.status === "pending")
      .sort((a, b) => a.createdAt - b.createdAt)
    for (const proposal of pending) {
      if (!autoRetryDue(proposal, deps.now())) continue
      const result = await applyNow(proposal.id, "auto", deps, readProposals(deps.dir))
      if (result.ok) applied.push(proposal.id)
    }
    return applied
  })
}

/** Input of the route producer: the tiers the running swarm uses (candidates in order) and the closed attempts. */
export interface RouteInput {
  readonly tiers: readonly TierCandidates[]
  readonly items: readonly Done[]
}

const sameOrder = (a: unknown, b: readonly string[]): boolean => Array.isArray(a) && a.length === b.length && a.every((ref, i) => ref === b[i])

/**
 * Route producer (WORKBENCH W12): tier proposals from the metrics ledger, stored as pending. Runs before autoApply on
 * each pass. Nothing is added when an equal pending or applied proposal exists for the tier and order, or when the
 * tier's last proposal was rejected or reverted inside the watch window. `input` answers undefined while the swarm is
 * off; then nothing is produced. Returns the ids added.
 */
export function produceRoutes(deps: ApplyDeps, input: () => RouteInput | undefined): Promise<string[]> {
  return serialized(async () => {
    const added: string[] = []
    const found = input()
    if (!found) return added
    const now = deps.now()
    const all = readProposals(deps.dir)
    for (const finding of routeFindings([...found.items], [...found.tiers])) {
      const ofTier = all.filter((p) => p.kind === "route" && p.payload.tier === finding.tier)
      if (ofTier.some((p) => (p.status === "pending" || p.status === "applied") && sameOrder(p.payload.order, finding.order))) continue
      const last = [...ofTier].sort((a, b) => b.updatedAt - a.updatedAt)[0]
      if (last && (last.status === "rejected" || last.status === "reverted") && now - last.updatedAt < deps.watchDays() * DAY_MS) continue
      const proposal = routeProposal(finding, false, now)
      remember(deps, proposal)
      added.push(proposal.id)
      all.push(proposal)
    }
    return added
  })
}

/**
 * Watch pass: each applied proposal inside its window is checked with `observe` (live data for its member).
 * A regression reverts an unattended apply and marks a supervised one `revertProposed` for the person. Under `manual`
 * nothing reverts by itself: every regression only marks `revertProposed`, with no quiet note.
 */
export function watchTick(deps: ApplyDeps, observe: (proposal: Proposal) => Observed | undefined): Promise<string[]> {
  return serialized(async () => {
    const flagged: string[] = []
    const now = deps.now()
    const automatic = deps.autonomy() !== "manual"
    for (const proposal of readProposals(deps.dir)) {
      if (proposal.status !== "applied" || !proposal.watch || now > proposal.watch.until) continue
      if (!regressed(proposal.watch, observe(proposal))) continue
      flagged.push(proposal.id)
      // A failing revert is retried at most MAX_PROPOSAL_FAILURES times, then the person is asked. The ledger gets
      // the person's flag once, not on every tick of the watch window.
      if (proposal.mode === "unattended" && automatic && (proposal.failures ?? 0) < MAX_PROPOSAL_FAILURES) {
        const quiet = `[apex · workbench] reverted after a regression in the watch window: ${proposal.evidence}.`
        const result = await restoreNow(proposal, quiet, deps)
        if (result.ok) await deps.note(quiet)
        // Edited since the apply: the person decides (revertProposed), the engine never overwrites it.
        else if (result.code === "edited-since" && !proposal.revertProposed) remember(deps, { ...proposal, revertProposed: true, reason: `watch regression: ${result.reason}`, updatedAt: now })
      } else if (!proposal.revertProposed) {
        remember(deps, { ...proposal, revertProposed: true, reason: "watch regression: revert proposed", updatedAt: now })
      }
    }
    return flagged
  })
}

/** Route adapter: the tier order in the swarm state file (the file `apex_swarm_models` action "set" writes). */
export function routeAdapter(stateFile: string): ProposalAdapter {
  return {
    async snapshot(proposal) {
      const tier = String(proposal.payload.tier)
      return { tier, previous: readState(stateFile).tiers[tier as "fast"] ?? null }
    },
    async apply(proposal) {
      const tier = String(proposal.payload.tier)
      const order = [...(proposal.payload.order as string[])]
      commitState(stateFile, (disk) => ({ ...disk, tiers: { ...disk.tiers, [tier]: order } }))
    },
    async restore(_proposal, snapshot) {
      const { tier, previous } = snapshot as { tier: string; previous: string[] | null }
      commitState(stateFile, (disk) => {
        const tiers: Record<string, string[] | undefined> = { ...disk.tiers }
        if (previous === null) delete tiers[tier]
        else tiers[tier] = previous
        return { ...disk, tiers: tiers as typeof disk.tiers }
      })
    },
  }
}

/** Memory adapter: supersede by id; the snapshot is the memory's version before the change. */
export function memoryAdapter(ops: MemoryOps): ProposalAdapter {
  return {
    async snapshot(proposal) {
      const id = String(proposal.payload.id)
      return { id, version: await ops.version(id) }
    },
    async apply(proposal) {
      await ops.supersede(String(proposal.payload.id), typeof proposal.payload.by === "string" ? proposal.payload.by : undefined)
    },
    // The version the apply left: a later edit (the person, the librarian, a memory sync) moves it on.
    async seal(_proposal, snapshot) {
      const { id } = snapshot as { id: string }
      return { ...(snapshot as object), after: await ops.version(id) }
    },
    async restore(_proposal, snapshot) {
      const { id, version, after } = snapshot as { id: string; version: number; after?: number }
      // Restoring writes the old text over the current one: if the memory changed since the apply, that edit would be
      // lost. `ops.version` records an outside edit as a state of its own, so it is counted too. Proposals applied
      // before 2.4.3 have no `after`: nothing to compare, they revert as before.
      if (typeof after === "number") {
        const now = await ops.version(id)
        if (now !== after) throw new RevertRefused(`the memory was edited after this proposal was applied (version ${now}, the apply left ${after}); reverting would overwrite that edit. Restore the version you want from the memory's history instead.`)
      }
      // A hand edit that rewrote the text gives the entry a new id: the old one is gone, which is also "edited since".
      try {
        await ops.restore(id, version)
      } catch (error) {
        if (typeof after === "number" && /^no entry/.test(String((error as Error)?.message ?? error))) {
          throw new RevertRefused("the memory entry is gone or was rewritten after this proposal was applied; nothing was reverted. Find the entry in the memory list and restore the version you want.")
        }
        throw error
      }
    },
  }
}
