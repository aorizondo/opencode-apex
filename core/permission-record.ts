/**
 * Who answered a permission request. One line per request the host published (`permission.asked`): the action, the
 * kind of session, whether the host marked it required, apex's own reason for leaving it at `ask` (when apex knows it),
 * how it ended and how long it took. Names and numbers only: never resources, messages, commands, paths or titles.
 *
 * HOW A REQUEST ENDS, from the host's source (opencode v2.7.0, packages/core/src/permission.ts):
 *   - `permission.replied` with `once`, `always` or `reject` (`announce`). Besides a person's reply, the host also sends
 *     `reject` to the other pending requests of the same message when one is rejected, `always` to the pending requests a
 *     new "always" rule now allows, and `reject` to every pending request when it shuts down. Those look like replies here.
 *   - With no event at all: when the tool call that waited stops (`stop`, run by `assert`'s `ensuring`), the request is
 *     dropped silently. So `gone` is inferred: the call's own end (`session.tool.success` / `session.tool.failed` whose `id`
 *     is the request's `source.id`) or the end of the session's execution (`session.execution.succeeded` / `failed` /
 *     `interrupted`, `session.deleted`) closes the session's open tool requests as `gone`. A request with no tool source
 *     (a standalone ask) is only closed by a reply; one still open after OPEN_TTL_MS is dropped without a line.
 *
 * WHERE IT RUNS. `notePermissionReason` is called from the `permission.evaluate` hooks: one synchronous write to a bounded
 * process map, never throws, never awaits. Everything else runs on the bus events (core/grants.ts), and the file is
 * written by a promise chain the event handler does not wait for. A failed write is swallowed.
 *
 * Storage: `<state>/permission-record.jsonl` (next to `apex-stats.json`), at most MAX_LINES lines, oldest dropped.
 *
 * Run: bun test/permission-record.test.ts
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { stateDirectory } from "./server-endpoint.js"
import { requestKey } from "./grants-stats.js"

/** Why apex left a request at `ask`, as noted by the hook that did it. `none`: apex had no opinion. */
export type AskReason =
  | "safe-default"
  | "filtered-action"
  | "collision"
  | "breaker"
  | "muted"
  | "timeout"
  | "not-decisive"
  | "none"
export type SessionKind = "root" | "child" | "helper" | "unknown"
export type RequestEnd = "once" | "always" | "reject" | "gone"

export interface RecordLine {
  /** When it was asked (epoch ms). */
  readonly at: number
  readonly action: string
  readonly kind: SessionKind
  readonly required: boolean
  readonly reason: AskReason
  readonly end: RequestEnd
  readonly ms: number
}

/** Lines kept in the file. */
export const MAX_LINES = 2000
/** Reasons noted in hooks and requests still open: each map is capped, the oldest dropped. */
export const REASONS_MAX = 500
export const OPEN_MAX = 500
/** A reason not matched by a published request within this time is forgotten. */
export const REASON_TTL_MS = 10 * 60_000
/** A request still open after this long (a standalone ask nobody answered) is dropped without a line. */
export const OPEN_TTL_MS = 24 * 60 * 60_000
/** "Fast" in the summary: under this, a `once` is a client answering by itself, not a person. */
export const FAST_MS = 1500

export function recordFile(base: string = stateDirectory()): string {
  return join(base, "permission-record.jsonl")
}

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

interface RecordState {
  readonly reasons: Map<string, { reason: AskReason; at: number }>
  readonly open: Map<string, OpenRequest>
}

const STATE_CELL = Symbol.for("apex.permission-record.v1")

function state(): RecordState {
  const holder = globalThis as Record<symbol, RecordState | undefined>
  return (holder[STATE_CELL] ??= { reasons: new Map(), open: new Map() })
}

function capped<V>(map: Map<string, V>, max: number): void {
  while (map.size >= max) {
    const oldest = map.keys().next()
    if (oldest.done) break
    map.delete(oldest.value)
  }
}

/**
 * Notes why a hook left this request at `ask`. A later note for the same request replaces an earlier one (the advisor
 * runs last). Synchronous, bounded, never throws.
 */
export function notePermissionReason(
  event: { readonly sessionID?: unknown; readonly source?: unknown; readonly action?: unknown; readonly resources?: readonly unknown[] },
  reason: AskReason,
  now: number = Date.now(),
): void {
  try {
    if (typeof event.sessionID !== "string" || typeof event.action !== "string") return
    const resources = (event.resources ?? []).filter((r): r is string => typeof r === "string")
    const key = requestKey(event.sessionID, event.source, event.action, resources)
    const reasons = state().reasons
    reasons.delete(key)
    capped(reasons, REASONS_MAX)
    reasons.set(key, { reason, at: now })
  } catch {
    // Never on the permission path.
  }
}

function takeReason(key: string, now: number): AskReason {
  const reasons = state().reasons
  const noted = reasons.get(key)
  reasons.delete(key)
  return noted && now - noted.at < REASON_TTL_MS ? noted.reason : "none"
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

/** Appends lines to the file, keeping the last MAX_LINES. Injectable in tests. */
export type RecordWriter = (file: string, lines: readonly string[]) => Promise<void>

export const writeRecordLines: RecordWriter = async (file, lines) => {
  let old: string[] = []
  try {
    old = (await readFile(file, "utf8")).split("\n").filter((line) => line.length > 0)
  } catch {
    // No file yet.
  }
  const kept = [...old, ...lines].slice(-MAX_LINES)
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${kept.join("\n")}\n`, { mode: 0o600 })
  await rename(tmp, file)
}

const queued: string[] = []
let chain: Promise<void> = Promise.resolve()

/**
 * Queues a line once `ready` settles; one write at a time, each takes everything queued. Never throws, never blocks the
 * caller.
 */
function enqueue(ready: Promise<void>, line: () => string, file: string, writer: RecordWriter): void {
  chain = chain
    .then(() => ready)
    .then(async () => {
      queued.push(line())
      if (queued.length > MAX_LINES) queued.splice(0, queued.length - MAX_LINES)
      const batch = queued.splice(0, queued.length)
      await writer(file, batch)
    })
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
  /** Kind of the session: resolved off the event handler; a failure gives `unknown`. */
  readonly kindOf: (sessionID: string) => Promise<SessionKind>
  readonly writer?: RecordWriter
}

/** The envelope's creation time when it has one (the same for every instance), else now. */
function eventTime(event: { created?: unknown }, now: number): number {
  return typeof event.created === "number" && Number.isFinite(event.created) ? event.created : now
}

function close(id: string, request: OpenRequest, end: RequestEnd, at: number, options: RecordOptions): void {
  state().open.delete(id)
  const line = (): string => {
    const value: RecordLine = {
      at: request.at,
      action: request.action,
      kind: request.kind,
      required: request.required,
      reason: request.reason,
      end,
      ms: Math.max(0, Math.round(at - request.at)),
    }
    return JSON.stringify(value)
  }
  enqueue(request.ready, line, options.file, options.writer ?? writeRecordLines)
}

/** How long a line waits for the session's kind before it is written as `unknown`. */
const KIND_WAIT_MS = 3000

/** The session's kind, never rejecting and never waiting more than KIND_WAIT_MS. */
function resolveKind(options: RecordOptions, sessionID: string): Promise<SessionKind> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("unknown"), KIND_WAIT_MS)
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

/** Drops requests open for longer than OPEN_TTL_MS, without a line. */
function sweep(now: number): void {
  const open = state().open
  for (const [id, request] of open) {
    if (now - request.seen < OPEN_TTL_MS) break
    open.delete(id)
  }
}

/**
 * Handles one bus event: `permission.asked` opens an entry, `permission.replied` closes it with the reply, a tool call's
 * end or a session's end closes its open tool requests as `gone`. The caller claims the event for one instance.
 * Never throws; returns at once (the kind and the write run on their own).
 */
export function recordPermissionEvent(
  event: { type: string; data?: unknown; created?: unknown },
  options: RecordOptions,
  now: number = Date.now(),
): void {
  try {
    const data = (event.data ?? {}) as Record<string, unknown>
    const at = eventTime(event, now)
    const open = state().open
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
      const request = open.get(id)
      const reply = data.reply
      if (!request || (reply !== "once" && reply !== "always" && reply !== "reject")) return
      close(id, request, reply, at, options)
      return
    }
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
    if (!sessionID) return
    if (event.type === "session.tool.success" || event.type === "session.tool.failed") {
      const callID = typeof data.id === "string" ? data.id : ""
      if (!callID) return
      for (const [id, request] of [...open]) if (request.sessionID === sessionID && request.callID === callID) close(id, request, "gone", at, options)
      return
    }
    if (RECORD_END_TYPES.includes(event.type)) {
      for (const [id, request] of [...open]) if (request.sessionID === sessionID && request.callID !== undefined) close(id, request, "gone", at, options)
    }
  } catch {
    // A diagnostic: never breaks the bus handler.
  }
}

/** The session's execution ended or the session was deleted: its tools no longer wait. */
const RECORD_END_TYPES: readonly string[] = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"]

/** Every bus event the record reads. */
export const RECORD_EVENT_TYPES: readonly string[] = ["permission.asked", "permission.replied", "session.tool.success", "session.tool.failed", ...RECORD_END_TYPES]

/** Open requests and noted reasons, for tests. */
export function recordSizes(): { open: number; reasons: number } {
  const s = state()
  return { open: s.open.size, reasons: s.reasons.size }
}

/** Forgets the process state (tests). */
export function resetRecord(): void {
  const s = state()
  s.open.clear()
  s.reasons.clear()
  queued.length = 0
}

// ---------------------------------------------------------------------------
// Summary for apex_stats
// ---------------------------------------------------------------------------

export interface RecordSummary {
  /** Lines in the file. */
  readonly requests: number
  readonly ends: Record<RequestEnd, number>
  /** Ended (any way) in under FAST_MS, and how many of them were `once`. */
  readonly fast: number
  readonly fastOnce: number
  /** The actions with most fast endings, most first (at most 5). */
  readonly fastActions: { action: string; count: number }[]
  readonly reasons: Partial<Record<AskReason, number>>
}

const NAME = /^[\w.:*-]{1,100}$/

/** Parses the file's lines; a line that is not one of ours is skipped. */
export function parseRecord(text: string): RecordLine[] {
  const out: RecordLine[] = []
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue
    try {
      const line = JSON.parse(raw) as Partial<RecordLine>
      if (typeof line.action !== "string" || !NAME.test(line.action)) continue
      if (line.end !== "once" && line.end !== "always" && line.end !== "reject" && line.end !== "gone") continue
      if (typeof line.ms !== "number" || !Number.isFinite(line.ms)) continue
      out.push(line as RecordLine)
    } catch {
      // Not a line of ours.
    }
  }
  return out
}

export function summarizeRecord(lines: readonly RecordLine[]): RecordSummary {
  const ends: Record<RequestEnd, number> = { once: 0, always: 0, reject: 0, gone: 0 }
  const reasons: Partial<Record<AskReason, number>> = {}
  const fastBy = new Map<string, number>()
  let fast = 0
  let fastOnce = 0
  for (const line of lines) {
    ends[line.end] += 1
    if (typeof line.reason === "string") reasons[line.reason] = (reasons[line.reason] ?? 0) + 1
    if (line.ms < FAST_MS) {
      fast += 1
      if (line.end === "once") fastOnce += 1
      fastBy.set(line.action, (fastBy.get(line.action) ?? 0) + 1)
    }
  }
  const fastActions = [...fastBy]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([action, count]) => ({ action, count }))
  return { requests: lines.length, ends, fast, fastOnce, fastActions, reasons }
}

/** The rendered lines of `apex_stats` (English, like the other labels there); none while the file is empty. */
export function renderRecord(summary: RecordSummary): string[] {
  if (summary.requests === 0) return []
  const e = summary.ends
  const lines = [`Permissions: requests shown, by how they ended: once=${e.once}, always=${e.always}, reject=${e.reject}, gone=${e.gone}`]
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