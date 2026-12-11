/**
 * Apex learn — proposal validation and review triggers (docs/design/LEARN.md, «Aprendizaje»).
 *
 * Pure functions: validation of proposal items (also used by the librarian's learning pass), the
 * rule for when an idle tree is due for review, identifiers and skill names, the ordering warning
 * with `idle-compact`, and the quote and evidence checks that gate auto-applied items (autoVerdict).
 */

import { randomUUID } from "node:crypto"
import { FLAG_DIRECTIVE } from "./learn-scan.js"
import type { AutoApplyLevel } from "./config.js"

export const PROPOSAL_TYPES = ["skill", "skill.suggest", "lesson", "preference", "correction"] as const
export type ProposalType = (typeof PROPOSAL_TYPES)[number]
export const CONFIDENCE_LEVELS = ["low", "medium", "high"] as const
export type Confidence = (typeof CONFIDENCE_LEVELS)[number]
/** Propuestas por llamada: más de estas se rechazan (LEARN.md: ruido). */
export const MAX_PROPOSALS_PER_CALL = 5

/** Shortest quote (after trimming) that can justify an auto-applied log item. */
export const QUOTE_MIN = 12

/** `wiki` level: most auto-writes per local day whose evidence is not a quote from the person. */
export const AUTO_UNQUOTED_PER_DAY = 10

export const TITLE_MAX = 120
export const BODY_MAX = 1500
export const EVIDENCE_MAX = 400

export interface ProposalInput {
  readonly type: ProposalType
  readonly title: string
  readonly body: string
  readonly evidence: string
  readonly project?: string
  readonly person?: string
  readonly confidence: Confidence
}

export type ValidationResult = { readonly ok: true; readonly value: ProposalInput } | { readonly ok: false; readonly error: string }

/** Una cita literal: texto entre comillas («…», "…", “…”). */
export function citedQuote(evidence: string): boolean {
  return /["«“][^"»”]{2,}["»”]/.test(evidence)
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "")

/** Valida una propuesta tal como llega de la herramienta. Sin valores por defecto que oculten errores. */
export function validateProposal(raw: unknown): ValidationResult {
  if (typeof raw !== "object" || raw === null) return { ok: false, error: "the proposal is not an object" }
  const r = raw as Record<string, unknown>
  const type = text(r.type) as ProposalType
  if (!(PROPOSAL_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: `type must be one of ${PROPOSAL_TYPES.join(", ")}` }
  }
  const title = text(r.title)
  if (title.length < 3 || title.length > TITLE_MAX) return { ok: false, error: `title must be 3 to ${TITLE_MAX} characters` }
  const body = text(r.body)
  if (body.length === 0 || body.length > BODY_MAX) return { ok: false, error: `body must be 1 to ${BODY_MAX} characters` }
  const evidence = text(r.evidence)
  if (evidence.length === 0 || evidence.length > EVIDENCE_MAX) {
    return { ok: false, error: `evidence is required (quote or concrete step, up to ${EVIDENCE_MAX} characters)` }
  }
  if (type === "preference" && !citedQuote(evidence)) {
    return { ok: false, error: "a preference needs the person's literal quote in quotation marks in evidence" }
  }
  const confidence = (text(r.confidence) || "medium") as Confidence
  if (!(CONFIDENCE_LEVELS as readonly string[]).includes(confidence)) {
    return { ok: false, error: `confidence must be ${CONFIDENCE_LEVELS.join(", ")}` }
  }
  const project = text(r.project)
  const person = text(r.person)
  return {
    ok: true,
    value: {
      type,
      title,
      body,
      evidence,
      confidence,
      ...(project ? { project } : {}),
      ...(person ? { person } : {}),
    },
  }
}

export interface ReviewCounts {
  readonly idleMinutes: number
  readonly userTurns: number
  readonly toolCalls: number
}

export interface ReviewThresholds {
  readonly afterIdleMinutes: number
  readonly minUserTurns: number
  readonly minToolCalls: number
}

/**
 * ¿Toca revisar el árbol? Ociosidad de al menos `afterIdleMinutes`, y desde la última revisión
 * al menos `minUserTurns` mensajes del usuario o `minToolCalls` llamadas (LEARN.md, «Inactividad»).
 */
export function reviewDue(counts: ReviewCounts, thresholds: ReviewThresholds): boolean {
  if (counts.idleMinutes < thresholds.afterIdleMinutes) return false
  return counts.userTurns >= thresholds.minUserTurns || counts.toolCalls >= thresholds.minToolCalls
}

/** Aviso de orden con `idle-compact`: la revisión debe correr antes de la compactación. */
export function idleOrderWarning(learnAfterMinutes: number, idleCompactAfterMinutes?: number): string | undefined {
  if (idleCompactAfterMinutes === undefined || learnAfterMinutes < idleCompactAfterMinutes) return undefined
  return `advisor.learn.afterIdleMinutes (${learnAfterMinutes}) must be less than idleCompact.afterMinutes (${idleCompactAfterMinutes}): the learning review must run before compaction`
}

/** Id estable y corto de una propuesta. */
export function proposalId(): string {
  return `prop_${randomUUID().replace(/-/g, "").slice(0, 10)}`
}

/** Minúsculas ASCII con guiones; sin acentos ni símbolos. */
export function slugify(title: string): string {
  const slug = title
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "")
  return slug.length > 0 ? slug : "proposal"
}

/** Nombre de la skill aprendida para un título: prefijo `learned-` (LEARN.md, «Skills aprendidas»). */
export function learnedSkillId(title: string): string {
  return `learned-${slugify(title)}`
}

const LEARNED_ID = /^learned-[a-z0-9][a-z0-9-]{0,59}$/

/** ¿Es un id de skill aprendida válido? Solo ese se escribe en disco. */
export function isLearnedSkillId(id: string): boolean {
  return LEARNED_ID.test(id)
}

/** Whitespace collapsed and trimmed: the form quotes are compared in. */
const flat = (text: string): string => text.replace(/\s+/g, " ").trim()

/** The quote inside an evidence string: flattened, with surrounding quotation marks removed. */
export function quoteText(evidence: string): string {
  return flat(evidence).replace(/^[«“"']+|[»”"']+$/g, "").trim()
}

/** Words that carry no topic, in English and Spanish. */
const STOPWORDS = new Set([
  "about", "after", "also", "because", "before", "being", "could", "does", "from", "have", "into", "just",
  "more", "only", "other", "over", "should", "some", "such", "than", "that", "their", "them", "then", "there",
  "these", "they", "this", "those", "through", "very", "were", "what", "when", "where", "which", "while",
  "will", "with", "would", "your", "sobre", "entre", "desde", "hasta", "cuando", "donde", "porque", "pero",
  "como", "todo", "todos", "esta", "este", "esto", "estos", "estas", "sera", "tiene", "hacer", "siempre",
])

/** Distinct content words (letters or digits, at least 4, not a stopword), lowercased. */
export function contentWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  return new Set(words.filter((word) => word.length >= 4 && !STOPWORDS.has(word)))
}

/**
 * Does `evidence` quote the person, and is the quote about this item? The quote must appear verbatim in
 * the delta and lie inside a `[user]` line (not `[event]`, `[agent]` or `[tool]`). That line must also
 * share at least 3 content words with the title and body, or the quote must be at least a third of the
 * body's length. Otherwise an unrelated quote could vouch for text that came from elsewhere.
 */
export function quotedFromUser(delta: string, evidence: string, title: string, body: string): boolean {
  const quote = quoteText(evidence)
  if (quote.length < QUOTE_MIN) return false
  if (!flat(delta).includes(quote)) return false
  const line = delta.split("\n").find((entry) => entry.startsWith("[user] ") && flat(entry).includes(quote))
  if (line === undefined) return false
  const bodyLength = flat(body).length
  if (bodyLength > 0 && quote.length * 3 >= bodyLength) return true
  const topic = contentWords(`${title} ${body}`)
  let shared = 0
  for (const word of contentWords(line)) if (topic.has(word)) shared++
  return shared >= 3
}

/** Who vouches for a written item: the person's quote, agent or tool output, or a person's approval. */
export type WriteSource = "user" | "agent" | "tool" | "approved"
/** Kind of line of the delta that carries a piece of evidence. */
export type EvidenceSource = "user" | "agent" | "tool" | "event"

const EVIDENCE_PREFIXES: readonly (readonly [EvidenceSource, string])[] = [
  ["user", "[user] "],
  ["agent", "[agent] "],
  ["tool", "[tool] "],
  ["event", "[event] "],
]

/**
 * Where does the evidence appear verbatim in the delta? The first kind that has a line containing it
 * (order: user, agent, tool, event). `undefined` when it is shorter than QUOTE_MIN or is not in the delta.
 * It checks the line only, not relevance: for `user`, quotedFromUser is the stricter check.
 */
export function evidenceSource(delta: string, evidence: string): EvidenceSource | undefined {
  const quote = quoteText(evidence)
  if (quote.length < QUOTE_MIN) return undefined
  const lines = delta.split("\n").map(flat)
  for (const [kind, prefix] of EVIDENCE_PREFIXES) {
    if (lines.some((line) => line.startsWith(prefix) && line.includes(quote))) return kind
  }
  return undefined
}

export interface AutoVerdictInput {
  readonly level: AutoApplyLevel
  readonly type: string
  readonly flags: readonly string[]
  readonly delta: string
  readonly evidence: string
  readonly title: string
  readonly body: string
  /** The item names an entity (not just the log). */
  readonly hasEntity: boolean
  readonly redactActive: boolean
  readonly wikiApply: boolean
  /** Auto-writes today (local day) whose source was agent or tool. */
  readonly unquotedToday: number
}

export type AutoVerdict = { readonly write: true; readonly source: WriteSource } | { readonly write: false; readonly reason: string }

/**
 * May this item be written without approval, and on whose word? Common gates: a redaction engine is
 * active, `learn.wiki.apply` is on, no scanner flag (at `quoted`, FLAG_DIRECTIVE does not count: it is a
 * 2.2 flag and `quoted` keeps its 2.1 gate). Skills are never written: only skill.suggest, at `wiki`.
 *   - off: nothing.
 *   - quoted: lesson or correction without an entity, quoted from the person (source user).
 *   - wiki: everything quoted writes (even with FLAG_DIRECTIVE), plus lesson, correction or skill.suggest (entity or not) vouched by the person's quote (user) or by an
 *     [agent] or [tool] line (source agent|tool, at most AUTO_UNQUOTED_PER_DAY a day); preference only with
 *     the person's quote. An [event] line or no line at all: staged.
 */
export function autoVerdict(input: AutoVerdictInput): AutoVerdict {
  const no = (reason: string): AutoVerdict => ({ write: false, reason })
  if (input.level === "off") return no("autoApply off")
  if (!input.redactActive) return no("no redaction engine")
  if (!input.wikiApply) return no("wiki.apply off")
  const quoted = quotedFromUser(input.delta, input.evidence, input.title, input.body)
  // What `quoted` writes (2.1 gate: FLAG_DIRECTIVE does not count). `wiki` covers all of it.
  const quotedGate = input.flags.filter((flag) => flag !== FLAG_DIRECTIVE).length === 0 && (input.type === "lesson" || input.type === "correction") && !input.hasEntity && quoted
  if (quotedGate) return { write: true, source: "user" }
  if (input.level === "quoted") {
    if (input.flags.some((flag) => flag !== FLAG_DIRECTIVE)) return no("scanner flag")
    if (input.type !== "lesson" && input.type !== "correction") return no("type not auto-written at quoted")
    if (input.hasEntity) return no("entity target")
    return no("no quote from the person")
  }
  // wiki: any scanner flag stages, except what quoted already wrote above
  if (input.flags.length > 0) return no("scanner flag")
  if (input.type === "preference") return quoted ? { write: true, source: "user" } : no("preference needs the person's quote")
  if (input.type !== "lesson" && input.type !== "correction" && input.type !== "skill.suggest") return no("type not auto-written")
  if (quoted) return { write: true, source: "user" }
  const kind = evidenceSource(input.delta, input.evidence)
  if (kind !== "agent" && kind !== "tool") return no(kind === undefined ? "evidence not in the delta" : `evidence only on a ${kind} line`)
  if (input.unquotedToday >= AUTO_UNQUOTED_PER_DAY) return no("daily cap of unquoted auto-writes reached")
  return { write: true, source: kind }
}
