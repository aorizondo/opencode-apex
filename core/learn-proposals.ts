/**
 * Apex learn — proposal validation and review triggers (docs/design/LEARN.md, «Aprendizaje»).
 *
 * Pure functions: validation of proposal items (also used by the librarian's learning pass), the
 * rule for when an idle tree is due for review, identifiers and skill names, the ordering warning
 * with `idle-compact`, and the quote and evidence checks that gate auto-applied items (autoVerdict).
 */

import { randomUUID } from "node:crypto"
import { agentMadeRule, FLAG_DIRECTIVE, sensitiveTopic } from "./learn-scan.js"
import type { AutoApplyLevel } from "./config.js"

export const PROPOSAL_TYPES = ["skill", "skill.suggest", "lesson", "preference", "correction"] as const
export type ProposalType = (typeof PROPOSAL_TYPES)[number]
export const CONFIDENCE_LEVELS = ["low", "medium", "high"] as const
export type Confidence = (typeof CONFIDENCE_LEVELS)[number]
/** Propuestas por llamada: más de estas se rechazan (LEARN.md: ruido). */
export const MAX_PROPOSALS_PER_CALL = 5

/** Shortest quote (after trimming) that can justify an auto-applied log item. */
export const QUOTE_MIN = 12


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
 * the delta and lie inside a `[user]` line (not `[unmarked]`, `[event]`, `[agent]` or `[tool]`). The quote itself (not the rest of its
 * line) must also share at least 3 content words with the title and body, or be at least a third of the
 * body's length. Otherwise an unrelated quote could vouch for text that came from elsewhere.
 */
export function quotedFromUser(delta: string, evidence: string, title: string, body: string): boolean {
  const quote = quoteText(evidence)
  if (quote.length < QUOTE_MIN) return false
  if (!delta.split("\n").some((entry) => entry.startsWith("[user] ") && flat(entry.slice("[user] ".length)).includes(quote))) return false
  const bodyLength = flat(body).length
  if (bodyLength > 0 && quote.length * 3 >= bodyLength) return true
  const topic = contentWords(`${title} ${body}`)
  let shared = 0
  for (const word of contentWords(quote)) if (topic.has(word)) shared++
  return shared >= 3
}

/** A word without accents, and only its first 6 letters, so that another ending ("reiniciar", "reinicia") is the same word. */
const stem = (word: string): string => word.normalize("NFD").replace(/\p{M}/gu, "").slice(0, 6)

/**
 * Do the person's `[user]` lines hold at least half of the content words of the body, and of title and body together? A quote only
 * vouches for what it says: without this, text from an `[agent]` or `[unmarked]` line could be saved behind a true quote.
 */
export function saidByUser(delta: string, title: string, body: string): boolean {
  const said = new Set([...contentWords(delta.split("\n").filter((entry) => entry.startsWith("[user] ")).join("\n"))].map(stem))
  const mostly = (text: string): boolean => {
    const words = [...new Set([...contentWords(text)].map(stem))]
    return words.filter((word) => !said.has(word)).length * 2 <= words.length
  }
  return mostly(body) && mostly(`${title} ${body}`)
}

/** Who vouches for a written item: the person's quote, agent or tool output, or a person's approval. */
export type WriteSource = "user" | "agent" | "tool" | "approved"
/** Kind of line of the delta that carries a piece of evidence. */
export type EvidenceSource = "user" | "unmarked" | "agent" | "tool" | "event"

const EVIDENCE_PREFIXES: readonly (readonly [EvidenceSource, string])[] = [
  ["user", "[user] "],
  ["unmarked", "[unmarked] "],
  ["agent", "[agent] "],
  ["tool", "[tool] "],
  ["event", "[event] "],
]

/**
 * Where does the evidence appear verbatim in the delta? The first kind that has a line containing it
 * (order: user, unmarked, agent, tool, event). `undefined` when it is shorter than QUOTE_MIN or is not in the delta.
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
  /** The pass read a document or an import (`reviewText`), not the live conversation. */
  readonly document?: boolean
}

/** `judge`: the write also needs the judge's yes (core/learn-judge.ts). */
export type AutoVerdict = { readonly write: true; readonly source: WriteSource; readonly judge: boolean } | { readonly write: false; readonly reason: string }

/**
 * May this item be written without approval, and on whose word? The tiers are decided here, in code, from the delta and
 * the text; the librarian's own label only ever narrows them. Common gates: a redaction engine is active,
 * `learn.wiki.apply` is on, no scanner flag (FLAG_DIRECTIVE does not count against the person's own quote: it is a 2.2 flag
 * and the 2.1 gate is kept).
 * At every level the person decides on permissions, credentials, publishing, deletion and autonomy (even in his own words), on
 * whatever only the agent vouches for, and on words that nothing marks as his (`[unmarked]`).
 * The same for a true quote with a title and body that mostly say something else (`saidByUser`).
 *   - off: nothing.
 *   - quoted: lesson or correction without an entity, quoted from the person (source user).
 *   - wiki (unattended), to the log only, and every write also needs the judge's yes (core/learn-judge.ts): what rests on
 *     the person's own words, a lesson, a correction or a preference.
 *     Also left to the person: skills and skill.suggest, every entity page (the User profile included), documents, and what
 *     only a [tool] or [event] line shows.
 */
export function autoVerdict(input: AutoVerdictInput): AutoVerdict {
  const no = (reason: string): AutoVerdict => ({ write: false, reason })
  if (input.level === "off") return no("autoApply off")
  if (!input.redactActive) return no("no redaction engine")
  if (!input.wikiApply) return no("wiki.apply off")
  const quoted = quotedFromUser(input.delta, input.evidence, input.title, input.body)
  const lesson = input.type === "lesson" || input.type === "correction"
  const flagged = input.flags.some((flag) => flag !== FLAG_DIRECTIVE)
  const topic = sensitiveTopic(`${input.title}\n${input.body}\n${input.evidence}`)
  const kind = evidenceSource(input.delta, input.evidence)
  const own = saidByUser(input.delta, input.title, input.body)
  const added = "most of the title and body is not in the person's own words"
  const unmarked = "the words may be the person's, but nothing marks them as his"
  if (input.level === "quoted") {
    if (flagged) return no("scanner flag")
    if (!lesson) return no("type not auto-written at quoted")
    if (input.hasEntity) return no("entity target")
    if (topic) return no(`sensitive topic: ${topic}`)
    if (quoted && !own) return no(added)
    return quoted ? { write: true, source: "user", judge: false } : no(kind === "unmarked" ? unmarked : "no quote from the person")
  }
  if (input.document) return no("from a document, not from the conversation")
  if (!lesson && input.type !== "preference") return no("skills wait for the person")
  if (input.hasEntity) return no("entity page (the log only is written alone)")
  if (topic) return no(`sensitive topic: ${topic}`)
  if (flagged || (input.flags.length > 0 && !(lesson && quoted))) return no("scanner flag")
  if (quoted) return own ? { write: true, source: "user", judge: true } : no(added)
  if (kind === "unmarked") return no(unmarked)
  if (!lesson) return no("preference needs the person's quote")
  if (kind !== "agent") return no(kind === undefined ? "evidence not in the delta" : kind === "user" ? "the person's quote is not about this item" : `evidence only on ${kind === "event" ? "an event" : "a tool"} line`)
  if (agentMadeRule(input.title, input.body)) return no("a rule or a claim about a person that only the agent states")
  // Of the 7 such writes the replay of 463 real proposals made, the person had rejected 6.
  return no("only the agent vouches for it")
}

// ---------------------------------------------------------------------------
// Recurrence counts: earlier occurrences of a lesson, for the librarian's skill rule
// ---------------------------------------------------------------------------

/** Two titles are the same item when their word sets overlap this much (Jaccard). Tuned on a live store: paraphrases only. */
export const RECUR_JACCARD = 0.6
/** At most this many `Seen before` lines in one learning pass. */
export const SEEN_MAX_LINES = 8
/** The `Seen before` block stays within this many characters. */
export const SEEN_MAX_CHARS = 800
/** Only the most recent proposals are grouped, so a large store cannot slow a pass down. */
const SEEN_SCAN_MAX = 2000

/**
 * Function words that do not tell two titles apart, in English and Spanish. 2.5.4: negation and order words (not, no,
 * without, before, after, sin) are no longer here: "Do not use X" and "Use X" are opposite rules, not one item.
 */
const TITLE_STOPWORDS = new Set(
  (
    "a an and are as at be by can could do does for from has have how if in into is it its of on or should the to use used using " +
    "will with would when than then this that via de del la el los las y o en con por para un una al que se es su sus lo"
  ).split(" "),
)

/** Negation, "before" and "after" in a title (accents stripped, lowercase): `won't` and `no` count as negation. */
const NEGATION = /\b(?:not|no|never|without|sin|nunca|jamas)\b|n['’]t\b/
const BEFORE = /\b(?:before|antes)\b/
const AFTER = /\b(?:after|despues)\b/

/**
 * A title's polarity: whether it negates, and whether it says before or after. Two titles that differ in it are never the
 * same item, however many words they share (2.5.4: "Do not use bun test for apex suites" scored 1.00 against
 * "Use bun test for the apex suites", and still scores 0.8 with "not" kept as a word).
 */
export function titlePolarity(title: string): string {
  const text = title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  return `${NEGATION.test(text) ? "n" : "-"}${BEFORE.test(text) ? "b" : "-"}${AFTER.test(text) ? "a" : "-"}`
}

/** A title's words: lowercase, accents and punctuation stripped, stopwords and single letters dropped (digits kept), a plural "s" removed from longer words. */
export function titleWords(title: string): Set<string> {
  const words = title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().match(/[a-z0-9]+/g) ?? []
  return new Set(words.filter((word) => (word.length >= 2 || /\d/.test(word)) && !TITLE_STOPWORDS.has(word)).map((word) => (word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word)))
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0
  for (const word of a) if (b.has(word)) shared++
  const union = a.size + b.size - shared
  return union === 0 ? 0 : shared / union
}

export interface TitleGroup {
  /** The most recent title of the group. */
  readonly title: string
  /** Occurrences: each member once, plus each time it was seen again (folded). Owner-rejected members do not count. */
  readonly count: number
  /** Distinct root sessions among the counted occurrences. */
  readonly sessions: number
  /** First and last occurrence (ms). */
  readonly first: number
  readonly last: number
  /** The owner rejected a member: when, and whether it was a skill. */
  readonly rejected?: { readonly at: number; readonly skill: boolean }
  readonly words: ReadonlySet<string>
}

/** One more sighting of a pending proposal: the session it came from and when (folded at ingestion, learn.ts). */
export interface Sighting {
  readonly rootID: string
  readonly at: number
}

/** What the recurrence counts read from a proposal. Only `title` and `createdAt` are required. */
export interface RecurrenceItem {
  readonly title: string
  readonly createdAt: number
  readonly rootID?: string
  readonly seen?: readonly Sighting[]
  readonly status?: string
  readonly type?: string
  readonly updatedAt?: number
}

/** Each occurrence of an item: its creation, then every later sighting. */
export function sightingsOf(item: RecurrenceItem): Sighting[] {
  return [{ rootID: item.rootID ?? "", at: item.createdAt }, ...(item.seen ?? [])]
}

/** The latest occurrence of an item (its creation or its last sighting). */
export function lastSeenAt(item: RecurrenceItem): number {
  return Math.max(item.createdAt, ...(item.seen ?? []).map((sighting) => sighting.at))
}

/** Do two titles name the same item (Jaccard of their words at `threshold`)? */
export function titleMatches(a: string, b: string, threshold = RECUR_JACCARD): boolean {
  const left = titleWords(a)
  const right = titleWords(b)
  return left.size > 0 && right.size > 0 && titlePolarity(a) === titlePolarity(b) && jaccard(left, right) >= threshold
}

interface GroupCell {
  title: string
  count: number
  sessions: Set<string>
  first: number
  last: number
  rejected?: { at: number; skill: boolean }
  words: Set<string>
  /** The first title's polarity: a title of another polarity never joins the group. */
  polarity: string
}

/**
 * Groups titles that name the same item. Oldest first, each title joins the group whose first title it overlaps most,
 * when that overlap reaches `threshold`; otherwise it starts a group. Comparing with the first title stops chains.
 * A member counts once plus once per sighting; an owner-rejected member does not count, it only marks the group.
 */
export function groupTitles(items: readonly RecurrenceItem[], threshold = RECUR_JACCARD): TitleGroup[] {
  const groups: GroupCell[] = []
  const recent = [...items].sort((a, b) => a.createdAt - b.createdAt).slice(-SEEN_SCAN_MAX)
  for (const item of recent) {
    const words = titleWords(item.title)
    if (words.size === 0) continue
    const polarity = titlePolarity(item.title)
    let best: GroupCell | undefined
    let bestScore = 0
    for (const group of groups) {
      if (group.polarity !== polarity) continue
      const score = jaccard(words, group.words)
      if (score > bestScore) {
        bestScore = score
        best = group
      }
    }
    const group: GroupCell = best && bestScore >= threshold ? best : { title: item.title, count: 0, sessions: new Set(), first: item.createdAt, last: item.createdAt, words, polarity }
    if (group !== best) groups.push(group)
    group.title = item.title
    if (item.status === "rejected") {
      const at = item.updatedAt ?? item.createdAt
      if (!group.rejected || at > group.rejected.at || item.type === "skill") group.rejected = { at, skill: item.type === "skill" || group.rejected?.skill === true }
      continue
    }
    for (const sighting of sightingsOf(item)) {
      group.count++
      group.sessions.add(sighting.rootID)
      group.first = Math.min(group.first, sighting.at)
      group.last = Math.max(group.last, sighting.at)
    }
  }
  return groups.map((group) => ({
    title: group.title,
    count: group.count,
    sessions: group.sessions.size,
    first: group.first,
    last: group.last,
    ...(group.rejected ? { rejected: group.rejected } : {}),
    words: group.words,
  }))
}

/** `MM-DD` in local time. */
export function monthDay(at: number): string {
  const d = new Date(at)
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

/**
 * `Seen before: "<title>" ×N · S sessions · MM-DD..MM-DD[ · skill rejected MM-DD]` lines for a learning pass: groups seen at
 * least twice, those sharing the most words with the delta first, then the most recent. At most SEEN_MAX_LINES lines and
 * SEEN_MAX_CHARS characters.
 */
export function seenBeforeLines(items: readonly RecurrenceItem[], delta: string): string[] {
  const deltaWords = titleWords(delta)
  const relevance = (group: TitleGroup) => {
    let shared = 0
    for (const word of group.words) if (deltaWords.has(word)) shared++
    return shared / group.words.size
  }
  const ranked = groupTitles(items)
    .filter((group) => group.count >= 2)
    .map((group) => ({ group, score: relevance(group) }))
    .sort((a, b) => b.score - a.score || b.group.last - a.group.last)
  const lines: string[] = []
  let size = 0
  for (const { group } of ranked) {
    if (lines.length >= SEEN_MAX_LINES) break
    const first = monthDay(group.first)
    const last = monthDay(group.last)
    const span = first === last ? first : `${first}..${last}`
    const rejected = group.rejected ? ` · ${group.rejected.skill ? "skill " : ""}rejected ${monthDay(group.rejected.at)}` : ""
    const line = `Seen before: "${flat(group.title).replace(/"/g, "'").slice(0, TITLE_MAX)}" ×${group.count} · ${group.sessions} session${group.sessions === 1 ? "" : "s"} · ${span}${rejected}`
    if (size + line.length + 1 > SEEN_MAX_CHARS) break
    lines.push(line)
    size += line.length + 1
  }
  return lines
}

// ---------------------------------------------------------------------------
// Skill gate, folding, ranking and expiry of the approval queue (owner decisions of 2026-12-30)
// ---------------------------------------------------------------------------

/** "Seen 3 times": at least this many occurrences (this one included)… */
export const SKILL_MIN_OCCURRENCES = 3
/** …across at least this many distinct root sessions. */
export const SKILL_MIN_SESSIONS = 2
/** Skill proposals one learning pass may add. */
export const MAX_SKILLS_PER_PASS = 1
/** Skill proposals waiting for approval at once. */
export const MAX_OPEN_SKILLS = 3
/** Items per learn call, discards included (discards do not count toward MAX_PROPOSALS_PER_CALL). */
export const MAX_ITEMS_PER_CALL = 10
/** A pending proposal not seen again for this many days moves to the archive (never deleted). */
export const PENDING_EXPIRY_DAYS = 30
/** Sightings kept per proposal (the oldest go first): the count of a long-lived item stays bounded. */
export const SIGHTINGS_MAX = 100

const PENDING = new Set(["queued", "staged"])

/** Waiting for the librarian or for the person. */
export function isPending(item: { readonly status?: string }): boolean {
  return PENDING.has(item.status ?? "")
}

/** Recurrence of a title over the store, with one more occurrence (the item being judged). Owner-rejected items do not count. */
export function recurrenceOf(
  items: readonly (RecurrenceItem & { readonly id?: string })[],
  title: string,
  current: Sighting,
): { count: number; sessions: number; ids: string[]; rejectedSkill: boolean } {
  const matching = items.filter((item) => titleMatches(item.title, title))
  const counted = matching.filter((item) => item.status !== "rejected")
  const sightings = [...counted.flatMap(sightingsOf), current]
  return {
    count: sightings.length,
    sessions: new Set(sightings.map((sighting) => sighting.rootID)).size,
    ids: counted.flatMap((item) => (item.id ? [item.id] : [])),
    rejectedSkill: matching.some((item) => item.status === "rejected" && item.type === "skill"),
  }
}

export type SkillGate = { readonly ok: true; readonly ids: readonly string[] } | { readonly ok: false; readonly reason: string }

/**
 * May this skill item be queued as a skill? A `create` needs SKILL_MIN_OCCURRENCES occurrences in SKILL_MIN_SESSIONS
 * sessions (this one included) and no owner-rejected skill on the same title. Every skill item (create or update) also
 * respects MAX_SKILLS_PER_PASS and MAX_OPEN_SKILLS. On `ok: false` learn.ts keeps it as a lesson with the reason as note.
 */
export function skillGate(input: {
  readonly items: readonly (RecurrenceItem & { readonly id?: string })[]
  /** 2.5.4: archived proposals: they count toward the recurrence (history stays honest), not toward the open skills. */
  readonly history?: readonly (RecurrenceItem & { readonly id?: string })[]
  readonly title: string
  readonly action: string
  readonly current: Sighting
  readonly skillsThisPass: number
}): SkillGate {
  if (input.skillsThisPass >= MAX_SKILLS_PER_PASS) return { ok: false, reason: `at most ${MAX_SKILLS_PER_PASS} skill per pass` }
  const open = input.items.filter((item) => item.type === "skill" && isPending(item)).length
  if (open >= MAX_OPEN_SKILLS) return { ok: false, reason: `${open} skill proposals already wait for approval (max ${MAX_OPEN_SKILLS})` }
  if (input.action !== "create") return { ok: true, ids: [] }
  const seen = recurrenceOf([...input.items, ...(input.history ?? [])], input.title, input.current)
  if (seen.rejectedSkill) return { ok: false, reason: "a skill with this title was rejected" }
  if (seen.count < SKILL_MIN_OCCURRENCES || seen.sessions < SKILL_MIN_SESSIONS) {
    return { ok: false, reason: `seen ${seen.count}× in ${seen.sessions} session(s); a skill needs ${SKILL_MIN_OCCURRENCES}× in ${SKILL_MIN_SESSIONS}+ sessions` }
  }
  return { ok: true, ids: seen.ids }
}

/**
 * The pending proposal a new item is a duplicate of (best title match at RECUR_JACCARD, same type, same polarity), if any.
 * A correction is never folded (2.5.4): it says an earlier belief is now false, so it must stay its own item. `same` is an
 * extra condition on the candidates (learn.ts: an update of a skill folds only into the same update).
 */
export function foldTarget<T extends RecurrenceItem>(items: readonly T[], title: string, type: string, same: (item: T) => boolean = () => true): T | undefined {
  if (type === "correction") return undefined
  const words = titleWords(title)
  if (words.size === 0) return undefined
  const polarity = titlePolarity(title)
  let best: T | undefined
  let bestScore = 0
  for (const item of items) {
    if (!isPending(item) || item.type !== type || titlePolarity(item.title) !== polarity || !same(item)) continue
    const score = jaccard(words, titleWords(item.title))
    if (score >= RECUR_JACCARD && score > bestScore) {
      best = item
      bestScore = score
    }
  }
  return best
}

/** The approval queue's order: skills first, then the most distinct sessions seen, then the most recent sighting. */
export function rankPending<T extends RecurrenceItem>(items: readonly T[]): T[] {
  const sessions = (item: T) => new Set(sightingsOf(item).map((sighting) => sighting.rootID)).size
  return [...items].sort(
    (a, b) => Number(b.type === "skill") - Number(a.type === "skill") || sessions(b) - sessions(a) || lastSeenAt(b) - lastSeenAt(a),
  )
}

/** Pending items whose last sighting (or restore) is older than `days`: they move to the archive. */
export function expiredPending<T extends RecurrenceItem & { readonly restoredAt?: number }>(items: readonly T[], now: number, days = PENDING_EXPIRY_DAYS): T[] {
  const limit = now - days * 86_400_000
  return items.filter((item) => isPending(item) && Math.max(lastSeenAt(item), item.restoredAt ?? 0) < limit)
}
