/**
 * Incremental context redaction (2.4.14, `redact.source.enabled` + `redact.source.incremental`).
 *
 * The `context` hook gets the whole history on every step. 2.4.1 made that cheap with a cache of scanned texts in
 * memory, but the cache is lost on restart and on every change of the pattern set, holds at most 16 MB of text, and each
 * step still hashes the whole history to look it up. This keeps a per-session WATERMARK instead (plugin storage
 * `apex:redact:wm:<sessionID>`, ids and fingerprints only, never text or a secret):
 *
 *   { sig, mark, digest, known, dirty }
 *     sig    the generic detector set (bundles, patterns, confidence, allowlist, marker form): a change resets the session
 *     mark   id of the last message group that was scanned and is settled (the last 2 groups are always scanned again)
 *     digest ids and sizes of the groups up to the mark: after a restart the mark counts only if they are the same ones
 *     known  fingerprints (HMAC) of the exact .kdbx values the settled history was checked against
 *     dirty  ids of settled groups that DO hold a secret (history stored before source redaction, or text no hook can
 *            clean): they are redacted on every step, the clean ones are not touched
 *
 * A "group" is a message with an id plus the id-less messages that follow it (a tool result belongs to its assistant
 * message). A group is settled only if its id is <= mark, its id is not below the highest id seen so far in this request
 * (a queued message promoted late keeps an old id: it is scanned), and it was in the previous request with the same size
 * (undoing a compaction brings back old groups nobody vouches for now: they are scanned). Everything else is scanned in full: generic detectors and exact values (core/redact.ts), on NEW text only.
 *
 * Never sends unscanned text because of the watermark:
 *  - a session with no mark is protected by the existing path (the whole history through the engine, as in 2.4.13),
 *    while one full pass runs in the background, in time slices that give the event loop back (default 8 ms);
 *  - a new exact secret runs ONE pass over the settled groups with only that secret (a single combined matcher) before the
 *    step goes on; a changed generic set drops the mark and goes back to the full pass;
 *  - a revert, a compaction or a fork changes which groups are present: the mark is recomputed from the groups that are
 *    there, so it moves back by itself and nothing past it is trusted.
 * After a restart the persisted mark is trusted only if the digest of the groups up to it matches; else the full pass runs again.
 */

import { createHash, createHmac } from "node:crypto"
import type { PatternDefinition } from "./patterns.js"
import type { RedactEngine } from "./redact.js"

/** The newest groups are always scanned again: the last assistant message and what answers it can still be growing. */
const TAIL_KEEP = 2
const DEFAULT_SLICE_MS = 8
const MAX_DEPTH = 32
/** The watermark of a session is written at most this often. */
const SAVE_EVERY_MS = 2000

export interface Persisted {
  readonly v: 1
  readonly sig: string
  readonly mark: string | null
  readonly digest: string
  readonly known: string[]
  readonly dirty: string[]
}

export interface WatermarkStore {
  readonly load: (sessionID: string) => Promise<Persisted | undefined>
  readonly save: (sessionID: string, state: Persisted) => void
}

export interface IncrementalOptions {
  readonly engine: RedactEngine
  /** The exact .kdbx / revealed / retired values (core/cred.ts activeCredPatterns). */
  readonly exactPatterns: () => readonly PatternDefinition[]
  /** Identifies the generic detector set and the marker form; any change resets every session's mark. */
  readonly genericSignature: string
  readonly key: Buffer
  readonly store: WatermarkStore
  readonly sliceMs?: number
  /** Shortest time between two writes of one session's watermark (default 2000). */
  readonly saveEveryMs?: number
  readonly now?: () => number
  /** Gives the event loop back (default: setImmediate). */
  readonly yieldLoop?: () => Promise<void>
  readonly log?: (text: string) => void
}

interface Group {
  readonly id: string | null
  readonly from: number
  readonly to: number
}

interface SessionState {
  loaded: boolean
  complete: boolean
  mark: string | null
  known: Set<string>
  dirty: Set<string>
  /** Sizes of the groups of the last request: a settled group must be here, unchanged. */
  sizes: Map<string, number>
  /** `digestOf` the groups up to the mark. After a restart it is checked against the first request. */
  digest: string
  /** Loaded from storage and not yet checked against a request. */
  unverified: boolean
  sig: string
  pass: Promise<void> | null
  saved: string
  /** When the state was last written, and the write waiting for the throttle. */
  savedAt: number
  timer: ReturnType<typeof setTimeout> | null
}

type Message = Record<string, unknown>

export interface StepResult {
  readonly messages: unknown[]
  /** For tests and the log: how the step went. */
  readonly mode: "full" | "incremental"
  readonly scanned: number
  readonly settled: number
}

export interface IncrementalRedactor {
  /** Redacts `messages` for one request. Resolves at once (a microtask) unless a new exact secret needs its pass. */
  readonly step: (sessionID: string, messages: readonly unknown[]) => Promise<StepResult>
  /** Resolves when the background pass of the session (if any) has finished. */
  readonly settled: (sessionID: string) => Promise<void>
  readonly stateOf: (sessionID: string) => { complete: boolean; mark: string | null; dirty: string[]; known: number } | undefined
  readonly forget: (sessionID: string) => void
}

const defaultYield = () => new Promise<void>((resolve) => setImmediate(resolve))

/** Sum of the string lengths in a value: O(nodes), never O(bytes). Binary data and special objects count as 0. */
export function sizeOf(value: unknown, depth = 0): number {
  if (typeof value === "string") return value.length
  if (depth > MAX_DEPTH || value === null || typeof value !== "object") return 0
  if (Array.isArray(value)) {
    let total = value.length
    for (const item of value) total += sizeOf(item, depth + 1)
    return total
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return 0
  let total = 0
  for (const key in value as Record<string, unknown>) total += 1 + sizeOf((value as Record<string, unknown>)[key], depth + 1)
  return total
}

/** `sizeOf` of messages[from, to), without copying them. */
function sizeOfRange(messages: readonly unknown[], from: number, to: number): number {
  let total = 0
  for (let index = from; index < to; index++) total += sizeOf(messages[index])
  return total
}

/** Visits every string of a value. */
function forEachString(value: unknown, visit: (text: string) => void, depth = 0): void {
  if (typeof value === "string") return visit(value)
  if (depth > MAX_DEPTH || value === null || typeof value !== "object") return
  if (Array.isArray(value)) {
    for (const item of value) forEachString(item, visit, depth + 1)
    return
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return
  for (const key in value as Record<string, unknown>) forEachString((value as Record<string, unknown>)[key], visit, depth + 1)
}

/** Message groups: a message with an id and the id-less ones after it. Id-less messages before the first id are unkeyed. */
export function groupsOf(messages: readonly unknown[]): Group[] {
  const groups: Group[] = []
  let start = 0
  let id: string | null = null
  for (let index = 0; index < messages.length; index++) {
    const own = (messages[index] as Message | null)?.id
    if (typeof own === "string" && own !== "") {
      if (index > start || id !== null) groups.push({ id, from: start, to: index })
      id = own
      start = index
    }
  }
  if (messages.length > start) groups.push({ id, from: start, to: messages.length })
  return groups
}

/** Ids and sizes of the keyed groups up to `mark`, in order. */
function digestOf(groups: readonly Group[], mark: string | null, sizes: ReadonlyMap<string, number>): string {
  const hash = createHash("sha256")
  if (mark !== null) for (const group of groups) if (group.id !== null && group.id <= mark) hash.update(`${group.id}:${sizes.get(group.id)}\n`)
  return hash.digest("hex").slice(0, 32)
}

export function createIncrementalRedactor(options: IncrementalOptions): IncrementalRedactor {
  const { engine, store } = options
  const sliceMs = options.sliceMs ?? DEFAULT_SLICE_MS
  const now = options.now ?? (() => performance.now())
  const yieldLoop = options.yieldLoop ?? defaultYield
  const states = new Map<string, SessionState>()
  const fpMemo = new Map<string, string>()

  const fingerprint = (source: string): string => {
    let fp = fpMemo.get(source)
    if (fp === undefined) {
      fp = createHmac("sha256", options.key).update("wm\0").update(source).digest("hex").slice(0, 16)
      fpMemo.set(source, fp)
    }
    return fp
  }

  /** Exact patterns now, by fingerprint of their regex source (names change when an entry is added: they are not used). */
  const currentExact = (): Map<string, PatternDefinition> => {
    const out = new Map<string, PatternDefinition>()
    for (const pattern of options.exactPatterns()) out.set(fingerprint(pattern.regex.source), pattern)
    return out
  }

  const stateOf = (sessionID: string): SessionState => {
    let state = states.get(sessionID)
    if (!state) {
      state = { loaded: false, complete: false, mark: null, known: new Set(), dirty: new Set(), sizes: new Map(), digest: "", unverified: false, sig: options.genericSignature, pass: null, saved: "", savedAt: 0, timer: null }
      states.set(sessionID, state)
    }
    return state
  }

  /** Writes at most once per SAVE_EVERY_MS per session (the mark moves on every step); the last state always gets written. */
  const persist = (sessionID: string, state: SessionState): void => {
    const body: Persisted = { v: 1, sig: state.sig, mark: state.mark, digest: state.digest, known: [...state.known].sort(), dirty: [...state.dirty].sort() }
    const json = JSON.stringify(body)
    if (json === state.saved) return
    const write = () => {
      state.timer = null
      state.saved = json
      state.savedAt = Date.now()
      try {
        store.save(sessionID, body)
      } catch (error) {
        options.log?.(`[apex.redact] could not save the watermark of a session: ${String((error as Error)?.message ?? error)}`)
      }
    }
    if (state.timer) clearTimeout(state.timer)
    const wait = state.savedAt + (options.saveEveryMs ?? SAVE_EVERY_MS) - Date.now()
    if (wait <= 0) return write()
    state.timer = setTimeout(write, wait)
    state.timer.unref?.()
  }

  const load = async (sessionID: string, state: SessionState): Promise<void> => {
    if (state.loaded) return
    state.loaded = true
    let saved: Persisted | undefined
    try {
      saved = await store.load(sessionID)
    } catch {
      saved = undefined
    }
    if (!saved || saved.v !== 1 || saved.sig !== options.genericSignature || typeof saved.mark !== "string" || typeof saved.digest !== "string" || !Array.isArray(saved.known) || !Array.isArray(saved.dirty)) return
    state.complete = true
    state.sig = saved.sig
    state.mark = saved.mark
    state.digest = saved.digest
    state.unverified = true
    state.known = new Set(saved.known.filter((item) => typeof item === "string"))
    state.dirty = new Set(saved.dirty.filter((item) => typeof item === "string"))
    state.saved = JSON.stringify(saved)
  }

  /** Redacts one group's messages; returns the (possibly new) messages and whether anything changed. */
  const redactGroup = (messages: readonly unknown[], group: Group): { out: unknown[]; changed: boolean } => {
    const out: unknown[] = []
    let changed = false
    for (let index = group.from; index < group.to; index++) {
      const next = engine.redactValue(messages[index], "messages")
      if (next !== messages[index]) changed = true
      out.push(next)
    }
    return { out, changed }
  }

  /** The mark for a request: the keyed group TAIL_KEEP from the end, when the ids up to it never go down. */
  const markFor = (groups: readonly Group[]): string | null => {
    const keyed = groups.filter((group) => group.id !== null)
    const at = keyed.length - 1 - TAIL_KEEP
    return at >= 0 ? keyed[at]!.id : null
  }

  /** First full pass, in slices. Works on the messages of the first request it saw (the objects, not their redacted copies). */
  const firstPass = async (sessionID: string, state: SessionState, snapshot: readonly unknown[]): Promise<void> => {
    const groups = groupsOf(snapshot)
    const exact = currentExact()
    const dirty = new Set<string>()
    const sizes = new Map<string, number>()
    let sliceStart = now()
    for (const group of groups) {
      const { changed } = redactGroup(snapshot, group)
      if (group.id !== null) {
        if (changed) dirty.add(group.id)
        sizes.set(group.id, sizeOfRange(snapshot, group.from, group.to))
      }
      if (now() - sliceStart >= sliceMs) {
        await yieldLoop()
        sliceStart = now()
      }
    }
    // The session may have been reset (generic set changed) while the pass ran: then its result is stale.
    if (state.sig !== options.genericSignature) return
    state.dirty = dirty
    state.sizes = sizes
    state.known = new Set(exact.keys())
    state.mark = markFor(groups)
    state.digest = digestOf(groups, state.mark, sizes)
    state.unverified = false
    state.complete = state.mark !== null
    persist(sessionID, state)
  }

  /** One pass over the settled groups with ONLY the patterns that are new, as a single combined matcher. */
  const deltaPass = async (sessionID: string, state: SessionState, messages: readonly unknown[], groups: readonly Group[], fresh: PatternDefinition[]): Promise<void> => {
    const matcher = new RegExp(fresh.map((pattern) => `(?:${pattern.regex.source})`).join("|"))
    let sliceStart = now()
    let runningMax = ""
    for (const group of groups) {
      const id = group.id
      if (id !== null && state.mark !== null && id <= state.mark && id >= runningMax && !state.dirty.has(id)) {
        let hit = false
        for (let index = group.from; index < group.to && !hit; index++) {
          forEachString(messages[index], (text) => {
            if (!hit && matcher.test(text)) hit = true
          })
        }
        if (hit) state.dirty.add(id)
        if (now() - sliceStart >= sliceMs) {
          await yieldLoop()
          sliceStart = now()
        }
      }
      if (id !== null && id > runningMax) runningMax = id
    }
    for (const pattern of fresh) state.known.add(fingerprint(pattern.regex.source))
    persist(sessionID, state)
  }

  const fullPath = (messages: readonly unknown[]): StepResult => ({
    messages: engine.redactValue(messages, "messages") as unknown[],
    mode: "full",
    scanned: messages.length,
    settled: 0,
  })

  const step = async (sessionID: string, messages: readonly unknown[]): Promise<StepResult> => {
    const state = stateOf(sessionID)
    await load(sessionID, state)

    const groups = groupsOf(messages)
    let stale = state.sig !== options.genericSignature
    if (state.complete && state.unverified && !stale) {
      // First request after a restart: the mark stands only for the very groups it was made from.
      const sizes = new Map<string, number>()
      for (const group of groups) if (group.id !== null) sizes.set(group.id, sizeOfRange(messages, group.from, group.to))
      if (digestOf(groups, state.mark, sizes) === state.digest) {
        state.sizes = sizes
        // What came after the mark was not vouched for: it must not count as seen.
        for (const id of sizes.keys()) if (state.mark !== null && id > state.mark) sizes.delete(id)
        state.unverified = false
      } else stale = true
    }
    if (state.complete && stale) {
      state.complete = false
      state.mark = null
      state.dirty = new Set()
      state.known = new Set()
      state.sizes = new Map()
      state.unverified = false
      state.sig = options.genericSignature
    }

    if (!state.complete) {
      // No mark yet: the existing path protects this step, a background pass makes the mark.
      const result = fullPath(messages)
      if (!state.pass) {
        const snapshot = messages.slice()
        state.pass = firstPass(sessionID, state, snapshot)
          .catch((error) => options.log?.(`[apex.redact] the background pass of a session failed: ${String((error as Error)?.message ?? error)}`))
          .finally(() => {
            state.pass = null
          })
      }
      return result
    }

    // A new exact secret: one pass over the settled groups with only that secret, before anything is sent.
    const exact = currentExact()
    const fresh: PatternDefinition[] = []
    for (const [fp, pattern] of exact) if (!state.known.has(fp)) fresh.push(pattern)
    if (fresh.length > 0) await deltaPass(sessionID, state, messages, groups, fresh)

    const mark = state.mark
    const out: unknown[] = messages.slice()
    let runningMax = ""
    let scanned = 0
    let settled = 0
    const nextSizes = new Map<string, number>()
    const nextDirty = new Set<string>()
    for (const group of groups) {
      const id = group.id
      const size = id === null ? 0 : sizeOfRange(messages, group.from, group.to)
      const trusted = id !== null && mark !== null && id <= mark && id >= runningMax && state.sizes.get(id) === size
      if (id !== null && id > runningMax) runningMax = id
      if (trusted && !state.dirty.has(id!)) {
        settled += group.to - group.from
        nextSizes.set(id!, size)
        continue
      }
      // Dirty settled groups and every group that is not settled go through the engine, as new text.
      const { out: redacted, changed } = redactGroup(messages, group)
      scanned += group.to - group.from
      for (let index = 0; index < redacted.length; index++) out[group.from + index] = redacted[index]
      if (id !== null) {
        if (changed) nextDirty.add(id)
        nextSizes.set(id, size)
      }
    }

    // Settle what is there now. Groups that left (a revert, a compaction) drop out of the sets here.
    state.mark = markFor(groups)
    state.dirty = nextDirty
    state.sizes = nextSizes
    state.digest = digestOf(groups, state.mark, nextSizes)
    if (state.mark === null) state.complete = false
    persist(sessionID, state)
    return { messages: out, mode: "incremental", scanned, settled }
  }

  return {
    step,
    settled: async (sessionID) => {
      await states.get(sessionID)?.pass
    },
    stateOf: (sessionID) => {
      const state = states.get(sessionID)
      return state ? { complete: state.complete, mark: state.mark, dirty: [...state.dirty], known: state.known.size } : undefined
    },
    forget: (sessionID) => {
      const state = states.get(sessionID)
      if (state?.timer) clearTimeout(state.timer)
      states.delete(sessionID)
    },
  }
}
