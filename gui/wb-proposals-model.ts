/**
 * Pure model of the Proposals tab (WORKBENCH.md §3 W13): the types of a proposal as the server lists it, parsing of the
 * reply, the filters, the effective ceiling, why a proposal waits, the row actions, and the card lines. No `@opencode/ui`,
 * no RPC, no host: gui/wb-proposals.ts draws it, and test/wb-proposals-ui.test.ts reads it.
 *
 * Desktop loads gui/ as-is (gui/README.md), so the types are a copy of core/proposals.ts and the RPC shapes of rpc-ui.ts.
 * The TUI copy of these helpers (client/tui-wb-proposals.tsx) cannot import gui/, so keep them in step by hand.
 */

export const PROPOSAL_KINDS = ["memory", "route", "prompt", "userFile", "maintenance", "hex"] as const
export type ProposalKind = (typeof PROPOSAL_KINDS)[number]
export const KIND_LABEL: Record<ProposalKind, string> = {
  memory: "Memory",
  route: "Route",
  prompt: "Prompt",
  userFile: "User file",
  maintenance: "Maintenance",
  hex: "Hex vocabulary",
}

export type Autonomy = "manual" | "supervised" | "unattended"
/** How a change is applied, and the highest mode a proposal may reach. */
export type Mode = "supervised" | "unattended"
export type ProposalStatus = "pending" | "applied" | "rejected" | "reverted"
export const STATUSES: readonly ProposalStatus[] = ["pending", "applied", "rejected", "reverted"]

/** One proposal as `proposals.list` returns it (`view` in core/wb-proposals-rpc.ts). */
export interface ProposalItem {
  readonly id: string
  readonly kind: ProposalKind
  readonly mode: Mode | null
  readonly ceiling: Mode
  readonly evidence: string
  readonly diff: string
  readonly status: ProposalStatus
  readonly watch: { readonly until: number; readonly revertProposed: boolean } | null
  readonly reason?: string
}

export interface ProposalFilter {
  readonly status: ProposalStatus | "all"
  readonly kind: ProposalKind | "all"
}

const RANK: Record<Autonomy, number> = { manual: 0, supervised: 1, unattended: 2 }

/** Parses one item of the reply. Anything that is not a proposal is dropped. */
export function toItem(value: unknown): ProposalItem | undefined {
  if (!value || typeof value !== "object") return undefined
  const v = value as Record<string, unknown>
  if (typeof v.id !== "string" || !(PROPOSAL_KINDS as readonly unknown[]).includes(v.kind)) return undefined
  if (!(STATUSES as readonly unknown[]).includes(v.status)) return undefined
  const watch = v.watch && typeof v.watch === "object" ? (v.watch as Record<string, unknown>) : undefined
  return {
    id: v.id,
    kind: v.kind as ProposalKind,
    mode: v.mode === "supervised" || v.mode === "unattended" ? v.mode : null,
    ceiling: v.ceiling === "unattended" ? "unattended" : "supervised",
    evidence: typeof v.evidence === "string" ? v.evidence : "",
    diff: typeof v.diff === "string" ? v.diff : "",
    status: v.status as ProposalStatus,
    watch: watch && typeof watch.until === "number" ? { until: watch.until, revertProposed: watch.revertProposed === true } : null,
    ...(typeof v.reason === "string" ? { reason: v.reason } : {}),
  }
}

/** The list filter: status and kind, each `all` to leave it open. Order is kept (the server sorts newest first). */
export function filterProposals(items: readonly ProposalItem[], filter: ProposalFilter): ProposalItem[] {
  return items.filter((item) => (filter.status === "all" || item.status === filter.status) && (filter.kind === "all" || item.kind === filter.kind))
}

/**
 * The ceiling a proposal reaches under `workbench.autonomy`: the lower of its own ceiling and the autonomy. `manual`
 * gives none (undefined). Same rule as `effectiveCeiling` in core/proposals.ts.
 */
export function effectiveCeiling(ceiling: Mode, autonomy: Autonomy): Mode | undefined {
  if (autonomy === "manual") return undefined
  return RANK[ceiling] <= RANK[autonomy] ? ceiling : autonomy
}

/** The value of `workbench.autonomy` in a `settings.get` reply, or undefined when the reply has no such entry. */
export function autonomyOf(reply: Record<string, unknown> | undefined): Autonomy | undefined {
  const entries = Array.isArray(reply?.entries) ? (reply?.entries as Record<string, unknown>[]) : []
  const entry = entries.find((e) => e && e.path === "workbench.autonomy")
  const value = entry ? (entry.value ?? entry.default) : undefined
  return value === "manual" || value === "supervised" || value === "unattended" ? value : undefined
}

export interface DiffRow {
  readonly text: string
  readonly tone: "add" | "del" | "plain"
}

/** The first `max` lines of a diff, each tagged: `+` added, `-` removed, anything else plain. `hidden` counts the rest. */
export function diffRows(diff: string, max = 12): { rows: DiffRow[]; hidden: number } {
  const lines = diff.split("\n").filter((line) => line.trim() !== "")
  const rows = lines.slice(0, max).map((text): DiffRow => ({ text, tone: text.startsWith("+") ? "add" : text.startsWith("-") ? "del" : "plain" }))
  return { rows, hidden: Math.max(0, lines.length - max) }
}

/** The first `max` non-empty lines of the evidence. `hidden` counts the rest. */
export function evidenceLines(evidence: string, max = 6): { lines: string[]; hidden: number } {
  const lines = evidence.split("\n").map((line) => line.trim()).filter((line) => line !== "")
  return { lines: lines.slice(0, max), hidden: Math.max(0, lines.length - max) }
}

/** The watch window in words, or undefined when the proposal has none. */
export function watchText(watch: ProposalItem["watch"], now: number): string | undefined {
  if (!watch) return undefined
  if (watch.revertProposed) return "Regressed in the watch window: revert proposed"
  if (watch.until <= now) return "Watch window closed: the change is kept"
  return `Watched until ${new Date(watch.until).toISOString().slice(0, 10)}`
}

/** Why a pending proposal does not apply by itself. Undefined when it is not pending. */
export function pendingReason(item: ProposalItem, autonomy: Autonomy | undefined): string | undefined {
  if (item.status !== "pending") return undefined
  if (item.kind === "userFile") return "apex never applies user files (AGENTS.md, skills): apply it yourself, from the diff"
  if (autonomy === "manual") return "workbench.autonomy is manual: viewer only, nothing is applied"
  if (autonomy === "unattended" && item.ceiling === "supervised") return "ceiling is supervised: waits for you to approve"
  return "waits for you to approve"
}

export const canApprove = (item: ProposalItem, autonomy: Autonomy | undefined): boolean =>
  item.status === "pending" && item.kind !== "userFile" && autonomy !== "manual"
export const canReject = (item: ProposalItem): boolean => item.status === "pending"
export const canRevert = (item: ProposalItem): boolean => item.status === "applied"

/** The reply of a decide or revert call in words: the error text, or the new status. */
export function replyText(reply: Record<string, unknown> | undefined): string {
  if (!reply) return "No answer from the apex server."
  if (typeof reply.error === "string") return reply.error
  if (typeof reply.status === "string") return `Status: ${reply.status}`
  return "Done."
}

/** The lines of one card, as the tab shows them. Pure, so the tests can read it. */
export function describeItem(item: ProposalItem, autonomy: Autonomy | undefined, now: number) {
  const eff = autonomy ? effectiveCeiling(item.ceiling, autonomy) : undefined
  return {
    title: `${KIND_LABEL[item.kind]} · ${item.status}`,
    mode: item.mode ?? "not applied",
    autonomy: autonomy ? `workbench.autonomy: ${autonomy}` : "workbench.autonomy: unknown",
    ceiling: `ceiling ${item.ceiling}${autonomy ? ` · effective ${eff ?? "none (manual)"}` : ""}`,
    evidence: evidenceLines(item.evidence),
    diff: diffRows(item.diff),
    watch: watchText(item.watch, now),
    pending: pendingReason(item, autonomy),
    reason: item.reason,
  }
}
