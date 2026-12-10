/**
 * Tier proposals from the data (docs/design/METRICS.md §10, F3). Pure: the maintenance review
 * (swarm.ts `assess`) calls it with the joined attempts and each tier's candidates, in order.
 *
 * Rules:
 *   - The first candidate is the one in use. Neither it nor a challenger is proposed on fewer than
 *     `MIN_CONCLUSION_N` attempts (§13 risk 1; canary data does not exist yet, F4).
 *   - A challenger is proposed only when its 80 % interval lies entirely above the first candidate's.
 *   - Proposals are text for Build's note. Nothing is applied: Antonio decides with `apex_swarm_models`
 *     action `set`.
 */

import { cellOf, classRate, MIN_CONCLUSION_N, type Cell, type Done } from "./metrics-stats.js"

export interface TierCandidates {
  readonly tier: string
  /** `provider/model#variant`, in order (the config format of swarm tiers). */
  readonly candidates: readonly string[]
}

/** `p/m#high` → `p/m|high`, the key of a member without its role (`role|p/m|high`). */
const keyOf = (ref: string): string => {
  const hash = ref.indexOf("#")
  return hash < 0 ? `${ref}|` : `${ref.slice(0, hash)}|${ref.slice(hash + 1)}`
}

const pct = (value: number): string => `${Math.round(value * 100)}`

function describe(ref: string, cell: Cell): string {
  const calib = cell.calib !== undefined ? `, real ${cell.calib.toFixed(1)}x est` : ""
  const cost = cell.cost !== undefined ? `, $${cell.cost.toFixed(2)} total cost` : ""
  return `${ref} ${cell.k} of ${cell.n} first-try (80%: ${pct(cell.lo)}-${pct(cell.hi)}%)${calib}${cost}`
}

/** One line per tier with a proposal. Empty if no tier has a challenger with clear data. */
export function tierProposals(items: readonly Done[], tiers: readonly TierCandidates[]): string[] {
  const m = classRate(items)
  const out: string[] = []
  for (const { tier, candidates } of tiers) {
    const rows = candidates.map((ref) => {
      const key = keyOf(ref)
      const group = items.filter((d) => d.member.slice(d.member.indexOf("|") + 1) === key)
      return { ref, cell: group.length ? cellOf(group, m) : undefined }
    })
    const first = rows[0]
    if (!first?.cell || first.cell.n < MIN_CONCLUSION_N) continue
    const firstCell = first.cell
    const best = rows
      .slice(1)
      .flatMap((row) => (row.cell && row.cell.n >= MIN_CONCLUSION_N && row.cell.lo > firstCell.hi ? [{ ref: row.ref, cell: row.cell }] : []))
      .sort((a, b) => b.cell.mean - a.cell.mean)[0]
    if (!best) continue
    out.push(`tier ${tier}: put ${best.ref} first, keep ${first.ref} as fallback. ${describe(best.ref, best.cell)}; ${describe(first.ref, firstCell)}.`)
  }
  return out
}

/** Note for Build: the proposals, and that they wait for Antonio. Empty if there are none. */
export function proposalText(proposals: readonly string[], setTool: string): string {
  if (proposals.length === 0) return ""
  return [
    "[apex · swarm] tier proposals from the data (not applied):",
    ...proposals.map((line) => `- ${line}`),
    `Tell Antonio in one line. Apply only if he approves: ${setTool} action "set" with those tiers.`,
  ].join("\n")
}
