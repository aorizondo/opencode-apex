/**
 * Case cards (docs/design/METRICS.md §8, F3): one `card` line per closed step, built by code from
 * the joined attempt. No model tokens. `AttemptTracker.card` writes it at close and again when
 * Build's note arrives (verified, closeNote, oracle), so the last card of a step carries the final
 * firstTry and approach. Pure except for the tracker call that writes it.
 *
 * 2.5.2: the id is `cardKey` (root, plan generation, step), as the tracker writes it; a card with no verdict on
 * first-try says `unjudged`. The tracker passes only the view, so a failed close before the last one and an earlier
 * `verified: false` (which the statistics read from the rows) are not seen here. `member` is the final member (§8).
 */

import { cardKey, LEDGER_VERSION, scrubText, type AttemptView, type CaseCard } from "./metrics-ledger.js"
import { toDone } from "./metrics-stats.js"

/** Card of a view, or undefined if the attempt is not a closed delegation (delivered or failed). */
export function cardFromView(view: AttemptView, at: number): CaseCard | undefined {
  const done = toDone(view)
  const close = view.close
  if (!done || !close) return undefined
  const open = view.open
  const traps = [
    ...view.needs.map((kind) => `needs: ${kind}`),
    ...view.tunes.map((tune) => `escalated: ${tune.from} → ${tune.to}`),
    ...(view.corrections > 0 ? [`corrected ${view.corrections}×`] : []),
  ]
    .slice(0, 3)
    .map((trap) => scrubText(trap, 120) ?? "")
  const summary = scrubText(open.rationale, 200) ?? ""
  const approach = scrubText(view.closeNote, 300)
  return {
    t: "card",
    v: LEDGER_VERSION,
    at,
    id: cardKey(open),
    taskClass: done.cls,
    ...(done.size ? { size: done.size } : {}),
    ...(open.risk ? { risk: open.risk } : {}),
    summary,
    ...(approach ? { approach } : {}),
    traps,
    member: done.effective ?? done.member,
    attempts: open.attempt,
    ...(done.minutes !== undefined ? { minutes: done.minutes } : {}),
    ...(done.expected !== undefined ? { expectedMin: done.expected } : {}),
    ...(done.costUSD !== undefined ? { costUSD: done.costUSD } : {}),
    outcome: close.outcome === "failed" ? "failed" : "delivered",
    firstTry: done.first === true,
    ...(done.first === undefined && !done.reviewer ? { unjudged: true as const } : {}),
  }
}
