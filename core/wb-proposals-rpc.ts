/**
 * `proposals.*` methods of `apex-ui` (WORKBENCH.md §2, D10; W12 proposals engine).
 *
 * Defaults are safe: autonomy `manual` (nothing is applied), no adapters (nothing can be applied even if the
 * glue forgets to inject them). The glue (workbench-rpc.ts / ui.ts) injects the real deps.
 */
import type { WbHandlers } from "./workbench-rpc.js"
import { applyProposal, revertProposal, serialized, type ApplyDeps, type ProposalAdapter } from "./proposal-apply.js"
import { PROPOSAL_STATUSES, readProposals, saveProposal, workbenchDirectory, type Autonomy, type Proposal, type ProposalKind } from "./proposals.js"
import { stateDirectory } from "./server-endpoint.js"

export interface ProposalsListInput {
  status?: string
  kind?: string
}

export interface ProposalsDecideInput {
  id: string
  decision: string
}

export interface ProposalsRevertInput {
  id: string
}

export interface ProposalsDeps {
  readonly dir: () => string
  readonly autonomy: () => Autonomy
  readonly cap: () => number
  readonly watchDays: () => number
  readonly adapters: Partial<Record<ProposalKind, ProposalAdapter>>
  readonly emit: (name: string, payload: unknown) => void
  readonly note: (text: string) => Promise<void>
  readonly now: () => number
}

const defaults = (): ProposalsDeps => ({
  dir: () => workbenchDirectory(stateDirectory()),
  autonomy: () => "manual",
  cap: () => 3,
  watchDays: () => 7,
  adapters: {},
  emit: () => undefined,
  note: async () => undefined,
  now: () => Date.now(),
})

const view = (p: Proposal) => ({
  id: p.id,
  kind: p.kind,
  mode: p.mode ?? null,
  ceiling: p.ceiling,
  evidence: p.evidence,
  diff: p.diff,
  status: p.status,
  watch: p.watch ? { until: p.watch.until, revertProposed: p.revertProposed === true } : null,
  ...(p.reason ? { reason: p.reason } : {}),
})

const toApplyDeps = (deps: ProposalsDeps): ApplyDeps => ({
  dir: deps.dir(),
  autonomy: deps.autonomy,
  cap: deps.cap,
  watchDays: deps.watchDays,
  adapters: deps.adapters,
  emit: deps.emit,
  note: deps.note,
  now: deps.now,
})

const failure = (result: { code: string; reason: string }) => ({ error: result.reason, code: result.code })
const badInput = { error: "input must be an object", code: "bad-input" }
const isObject = (value: unknown): boolean => typeof value === "object" && value !== null

export function proposalsHandlers(overrides: Partial<ProposalsDeps> = {}): WbHandlers {
  const deps: ProposalsDeps = { ...defaults(), ...overrides }
  return {
    "proposals.list": async (input: ProposalsListInput) => {
      if (!isObject(input)) return badInput
      const status = input.status && (PROPOSAL_STATUSES as readonly string[]).includes(input.status) ? input.status : undefined
      const items = readProposals(deps.dir())
        .filter((p) => (status ? p.status === status : true))
        .filter((p) => (input.kind ? p.kind === input.kind : true))
        .sort((a, b) => b.createdAt - a.createdAt)
      return { items: items.map(view) }
    },
    // approve: the person applies a pending proposal (refused under `manual`). reject: dismisses it (always allowed).
    // Reject runs under the engine lock, so it cannot interleave with an auto-apply: the proposal is re-read inside it.
    "proposals.decide": async (input: ProposalsDecideInput) => {
      if (!isObject(input)) return badInput
      if (input.decision === "reject") {
        return serialized(async () => {
          const dir = deps.dir()
          const proposal = readProposals(dir).find((p) => p.id === input.id)
          if (!proposal) return { error: `no proposal ${input.id}`, code: "not-found" }
          if (proposal.status !== "pending") return { error: `proposal is ${proposal.status}`, code: "not-pending" }
          const next: Proposal = { ...proposal, status: "rejected", updatedAt: deps.now() }
          saveProposal(dir, next)
          deps.emit("proposals.updated", { id: next.id, status: next.status, kind: next.kind, mode: null })
          return { status: "rejected", id: next.id }
        })
      }
      if (input.decision !== "approve") return { error: "decision must be approve or reject", code: "bad-input" }
      const result = await applyProposal(input.id, "person", toApplyDeps(deps))
      return result.ok ? { status: "applied", proposal: view(result.proposal) } : failure(result)
    },
    "proposals.revert": async (input: ProposalsRevertInput) => {
      if (!isObject(input)) return badInput
      const result = await revertProposal(input.id, toApplyDeps(deps))
      return result.ok ? { status: "reverted", proposal: view(result.proposal) } : failure(result)
    },
  }
}
