/**
 * Tier proposals from the data (docs/design/METRICS.md §10, F3). Pure: the maintenance review
 * (swarm.ts `assess`) calls it with the joined attempts and each tier's candidates, in order.
 *
 * Rules:
 *   - The first candidate is the one in use. Neither it nor a challenger is proposed on fewer than
 *     `MIN_CONCLUSION_N` attempts (§13 risk 1; canary data does not exist yet, F4).
 *   - A challenger is proposed only when its 80 % interval lies entirely above the first candidate's.
 *   - Proposals are text for Build's note. Nothing is applied: the maintainer decides with `apex_swarm_models`
 *     action `set`. The structured form (`routeFindings`) feeds the proposals engine (WORKBENCH D10, W12).
 */

import { cellOf, classRate, MIN_CONCLUSION_N, posterior, type Cell, type Done } from "./metrics-stats.js"

export interface TierCandidates {
  readonly tier: string
  /** `provider/model#variant`, in order (the config format of swarm tiers). */
  readonly candidates: readonly string[]
}

/** One tier proposal with its data, for the proposals engine. */
export interface RouteFinding {
  readonly tier: string
  /** The challenger first, then the rest in config order. */
  readonly order: readonly string[]
  /** The candidate in use that the challenger would displace. */
  readonly displaced: string
  /** Lower bound of the displaced candidate's 80 % interval: the bar a promoted member must not fall under. */
  readonly displacedLo: number
  /** Attempts of the challenger, and the class rate used as prior. */
  readonly n: number
  readonly m: number
  readonly text: string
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

/** Structured tier proposals with their data. Empty if no tier has a challenger with clear data. */
export function routeFindings(items: readonly Done[], tiers: readonly TierCandidates[]): RouteFinding[] {
  const m = classRate(items)
  const out: RouteFinding[] = []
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
    const rest = candidates.filter((ref) => ref !== best.ref)
    out.push({
      tier,
      order: [best.ref, ...rest],
      displaced: first.ref,
      displacedLo: firstCell.lo,
      n: best.cell.n,
      m,
      text: `tier ${tier}: put ${best.ref} first, keep ${first.ref} as fallback. ${describe(best.ref, best.cell)}; ${describe(first.ref, firstCell)}.`,
    })
  }
  return out
}

/** One line per tier with a proposal. Empty if no tier has a challenger with clear data. */
export function tierProposals(items: readonly Done[], tiers: readonly TierCandidates[]): string[] {
  return routeFindings(items, tiers).map((finding) => finding.text)
}

/**
 * Posterior of a member's first-try rate from live attempts, for the watch window (WORKBENCH W12): the caller
 * compares `hi` with the displaced bar. Undefined below the change-rule minimum (§10).
 */
export function watchInterval(k: number, n: number, m: number): { lo: number; hi: number; mean: number } | undefined {
  if (n < MIN_CONCLUSION_N) return undefined
  return posterior(k, n, m)
}

/** Note for Build: the proposals, and that they wait for the maintainer. Empty if there are none. */
export function proposalText(proposals: readonly string[], setTool: string): string {
  if (proposals.length === 0) return ""
  return [
    "[apex · swarm] tier proposals from the data (not applied):",
    ...proposals.map((line) => `- ${line}`),
    `Tell the person in one line. Apply only if they approve: ${setTool} action "set" with those tiers.`,
  ].join("\n")
}
