/**
 * Promotions of models (2.4.13, OpenCode `experimental.model_promotions`): models.dev lists a model priced below its regular price
 * for a while ("half price until March"), and OpenCode sends it as `model.experimental.promotion = { factor, until }`: `factor` is
 * the price now as a share of the regular one (0 = free), `until` the first UTC day (YYYY-MM-DD) at the regular price again.
 *
 * apex only SHOWS it and warns when a model a tier relies on is about to lose it. It never changes a model by itself: a tier that
 * leans on a free or half-priced model starts to cost real money the day the promotion ends, and that is the person's decision.
 */
import { parseModel, refOf } from "./model-tiers.js"

export interface Promotion {
  readonly factor: number
  readonly until: string
}

const DAY = 24 * 60 * 60_000
/** "Ending" starts this many days before the promotion does. */
export const PROMOTION_WARN_DAYS = 3

/** The promotion of a catalogue model, or undefined (flag off, no promotion, or a shape this version does not know). */
export function promotionOf(info: unknown): Promotion | undefined {
  const promotion = (info as { experimental?: { promotion?: { factor?: unknown; until?: unknown } } } | null)?.experimental?.promotion
  if (!promotion || typeof promotion.factor !== "number" || !Number.isFinite(promotion.factor) || typeof promotion.until !== "string") return undefined
  if (!/^\d{4}-\d{2}-\d{2}$/.test(promotion.until)) return undefined
  return { factor: promotion.factor, until: promotion.until }
}

const endsAt = (promotion: Promotion): number => Date.parse(`${promotion.until}T00:00:00Z`)

export type PromotionState = "active" | "ending" | "ended"

export function promotionState(promotion: Promotion, now: number): PromotionState {
  const end = endsAt(promotion)
  if (!Number.isFinite(end)) return "active"
  if (now >= end) return "ended"
  return end - now <= PROMOTION_WARN_DAYS * DAY ? "ending" : "active"
}

/** "free until 2026-03-01", "half price until…", "×0.7 of the price until…" (UTC). */
export function describePromotion(promotion: Promotion): string {
  const price = promotion.factor <= 0 ? "free" : promotion.factor === 0.5 ? "half price" : `×${promotion.factor} of the price`
  return `${price} until ${promotion.until} (UTC)`
}

export interface PromotionNotice {
  readonly tier: string
  readonly ref: string
  readonly state: "ending" | "ended"
  readonly promotion: Promotion
}

/**
 * Models in a tier's candidate list whose promotion is about to end or has ended. `seen` remembers the promotions a model had (this
 * process only): a model that had one and has none now is ended, because the catalogue drops it the day it ends. Updates `seen`.
 */
export function watchPromotions(input: {
  tiers: ReadonlyArray<{ tier: string; candidates: readonly string[] }>
  promotions: ReadonlyMap<string, Promotion>
  catalog: ReadonlyMap<string, unknown>
  seen: Map<string, Promotion>
  now: number
}): PromotionNotice[] {
  const notices: PromotionNotice[] = []
  for (const { tier, candidates } of input.tiers) {
    for (const spec of candidates) {
      const choice = parseModel(spec)
      if (!choice) continue
      const ref = refOf(choice)
      if (!input.catalog.has(ref)) continue
      const now = input.promotions.get(ref)
      if (now) {
        input.seen.set(ref, now)
        const state = promotionState(now, input.now)
        if (state !== "active") notices.push({ tier, ref, state, promotion: now })
        continue
      }
      const before = input.seen.get(ref)
      if (before) notices.push({ tier, ref, state: "ended", promotion: before })
    }
  }
  return notices
}

/** The text for the orchestrator; empty when nothing is pending. Sorted, so the same state gives the same text. */
export function promotionNote(notices: readonly PromotionNotice[], toolName: string): string {
  if (notices.length === 0) return ""
  const lines = [...notices]
    .sort((a, b) => `${a.tier}${a.ref}`.localeCompare(`${b.tier}${b.ref}`))
    .map((notice) =>
      notice.state === "ended"
        ? `- tier \`${notice.tier}\`: \`${notice.ref}\` was ${describePromotion(notice.promotion)}; that has ended, so it costs its regular price now.`
        : `- tier \`${notice.tier}\`: \`${notice.ref}\` is ${describePromotion(notice.promotion)}; it costs its regular price after that.`,
    )
  return `[apex · swarm] Model promotions:\n${lines.join("\n")}\nNothing was changed. If a tier should not lean on a model at its regular price, tell the person and, if they agree, change the tier with \`${toolName}\` (action "set").`
}
