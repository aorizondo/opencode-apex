/**
 * Who answered a permission request. One line per request the host published (`permission.asked`): the action, the
 * kind of session, whether the host marked it required, apex's own reason for leaving it at `ask` (when apex knows it),
 * how it ended and how long it took. Names and numbers only: never resources, messages, commands, paths, titles, session
 * or call ids.
 *
 * HOW A REQUEST ENDS, from the host's source (opencode v2.7.0, packages/core/src/permission.ts):
 *   - `permission.replied` with `once`, `always` or `reject` (`announce`). Besides a person's reply, the host also sends
 *     `reject` to the other pending requests of the same message when one is rejected, `always` to the pending requests a
 *     new "always" rule now allows, and `reject` to every pending request when it shuts down. Those look like replies here.
 *   - With no event at all: when the tool call that waited stops (`stop`, run by `assert`'s `ensuring`), the request is
 *     dropped silently. So `gone` is INFERRED: the call's own end (`session.tool.success` / `session.tool.failed` whose
 *     `id` is the request's `source.id`) or the end of the session's turn (`session.execution.succeeded` / `failed` /
 *     `interrupted`, `session.deleted`) closes the session's open tool requests as `gone`, because apex saw no reply.
 *   - A Code Mode script in the background keeps asking under its `execute` call's id after that call returned
 *     (codemode/job.ts: the call ends with `metadata.jobID`; permission.ts `nested` shows its requests on that call). A
 *     success that carries `metadata.jobID` closes nothing, and that call's requests are not closed at the turn's end.
 *   - An inferred `gone` can still be wrong (the request was waiting after all): its id is kept a while (a tombstone), and
 *     a reply that arrives later writes a correcting line with the real end and `"replaces":"gone"`. The summary counts
 *     that request once, under its real end.
 *   - A request with no tool source (a standalone ask) is only closed by a reply; one still open after OPEN_TTL_MS is
 *     dropped without a line, and so is the oldest when more than OPEN_MAX are open.
 *
 * REASONS. `notePermissionReason` is called from the `permission.evaluate` hooks: synchronous, bounded, never throws, never
 * awaits. Notes queue per request key (core/grants-stats.ts `requestKey`), because the calls of one Code Mode program share
 * their parent's source id; `asked` takes the oldest. Within one evaluation (the same event object) a later note replaces
 * the earlier one, and `clearPermissionReason` drops it when the request ends up allowed or denied. For requests with no
 * tool source the key is session + action + resources, so the reason is best effort.
 *
 * Everything else runs on the bus events (core/grants.ts). Each ended request appends one line, through a promise chain
 * the event handler does not wait for; the file is trimmed to the newest MAX_LINES once it is TRIM_MARGIN over. A failed
 * write is swallowed.
 *
 * Storage: `<state>/permission-record.jsonl` (next to `apex-stats.json`).
 *
 * Run: bun test/permission-record.test.ts
 */

import { randomUUID } from "node:crypto"
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { stateDirectory } from "./server-endpoint.js"
import { requestKey } from "./grants-stats.js"

/** Why apex left a request at `ask`, as noted by the hook that did it. `none`: no note reached it. */
export type AskReason =
  | "safe-default"
  | "filtered-action"
  | "collision"
  | "breaker"
  | "muted"
  | "timeout"
  | "not-decisive"
  | "deferred"
  | "person-class"
  | "none"
export const ASK_REASONS: readonly AskReason[] = ["safe-default", "filtered-action", "collision", "breaker", "muted", "timeout", "not-decisive", "deferred", "person-class", "none"]
export type SessionKind = "root" | "child" | "helper" | "unknown"
export type RequestEnd = "once" | "always" | "reject" | "gone"
export const REQUEST_ENDS: readonly RequestEnd[] = ["once", "always", "reject", "gone"]

export interface RecordLine {
  /** When it was asked (epoch ms). */
  readonly at: number
  readonly action: string
  readonly kind: SessionKind
  readonly required: boolean
  readonly reason: AskReason
  readonly end: RequestEnd
  readonly ms: number
  /** A reply that arrived after the request was written as `gone`: this line replaces that one. */
  readonly replaces?: "gone"
  /** With `replaces`: the `ms` of the line it replaces, so the summary can take it back out. */
  readonly goneMs?: number
}

/** Lines kept in the file. */
export const MAX_LINES = 2000
/** Lines over MAX_LINES before the file is trimmed back (one rewrite every TRIM_MARGIN requests at most). */
export const TRIM_MARGIN = 200
/** Request keys with noted reasons, and notes per key: each capped, the oldest dropped. */
export const REASONS_MAX = 500
export const NOTES_PER_KEY = 16
/** Requests still open, ids closed as `gone`, calls that went to the background: each capped, the oldest dropped. */
export const OPEN_MAX = 500
export const GONE_MAX = 500
export const BACKGROUND_MAX = 500
/** A reason not matched by a published request within this time is forgotten. */
export const REASON_TTL_MS = 10 * 60_000
/** A request still open after this long is dropped without a line; a tombstone or a background call is forgotten. */
export const OPEN_TTL_MS = 24 * 60 * 60_000
/** "Fast" in the summary: under this, a `once` is a client answering by itself, not a person. */
export const FAST_MS = 1500
/** How long a line waits for the session's kind before it is written as `unknown`. */
export const KIND_WAIT_MS = 3000
/** What a tool name may look like in the file; anything else is written as OTHER_ACTION. */
const NAME = /^[\w.:-]{1,100}$/
export const OTHER_ACTION = "(other)"

export function recordFile(base: string = stateDirectory()): string {
  return join(base, "permission-record.jsonl")
}

const safeAction = (action: string): string => (NAME.test(action) ? action : OTHER_ACTION)

// ---------------------------------------------------------------------------
// Process state (the hooks and the bus can be different plugin instances of one process)
// ---------------------------------------------------------------------------

interface OpenRequest {
  /** When it was asked: the event's own time, for the milliseconds. */
  readonly at: number
  /** When this process saw it (its clock), for OPEN_TTL_MS. */
  readonly seen: number
  readonly action: string
  readonly sessionID: string
  /** The tool call that waits (`source.id`), when the request came from one. */
  readonly callID?: string
  readonly required: boolean
  readonly reason: AskReason
  kind: SessionKind
  /** Settles when the kind is known (or given up on): the line waits for it, the handler does not. */
  readonly ready: Promise<void>
}

/** A request written as `gone`: what a late reply needs to write its correcting line. */
interface Tombstone {
  readonly request: OpenRequest
  readonly goneMs: number
  readonly seen: number
}

interface Note {
  reason: AskReason
  at: number
}

interface RecordState {
  readonly reasons: Map<string, Note[]>
  readonly open: Map<string, OpenRequest>
  readonly gone: Map<string, Tombstone>
  /** `sessionID\ncallID` of calls that ended into a background job → when. */
  readonly background: Map<string, number>
  /** The note of each evaluation (the event object the hooks share): a later note replaces it, a clear drops it. */
  readonly byEvent: WeakMap<object, { key: string; note: Note }>
}

const STATE_CELL = Symbol.for("apex.permission-record.v2")

function state(): RecordState {
  const holder = globalThis as Record<symbol, RecordState | undefined>
  return (holder[STATE_CELL] ??= { reasons: new Map(), open: new Map(), gone: new Map(), background: new Map(), byEvent: new WeakMap() })
}

function capped<V>(map: Map<string, V>, max: number): void {
  while (map.size >= max) {
    const oldest = map.keys().next()
    if (oldest.done) break
    map.delete(oldest.value)
  }
}

type KeyedEvent = { readonly sessionID?: unknown; readonly source?: unknown; readonly action?: unknown; readonly resources?: readonly unknown[] }

function keyOf(event: KeyedEvent): string | undefined {
  if (typeof event.sessionID !== "string" || typeof event.action !== "string") return undefined
  const resources = (event.resources ?? []).filter((r): r is string => typeof r === "string")
  return requestKey(event.sessionID, event.source, event.action, resources)
}

/**
 * Notes why a hook left this request at `ask`. A later note in the same evaluation replaces the earlier one (the advisor
 * runs last); notes of different evaluations with the same key queue. Synchronous, bounded, never throws.
 */
export function notePermissionReason(event: KeyedEvent, reason: AskReason, now: number = Date.now()): void {
  try {
    const s = state()
    const own = typeof event === "object" && event !== null ? s.byEvent.get(event) : undefined
    if (own && s.reasons.get(own.key)?.includes(own.note)) {
      own.note.reason = reason
      own.note.at = now
      return
    }
    const key = keyOf(event)
    if (key === undefined) return
    let queue = s.reasons.get(key)
    if (!queue) {
      capped(s.reasons, REASONS_MAX)
      queue = []
      s.reasons.set(key, queue)
    }
    const note: Note = { reason, at: now }
    queue.push(note)
    if (queue.length > NOTES_PER_KEY) queue.splice(0, queue.length - NOTES_PER_KEY)
    if (typeof event === "object" && event !== null) s.byEvent.set(event, { key, note })
  } catch {
    // Never on the permission path.
  }
}

/**
 * Drops the note this evaluation left, for a request that ends up allowed or denied (it is never published). Only the
 * event object's own note: a note of another evaluation with the same key is kept. Synchronous, never throws.
 */
export function clearPermissionReason(event: KeyedEvent): void {
  try {
    const s = state()
    if (typeof event !== "object" || event === null) return
    const own = s.byEvent.get(event)
    if (!own) return
    s.byEvent.delete(event)
    const queue = s.reasons.get(own.key)
    if (!queue) return
    const at = queue.indexOf(own.note)
    if (at >= 0) queue.splice(at, 1)
    if (queue.length === 0) s.reasons.delete(own.key)
  } catch {
    // Never on the permission path.
  }
}

function takeReason(key: string, now: number): AskReason {
  const reasons = state().reasons
  const queue = reasons.get(key)
  if (!queue) return "none"
  let found: AskReason = "none"
  while (queue.length > 0) {
    const note = queue.shift() as Note
    if (now - note.at < REASON_TTL_MS) {
      found = note.reason
      break
    }
  }
  if (queue.length === 0) reasons.delete(key)
  return found
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

/** Appends one line to the file. Injectable in tests. */
export type RecordWriter = (file: string, line: string) => Promise<void>

/** Lines this process believes the file holds (read once per file, then counted). */
const lineCounts = new Map<string, number>()

async function countLines(file: string): Promise<number> {
  try {
    return (await readFile(file, "utf8")).split("\n").filter((line) => line.length > 0).length
  } catch {
    return 0
  }
}

/** Keeps the newest MAX_LINES, through a tmp file with a random suffix and a rename. */
async function trim(file: string): Promise<void> {
  const kept = (await readFile(file, "utf8")).split("\n").filter((line) => line.length > 0).slice(-MAX_LINES)
  const tmp = `${file}.${randomUUID()}.tmp`
  await writeFile(tmp, `${kept.join("\n")}\n`, { mode: 0o600 })
  await rename(tmp, file)
  lineCounts.set(file, kept.length)
}

/**
 * Appends one line (O_APPEND, one write: lines of two writers do not tear). The file is created with mode 0600. Once this
 * process counts more than MAX_LINES + TRIM_MARGIN lines, it trims. Another process's appends are counted at its next
 * read; one that lands between a trim's read and its rename is lost (a diagnostic, not a ledger).
 */
export const appendRecordLine: RecordWriter = async (file, line) => {
  await mkdir(dirname(file), { recursive: true })
  const before = lineCounts.get(file) ?? (await countLines(file))
  await appendFile(file, `${line}\n`, { mode: 0o600 })
  const after = before + 1
  lineCounts.set(file, after)
  if (after > MAX_LINES + TRIM_MARGIN) await trim(file)
}

let chain: Promise<void> = Promise.resolve()

/** Writes a line once `ready` settles, one at a time, in order. Never throws, never blocks the caller. */
function enqueue(ready: Promise<void>, line: () => string, file: string, writer: RecordWriter): void {
  chain = chain
    .then(() => ready)
    .then(() => writer(file, line()))
    .catch(() => {
      // A failed write is swallowed: the record is a diagnostic, not a ledger.
    })
}

/** Resolves when the queued writes are done (tests, shutdown). */
export function recordWritten(): Promise<void> {
  return chain
}

// ---------------------------------------------------------------------------
// Bus events
// ---------------------------------------------------------------------------

export interface RecordOptions {
  readonly file: string
  /** Kind of the session: resolved off the event handler; a failure, or no answer in `kindWaitMs`, gives `unknown`. */
  readonly kindOf: (sessionID: string) => Promise<SessionKind>
  readonly writer?: RecordWriter
  /** Default KIND_WAIT_MS. */
  readonly kindWaitMs?: number
}

/** The envelope's creation time when it has one (the same for every instance), else now. */
function eventTime(event: { created?: unknown }, now: number): number {
  return typeof event.created === "number" && Number.isFinite(event.created) ? event.created : now
}

function lineOf(request: OpenRequest, end: RequestEnd, at: number, correcting?: number): string {
  const value: RecordLine = {
    at: request.at,
    action: safeAction(request.action),
    kind: request.kind,
    required: request.required,
    reason: request.reason,
    end,
    ms: Math.max(0, Math.round(at - request.at)),
    ...(correcting === undefined ? {} : { replaces: "gone" as const, goneMs: correcting }),
  }
  return JSON.stringify(value)
}

function close(id: string, request: OpenRequest, end: RequestEnd, at: number, now: number, options: RecordOptions): void {
  const s = state()
  s.open.delete(id)
  if (end === "gone") {
    s.gone.delete(id)
    capped(s.gone, GONE_MAX)
    s.gone.set(id, { request, goneMs: Math.max(0, Math.round(at - request.at)), seen: now })
  }
  enqueue(request.ready, () => lineOf(request, end, at), options.file, options.writer ?? appendRecordLine)
}

/** The session's kind, never rejecting and never waiting more than `kindWaitMs`. */
function resolveKind(options: RecordOptions, sessionID: string): Promise<SessionKind> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("unknown"), options.kindWaitMs ?? KIND_WAIT_MS)
    timer.unref?.()
    Promise.resolve()
      .then(() => options.kindOf(sessionID))
      .then(
        (kind) => resolve(kind),
        () => resolve("unknown"),
      )
      .finally(() => clearTimeout(timer))
  })
}

/** Drops what is older than OPEN_TTL_MS: open requests (without a line), tombstones, background calls. */
function sweep(now: number): void {
  const s = state()
  for (const [id, request] of s.open) {
    if (now - request.seen < OPEN_TTL_MS) break
    s.open.delete(id)
  }
  for (const [id, stone] of s.gone) {
    if (now - stone.seen < OPEN_TTL_MS) break
    s.gone.delete(id)
  }
  for (const [call, at] of s.background) {
    if (now - at < OPEN_TTL_MS) break
    s.background.delete(call)
  }
}

const callKey = (sessionID: string, callID: string): string => `${sessionID}\n${callID}`

/**
 * Handles one bus event: `permission.asked` opens an entry, `permission.replied` closes it with the reply (or corrects an
 * inferred `gone`), a tool call's end or a session's end closes its open tool requests as `gone`. The caller claims
 * `asked` for one instance; the rest is idempotent. Never throws; returns at once (the kind and the write run on their own).
 */
export function recordPermissionEvent(
  event: { type: string; data?: unknown; created?: unknown },
  options: RecordOptions,
  now: number = Date.now(),
): void {
  try {
    const data = (event.data ?? {}) as Record<string, unknown>
    const at = eventTime(event, now)
    const s = state()
    const open = s.open
    sweep(now)
    if (event.type === "permission.asked") {
      const id = typeof data.id === "string" ? data.id : ""
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
      const action = typeof data.action === "string" ? data.action : ""
      if (!id || !sessionID || !action || open.has(id)) return
      const resources = Array.isArray(data.resources) ? data.resources.filter((r): r is string => typeof r === "string") : []
      const source = data.source as { type?: unknown; id?: unknown } | null | undefined
      const callID = source?.type === "tool" && typeof source.id === "string" ? source.id : undefined
      let request: OpenRequest | undefined
      const ready = resolveKind(options, sessionID).then((kind) => {
        if (request) request.kind = kind
      })
      request = {
        at,
        seen: now,
        action,
        sessionID,
        ...(callID ? { callID } : {}),
        required: (data.metadata as { required?: unknown } | undefined)?.required === true,
        reason: takeReason(requestKey(sessionID, data.source, action, resources), now),
        kind: "unknown",
        ready,
      }
      capped(open, OPEN_MAX)
      open.set(id, request)
      return
    }
    if (event.type === "permission.replied") {
      const id = typeof data.requestID === "string" ? data.requestID : ""
      const reply = data.reply
      if (reply !== "once" && reply !== "always" && reply !== "reject") return
      const request = open.get(id)
      if (request) {
        close(id, request, reply, at, now, options)
        return
      }
      // A reply to a request apex had written as `gone`: the inference was wrong, a correcting line replaces it.
      const stone = s.gone.get(id)
      if (!stone) return
      s.gone.delete(id)
      enqueue(stone.request.ready, () => lineOf(stone.request, reply, at, stone.goneMs), options.file, options.writer ?? appendRecordLine)
      return
    }
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
    if (!sessionID) return
    if (event.type === "session.tool.success" || event.type === "session.tool.failed") {
      const callID = typeof data.id === "string" ? data.id : ""
      if (!callID) return
      // The call returned a background job (Code Mode `background`, or moved there): its script keeps asking under this id.
      const jobID = (data.metadata as { jobID?: unknown } | null | undefined)?.jobID
      if (event.type === "session.tool.success" && typeof jobID === "string" && jobID) {
        const call = callKey(sessionID, callID)
        s.background.delete(call)
        capped(s.background, BACKGROUND_MAX)
        s.background.set(call, now)
        return
      }
      for (const [id, request] of [...open]) if (request.sessionID === sessionID && request.callID === callID) close(id, request, "gone", at, now, options)
      return
    }
    if (RECORD_END_TYPES.includes(event.type)) {
      for (const [id, request] of [...open]) {
        if (request.sessionID !== sessionID || request.callID === undefined) continue
        if (event.type !== "session.deleted" && s.background.has(callKey(sessionID, request.callID))) continue
        close(id, request, "gone", at, now, options)
      }
    }
  } catch {
    // A diagnostic: never breaks the bus handler.
  }
}

/** The session's execution ended or the session was deleted: its tools no longer wait. */
const RECORD_END_TYPES: readonly string[] = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"]

/** Every bus event the record reads. */
export const RECORD_EVENT_TYPES: readonly string[] = ["permission.asked", "permission.replied", "session.tool.success", "session.tool.failed", ...RECORD_END_TYPES]

/** Sizes of the process maps, for tests. */
export function recordSizes(): { open: number; reasons: number; notes: number; gone: number; background: number } {
  const s = state()
  let notes = 0
  for (const queue of s.reasons.values()) notes += queue.length
  return { open: s.open.size, reasons: s.reasons.size, notes, gone: s.gone.size, background: s.background.size }
}

/** Forgets the process state (tests). */
export function resetRecord(): void {
  const s = state()
  s.open.clear()
  s.reasons.clear()
  s.gone.clear()
  s.background.clear()
  lineCounts.clear()
}

// ---------------------------------------------------------------------------
// Summary for apex_stats
// ---------------------------------------------------------------------------

/** A code read from the file that is not one of ours. */
export type Other = "other"

export interface RecordSummary {
  /** Requests: lines in the file, a correcting line and the line it replaces counted once. */
  readonly requests: number
  readonly ends: Record<RequestEnd | Other, number>
  /** Ended (any way) in under FAST_MS, and how many of them were `once`. */
  readonly fast: number
  readonly fastOnce: number
  /** The actions with most fast endings, most first (at most 5). */
  readonly fastActions: { action: string; count: number }[]
  readonly reasons: Record<AskReason | Other, number>
  /** Inferred `gone` lines a later reply corrected. */
  readonly corrected: number
}

/** A line as read back: `end` and `reason` are known codes or `other`, `action` a name or OTHER_ACTION. */
export interface ReadLine {
  readonly action: string
  readonly end: RequestEnd | Other
  readonly reason: AskReason | Other
  readonly ms: number
  readonly replaces?: "gone"
  readonly goneMs?: number
}

/** Parses the file's lines; a line without a number `ms` is skipped, unknown codes become `other`. */
export function parseRecord(text: string): ReadLine[] {
  const out: ReadLine[] = []
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue
    try {
      const line = JSON.parse(raw) as Record<string, unknown>
      if (typeof line !== "object" || line === null) continue
      if (typeof line.ms !== "number" || !Number.isFinite(line.ms)) continue
      const end = REQUEST_ENDS.find((code) => code === line.end) ?? "other"
      const reason = ASK_REASONS.find((code) => code === line.reason) ?? "other"
      const action = typeof line.action === "string" && NAME.test(line.action) ? line.action : OTHER_ACTION
      const correcting = line.replaces === "gone" && typeof line.goneMs === "number" && Number.isFinite(line.goneMs)
      out.push({ action, end, reason, ms: line.ms, ...(correcting ? { replaces: "gone" as const, goneMs: line.goneMs as number } : {}) })
    } catch {
      // Not a line of ours.
    }
  }
  return out
}

export function summarizeRecord(lines: readonly ReadLine[]): RecordSummary {
  const ends: Record<RequestEnd | Other, number> = { once: 0, always: 0, reject: 0, gone: 0, other: 0 }
  const reasons: Record<AskReason | Other, number> = { "safe-default": 0, "filtered-action": 0, collision: 0, breaker: 0, muted: 0, timeout: 0, "not-decisive": 0, deferred: 0, "person-class": 0, none: 0, other: 0 }
  const fastBy = new Map<string, number>()
  let fast = 0
  let fastOnce = 0
  let requests = 0
  let corrected = 0
  const addFast = (action: string, delta: number) => {
    const next = (fastBy.get(action) ?? 0) + delta
    if (next > 0) fastBy.set(action, next)
    else fastBy.delete(action)
  }
  for (const line of lines) {
    ends[line.end] += 1
    if (line.replaces === "gone") {
      // Take the inferred `gone` back out (if it was trimmed away already, the counts stop at zero).
      corrected += 1
      if (ends.gone > 0) {
        ends.gone -= 1
        if (line.goneMs !== undefined && line.goneMs < FAST_MS && fast > 0) {
          fast -= 1
          addFast(line.action, -1)
        }
      } else requests += 1
    } else {
      requests += 1
      reasons[line.reason] += 1
    }
    if (line.ms < FAST_MS) {
      fast += 1
      if (line.end === "once") fastOnce += 1
      addFast(line.action, 1)
    }
  }
  const fastActions = [...fastBy]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([action, count]) => ({ action, count }))
  return { requests, ends, fast, fastOnce, fastActions, reasons, corrected }
}

/** The rendered lines of `apex_stats` (English, like the other labels there); none while the file is empty. */
export function renderRecord(summary: RecordSummary): string[] {
  if (summary.requests === 0) return []
  const e = summary.ends
  const other = e.other > 0 ? `, other=${e.other}` : ""
  const lines = [`Permissions: requests shown, by how they ended: once=${e.once}, always=${e.always}, reject=${e.reject}, gone (inferred)=${e.gone}${other}`]
  if (summary.fast > 0) {
    const top = summary.fastActions.map((item) => `${item.action}=${item.count}`).join(", ")
    lines.push(`Permissions: ended in under ${FAST_MS / 1000} s: ${summary.fast} (once=${summary.fastOnce}); top: ${top}`)
  }
  return lines
}

/** Reads and summarises the file; an empty summary when it is missing or unreadable. */
export async function readRecordSummary(file: string = recordFile()): Promise<RecordSummary> {
  try {
    return summarizeRecord(parseRecord(await readFile(file, "utf8")))
  } catch {
    return summarizeRecord([])
  }
}