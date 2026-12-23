/**
 * Content search for antecedents (2.4.16). When OpenCode's own `sqlite_fts` flag is on, its session search tool
 * (`opencode.session.search`, full-text over titles and messages) is called by code, like `tools.run` calls tools
 * (permission rules and the tool's own checks apply). Its sessions join the related hits that title Jaccard finds.
 * Off, missing, slow (short timeout) or failing: `undefined`, and the caller keeps today's title Jaccard.
 *
 * Search results are untrusted text: only ids, titles and directories are used, never snippets, and titles are cut.
 */

import { recallWords } from "./wiki-recall.js"
import type { RelatedHit } from "./related.js"

export const CONTENT_TIMEOUT_MS = 1500
const MAX_QUERY_WORDS = 8

export type SearchTool = (input: { query: string; scope: "all"; limit: number }, timeoutMs: number) => Promise<unknown>

export interface ContentDeps {
  readonly search: SearchTool
  /** apex's own advisor, librarian and runner sessions. */
  readonly isHelper: (sessionID: string) => Promise<boolean>
  /** Root of the session being served (its own sessions never count as antecedents). */
  readonly selfRoot: string
  readonly now: number
  readonly activeWindowMs: number
  readonly maxResults: number
  readonly timeoutMs?: number
}

/** The query: the most distinctive words of the topic (longest first), at most MAX_QUERY_WORDS. Empty = nothing to search. */
export function contentQuery(text: string | undefined): string {
  return [...recallWords(text ?? "")].filter((w) => w.length >= 4).sort((a, b) => b.length - a.length).slice(0, MAX_QUERY_WORDS).join(" ")
}

interface Found {
  sessionID: string
  title: string
  directory: string
  updated: string
}

/** Sessions of a tool answer (`output.results`), whatever else the answer holds. */
export function sessionsOf(answer: unknown): Found[] {
  const output = (answer as { output?: unknown } | undefined)?.output ?? answer
  const results = (output as { results?: unknown } | undefined)?.results
  if (!Array.isArray(results)) return []
  const out: Found[] = []
  for (const row of results) {
    const r = row as { sessionID?: unknown; title?: unknown; directory?: unknown; updated?: unknown; parentID?: unknown }
    if (typeof r.sessionID !== "string" || r.parentID !== undefined) continue
    out.push({ sessionID: r.sessionID, title: String(r.title ?? "").slice(0, 120), directory: String(r.directory ?? ""), updated: String(r.updated ?? "") })
  }
  return out
}

/**
 * Related hits by content, or `undefined` when the search could not answer (the caller falls back). An answer with no
 * session is `[]`, not undefined: the search worked and found nothing.
 */
export async function contentRelated(deps: ContentDeps, topic: string | undefined): Promise<RelatedHit[] | undefined> {
  const query = contentQuery(topic)
  if (!query) return undefined
  try {
    const answer = await Promise.race([
      deps.search({ query, scope: "all", limit: deps.maxResults * 3 + 3 }, deps.timeoutMs ?? CONTENT_TIMEOUT_MS),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("content search timed out")), (deps.timeoutMs ?? CONTENT_TIMEOUT_MS) + 200).unref?.()),
    ])
    const hits: RelatedHit[] = []
    for (const found of sessionsOf(answer)) {
      if (found.sessionID === deps.selfRoot) continue
      if (await deps.isHelper(found.sessionID)) continue
      const at = Date.parse(found.updated)
      const last = Number.isFinite(at) ? at : 0
      hits.push({
        rootID: found.sessionID,
        ...(found.title ? { title: found.title } : {}),
        ...(found.directory ? { project: found.directory } : {}),
        lastActivityAt: last,
        active: deps.now - last <= deps.activeWindowMs,
        shared: [],
        titleSimilarity: 0,
        byContent: true,
      })
      if (hits.length >= deps.maxResults) break
    }
    return hits
  } catch {
    return undefined
  }
}

/** How long a root's content hits are reused while its topic stays the same. */
export const CONTENT_TTL_MS = 10 * 60_000
const CONTENT_MAX_ROOTS = 200

export interface ContentCache {
  /** The hits known now for this root and topic. Starts a search in the background when they are missing or old; never waits. */
  peek(rootID: string, topic: string | undefined, now: number): RelatedHit[] | undefined
  /** The same, waiting for a search that is needed (background work only). */
  get(rootID: string, topic: string | undefined, now: number): Promise<RelatedHit[] | undefined>
}

/**
 * Content hits per root. The related check runs on every tool permission, so it must not search (or wait) each time: one search
 * per root and topic every CONTENT_TTL_MS, a failed one included.
 */
export function createContentCache(search: (rootID: string, topic: string | undefined, now: number) => Promise<RelatedHit[] | undefined>, ttlMs: number = CONTENT_TTL_MS): ContentCache {
  const rows = new Map<string, { query: string; at: number; hits?: RelatedHit[]; running?: Promise<RelatedHit[] | undefined> }>()
  const load = (rootID: string, topic: string | undefined, now: number) => {
    const query = contentQuery(topic)
    const known = rows.get(rootID)
    if (known && known.query === query && (known.running || now - known.at < ttlMs)) return known
    const row: { query: string; at: number; hits?: RelatedHit[]; running?: Promise<RelatedHit[] | undefined> } = { query, at: now }
    // Moved to the end: the oldest root leaves when the map is full.
    rows.delete(rootID)
    rows.set(rootID, row)
    if (rows.size > CONTENT_MAX_ROOTS) rows.delete(rows.keys().next().value!)
    if (query) {
      row.running = search(rootID, topic, now)
        .catch(() => undefined)
        .then((hits) => {
          row.running = undefined
          return (row.hits = hits)
        })
    }
    return row
  }
  return {
    peek: (rootID, topic, now) => load(rootID, topic, now).hits,
    async get(rootID, topic, now) {
      const row = load(rootID, topic, now)
      return row.running ? await row.running : row.hits
    },
  }
}

/** Title-based hits first (they carry shared resources), then content hits not already there, up to `max`. */
export function mergeRelated(byTitle: readonly RelatedHit[], byContent: readonly RelatedHit[] | undefined, max: number): RelatedHit[] {
  if (!byContent || byContent.length === 0) return [...byTitle]
  const seen = new Set(byTitle.map((h) => h.rootID))
  const merged = [...byTitle, ...byContent.filter((h) => !seen.has(h.rootID))]
  merged.sort((a, b) => Number(b.active) - Number(a.active) || b.lastActivityAt - a.lastActivityAt)
  return merged.slice(0, Math.max(max, byTitle.length))
}
