/**
 * What happens to a new learn item: written alone, discarded, or left for the person. One function for learn.ts and for
 * the replay (scripts/learn-replay.ts), so what is measured is what runs.
 *
 * Order, cheapest first: the tiers of `autoVerdict` (code only), a title already in the log, the words of the item against what
 * the memory holds, and the judge. At `wiki` every write needs the judge's yes, and the judge has a budget of calls a day that
 * is taken, under a file lock, right before each call: so no more than JUDGE_CALLS_PER_DAY items a day are written alone.
 */

import type { AutoApplyLevel } from "./config.js"
import { judgeItem, type JudgeDecision, type JudgeModel } from "./learn-judge.js"
import { autoVerdict, quoteText, type WriteSource } from "./learn-proposals.js"
import { recallWords, renderEntryLine, type RankedEntry } from "./wiki-recall.js"

/** An item whose words are covered this much by one memory entry says nothing new. */
export const COVERED_BY_MEMORY = 0.4
/** Judge calls a day (local day), whatever they answer: it bounds the cost. Past it, items wait for the person. */
export const JUDGE_CALLS_PER_DAY = 10
/** Memory entries the judge sees. */
const KNOWN_MAX = 3
/** Lines of the conversation on each side of the evidence. */
const AROUND = 2
/** Standing orders longer than this in all are not cut: an order left out could be the one the item breaks. */
const ORDERS_MAX_CHARS = 6000

export interface AutoItem {
  readonly type: string
  readonly title: string
  readonly body: string
  readonly evidence: string
  readonly flags: readonly string[]
  readonly hasEntity: boolean
}

export interface AutoDeps {
  readonly level: AutoApplyLevel
  readonly delta: string
  readonly document?: boolean
  readonly redactActive: boolean
  readonly wikiApply: boolean
  /** Takes one judge call of today's budget (JUDGE_CALLS_PER_DAY), checked and counted under one lock; false when spent. */
  readonly takeJudgeCall: () => boolean
  /** Is the title in the log of this month, or of `monthsBack` months before? */
  readonly titleInLog: (title: string, monthsBack: number) => boolean
  /** Does the same item (title match) already wait for the person? Then the judge is not asked again: one `hold` is enough. */
  readonly waiting?: (title: string, type: string) => boolean
  /** Memory entries about a text, best first (core/wiki-recall.ts). */
  readonly known: (text: string, limit: number) => readonly RankedEntry[]
  /** The person's standing orders, one line each. Throws when they cannot be read. */
  readonly orders: () => readonly string[]
  /** Absent (the host cannot generate): what needs the judge waits. */
  readonly judge?: JudgeModel
  readonly redact: (text: string) => string | undefined
  readonly now: () => number
}

export type AutoDecision =
  | { readonly action: "write"; readonly source: WriteSource; readonly judge?: JudgeDecision }
  | { readonly action: "discard"; readonly note: string; readonly judge?: JudgeDecision }
  | { readonly action: "stage"; readonly reason: string; readonly judge?: JudgeDecision }

/** Share of the item's words that an entry holds. */
export function coverage(title: string, body: string, entry: { readonly words: ReadonlySet<string> }): number {
  const words = recallWords(`${title} ${body}`)
  if (words.size === 0) return 0
  let shared = 0
  for (const word of words) if (entry.words.has(word)) shared++
  return shared / words.size
}

/** The line of the delta that holds the evidence, with its neighbours. The same kind of line that vouched for the item. */
export function evidenceContext(delta: string, evidence: string, source: WriteSource): string[] {
  const quote = quoteText(evidence)
  const lines = delta.split("\n")
  const at = lines.findIndex((line) => line.startsWith(`[${source}] `) && line.replace(/\s+/g, " ").includes(quote))
  return at < 0 ? [] : lines.slice(Math.max(0, at - AROUND), at + AROUND + 1)
}

export async function decideAuto(item: AutoItem, deps: AutoDeps): Promise<AutoDecision> {
  const verdict = autoVerdict({
    level: deps.level,
    type: item.type,
    flags: item.flags,
    delta: deps.delta,
    evidence: item.evidence,
    title: item.title,
    body: item.body,
    hasEntity: item.hasEntity,
    redactActive: deps.redactActive,
    wikiApply: deps.wikiApply,
    ...(deps.document ? { document: true } : {}),
  })
  if (!verdict.write) return { action: "stage", reason: verdict.reason }
  // A title already in the log: at `quoted` (this month) it waits, as in 2.1; at `wiki` (also last month) it is discarded, except a
  // correction, which may carry the title of the very entry it corrects: the person decides.
  if (deps.titleInLog(item.title, deps.level === "wiki" ? 1 : 0))
    return deps.level === "wiki" && item.type !== "correction" ? { action: "discard", note: "duplicate" } : { action: "stage", reason: "title already in the log" }
  if (deps.level !== "wiki") return { action: "write", source: verdict.source }

  const known = deps.known(`${item.title} ${item.body}`, KNOWN_MAX)
  // A correction shares its words with the entry it corrects, so it is never stopped here.
  if (item.type !== "correction") {
    const twin = known.find(({ entry }) => coverage(item.title, item.body, entry) >= COVERED_BY_MEMORY)
    if (twin) return { action: "stage", reason: `mostly in memory already: ${twin.entry.title.slice(0, 120)} (${twin.entry.path})` }
  }
  // At `wiki` nothing is written without the judge's yes.
  if (!verdict.judge) return { action: "stage", reason: "no judge asked" }

  if (deps.waiting?.(item.title, item.type)) return { action: "stage", reason: "the same item already waits for the person" }
  if (!deps.judge) return { action: "stage", reason: "no judge available" }
  let orders: readonly string[]
  try {
    orders = deps.orders()
  } catch (error) {
    return { action: "stage", reason: `standing orders not readable: ${String(error)}`.slice(0, 200) }
  }
  if (orders.join("\n").length > ORDERS_MAX_CHARS) return { action: "stage", reason: "too many standing orders to check against" }
  const source = verdict.source === "user" ? "user" : "agent"
  const judge = await judgeItem(
    { type: item.type, title: item.title, body: item.body, evidence: item.evidence, source, context: evidenceContext(deps.delta, item.evidence, source), known: known.map(({ entry }) => renderEntryLine(entry, 400)), orders },
    { model: deps.judge, redact: deps.redact, now: deps.now, take: deps.takeJudgeCall },
  )
  if (judge.verdict === "drop") return { action: "discard", note: "duplicate (judge)", judge }
  if (judge.verdict !== "write") return { action: "stage", reason: judge.reason, judge }
  return { action: "write", source: verdict.source, judge }
}