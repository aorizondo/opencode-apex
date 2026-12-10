/**
 * Case cards (docs/design/METRICS.md §8, F3): one `card` line per closed step, built by code from
 * the joined attempt. No model tokens. `AttemptTracker.card` writes it at close and again when
 * Build's note arrives (verified, closeNote, oracle), so the last card of a step carries the final
 * firstTry and approach. Pure except for the tracker call that writes it.
 */

import { LEDGER_VERSION, scrubText, type AttemptView, type CaseCard } from "./metrics-ledger.js"
import { toDone } from "./metrics-stats.js"
import { countStat } from "./tour-stats.js"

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
  // Tour («Swarm»): pasos entregados a la primera, sin corrección.
  if (done.first && close.outcome !== "failed") countStat("swarm", "firstTry")
  return {
    t: "card",
    v: LEDGER_VERSION,
    at,
    id: `${open.rootID}:${open.stepID}`,
    taskClass: done.cls,
    ...(done.size ? { size: done.size } : {}),
    ...(open.risk ? { risk: open.risk } : {}),
    summary,
    ...(approach ? { approach } : {}),
    traps,
    member: done.member,
    attempts: open.attempt,
    ...(done.minutes !== undefined ? { minutes: done.minutes } : {}),
    ...(done.expected !== undefined ? { expectedMin: done.expected } : {}),
    ...(done.costUSD !== undefined ? { costUSD: done.costUSD } : {}),
    outcome: close.outcome === "failed" ? "failed" : "delivered",
    firstTry: done.first,
  }
}
