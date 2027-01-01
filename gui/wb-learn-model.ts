/**
 * Pure model of the learn section of the Proposals tab (2.5.4): the pending learn proposals as `learn.list` answers them
 * (core/wb-learn-rpc.ts), parsing, the card lines and the state of the section (loading, error, empty, items). No
 * `@opencode/ui`, no RPC: gui/wb-proposals.ts draws it, and test/learn-panel-ui.test.ts reads it.
 *
 * Desktop loads gui/ as-is (gui/README.md), so the types are a copy of core/learn-store.ts and core/wb-learn-rpc.ts. The
 * TUI copy (client/tui-wb-proposals.tsx) cannot import gui/, so keep them in step by hand.
 */

import { formatDateTime, sayCount } from "./i18n"
import { say } from "./wb-proposals-text"

export const LEARN_TYPES = ["skill", "skill.suggest", "lesson", "preference", "correction"] as const
export type LearnType = (typeof LEARN_TYPES)[number]

/** One pending learn proposal as `learn.list` returns it (`learnView` in core/wb-learn-rpc.ts). */
export interface LearnItem {
  readonly id: string
  readonly type: LearnType
  readonly title: string
  readonly body: string
  readonly evidence: string
  readonly flags: readonly string[]
  /** Unattended learning: why it was not written alone (the judge's reason, or the rule that kept it). */
  readonly why?: string
  readonly action: "create" | "update" | "discard" | null
  readonly target?: string
  readonly sightings: { readonly count: number; readonly sessions: number; readonly first: number; readonly last: number }
}

/** The learn section: not read yet, a failed read (its words), or the list in the server's order (ranked). */
export interface LearnState {
  readonly loaded: boolean
  readonly error?: string
  readonly items: readonly LearnItem[]
}

const num = (value: unknown, fallback = 0): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback)

/** Parses one item of the reply. Anything that is not a pending learn proposal is dropped. */
export function toLearnItem(value: unknown): LearnItem | undefined {
  if (!value || typeof value !== "object") return undefined
  const v = value as Record<string, unknown>
  if (typeof v.id !== "string" || typeof v.title !== "string" || !(LEARN_TYPES as readonly unknown[]).includes(v.type)) return undefined
  const s = v.sightings && typeof v.sightings === "object" ? (v.sightings as Record<string, unknown>) : {}
  const created = num(v.createdAt)
  return {
    id: v.id,
    type: v.type as LearnType,
    title: v.title,
    body: typeof v.body === "string" ? v.body : "",
    evidence: typeof v.evidence === "string" ? v.evidence : "",
    flags: Array.isArray(v.flags) ? v.flags.filter((flag): flag is string => typeof flag === "string") : [],
    ...(typeof v.why === "string" && v.why ? { why: v.why } : {}),
    action: v.action === "create" || v.action === "update" || v.action === "discard" ? v.action : null,
    ...(typeof v.target === "string" && v.target ? { target: v.target } : {}),
    sightings: { count: Math.max(1, num(s.count, 1)), sessions: Math.max(1, num(s.sessions, 1)), first: num(s.first, created), last: num(s.last, created) },
  }
}

/** The state after a `learn.list` reply: an error is kept as its words; the items stay in the server's (ranked) order. */
export function learnStateOf(reply: Record<string, unknown> | undefined, noAnswer: string): LearnState {
  if (!reply) return { loaded: true, error: noAnswer, items: [] }
  if (typeof reply.error === "string") return { loaded: true, error: reply.error, items: [] }
  const items = (Array.isArray(reply.items) ? reply.items : []).map(toLearnItem).filter((item): item is LearnItem => item !== undefined)
  return { loaded: true, items }
}

/** What the section shows above its cards: loading, an error with a retry, the empty line, or the count of the list. */
export function learnSection(locale: string | undefined | null, state: LearnState): { readonly status: "loading" | "error" | "empty" | "items"; readonly text: string } {
  if (!state.loaded) return { status: "loading", text: say(locale, "learn.loading") }
  if (state.error !== undefined) return { status: "error", text: say(locale, "learn.error", { error: state.error }) }
  if (state.items.length === 0) return { status: "empty", text: say(locale, "learn.empty") }
  return { status: "items", text: sayCount(say, locale, "learn.count", state.items.length) }
}

/** The type's name in the interface language. */
export const learnTypeLabel = (locale: string | undefined | null, type: LearnType): string => say(locale, `learn.type.${type}`)

/** The first `max` non-empty lines of a text, and how many were cut. */
export function textLines(text: string, max: number): { lines: string[]; hidden: number } {
  const lines = text.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim() !== "")
  return { lines: lines.slice(0, max), hidden: Math.max(0, lines.length - max) }
}

/** The lines of one learn card. `expanded` adds the body and the evidence. Pure, so the tests can read it. */
export function describeLearn(locale: string | undefined | null, item: LearnItem, expanded: boolean) {
  const s = item.sightings
  const seen =
    s.count > 1
      ? say(locale, "learn.seenMany", {
          times: sayCount(say, locale, "learn.times", s.count),
          sessions: sayCount(say, locale, "learn.sessions", s.sessions),
          first: formatDateTime(locale, s.first),
          last: formatDateTime(locale, s.last),
        })
      : say(locale, "learn.seenOnce", { date: formatDateTime(locale, s.first) })
  return {
    type: learnTypeLabel(locale, item.type),
    title: item.title,
    seen,
    action: item.action && item.action !== "discard" ? say(locale, `learn.action.${item.action}`, { target: item.target ?? "" }).trim() : undefined,
    flags: item.flags.length > 0 ? say(locale, "learn.flags", { flags: item.flags.join(", ") }) : undefined,
    why: item.why ? say(locale, "learn.why", { why: item.why }) : undefined,
    body: expanded ? textLines(item.body, 40) : undefined,
    evidence: expanded && item.evidence ? say(locale, "learn.evidence", { evidence: item.evidence }) : undefined,
  }
}

/** The reply of `learn.decide` in words: the error, or what the controller said. */
export function learnReplyText(locale: string | undefined | null, reply: Record<string, unknown> | undefined): string {
  if (!reply) return say(locale, "reply.noAnswer")
  if (reply.code === "learn-off") return say(locale, "learn.off")
  if (typeof reply.error === "string") return reply.error
  if (typeof reply.text === "string" && reply.text.trim()) return reply.text.trim()
  return say(locale, "reply.done")
}