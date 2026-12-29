/**
 * Live output of shell commands (2.4.11): the `shell.list` and `shell.read` methods of the `apex-ui` RPC.
 *
 * OpenCode already writes the combined stdout and stderr of every command to a file while it runs
 * (`<data>/opencode/shell/<project>/sh_<id>.out`, packages/core/src/shell.ts). This module lists the commands of a
 * session tree and reads that file from a byte offset, ready to show: no terminal escapes, no flood from a progress bar,
 * redacted, never cut in the middle of a character or of a secret.
 *
 * Where the commands come from: the `shell.created` / `shell.exited` / `shell.deleted` events (a push, so nothing polls
 * while nobody looks), seeded from `GET /api/shell` (what runs now, for commands that began before this plugin loaded).
 * The job list (`/api/experimental/job`) was tried and does not do: a foreground command is not a job. The tool events
 * name the command only after the model has called the tool; `shell.created` carries the session in `metadata.sessionID`,
 * the file and the pid from the first moment, and it covers the `!` commands a person types too.
 *
 * Paths: the file comes from OpenCode's own `Shell.Info` (never from the client), and is checked again on every read:
 * the name is OpenCode's output name, the folder is `<data>/opencode/shell/<project>` of THIS process's data directory,
 * the file is a regular file that is not a link and its real path stays inside the shell directory.
 *
 * Run: bun test/shell-live.test.ts
 */

import { constants } from "node:fs"
import { open, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, sep } from "node:path"
import { StringDecoder } from "node:string_decoder"

/** Bytes read from the file per call (the reply is smaller: escapes are stripped, rewritten lines collapse). */
export const READ_CAP = 64 * 1024
/** A first read (no offset) starts this far from the end of the file. */
export const TAIL_BYTES = 64 * 1024
/** A reader further behind than this jumps to the tail (a fast producer must not make the view crawl for ever). */
export const MAX_LAG = 256 * 1024
/** An unfinished line longer than this is released in pieces: holding it would stop the reader for ever. */
export const HOLD_MAX = 16 * 1024
/** What stays held when such a line is released: a secret that straddles the cut is still seen whole next time. */
export const HOLD_KEEP = 512
/** Commands that ended stay listed this long, and at most this many are kept per project. */
export const ENDED_KEEP_MS = 15 * 60_000
export const REGISTRY_CAP = 200
export const LIST_MAX = 40
const COMMAND_CHARS = 300

/** OpenCode's output file name (packages/core/src/shell/capture.ts OUTPUT_FILE_PATTERN). */
const OUTPUT_NAME = /^sh_[0-9a-f]{12}.*\.out$/

// ---------------------------------------------------------------------------
// Text: bytes → what a person reads
// ---------------------------------------------------------------------------

/** One line without terminal escapes. OSC and string escapes first (they hold arbitrary text), then CSI, then the rest. */
export function stripEscapes(text: string): string {
  const stripped = text
    .replace(/\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\x1b[PX^_][^\x1b\n]*(?:\x1b\\)?/g, "")
    .replace(/(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]?/g, "")
    .replace(/\x1b[ -/]*[0-~]?/g, "")
  // A backspace erases the character before it (an overstrike, as man pages print bold); one at the start of a line just goes.
  let out = stripped
  for (let guard = 0; guard < 64 && /[^\x08\n]\x08/.test(out); guard++) out = out.replace(/[^\x08\n]\x08/g, "")
  // Other control characters are not text. Tab and newline stay; carriage return is handled by the caller.
  return out.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/g, "")
}

/** The last state of a line a program rewrote with carriage returns: its last frame that is not empty. */
export function lastFrame(line: string): string {
  const frames = line.split("\r")
  for (let i = frames.length - 1; i >= 0; i--) if (frames[i]!.length > 0) return frames[i]!
  return ""
}

/** A block of complete lines as the person reads them (lines end with `\n`). */
export function renderLines(text: string): string {
  return stripEscapes(text.replace(/\r+\n/g, "\n"))
    .split("\n")
    .map(lastFrame)
    .join("\n")
}

/** The last index at which `bytes[0, index)` ends on a character boundary (an incomplete UTF-8 sequence is left out). */
export function utf8Boundary(bytes: Uint8Array, end: number): number {
  let i = Math.min(end, bytes.length)
  // Walk back over at most three continuation bytes to the lead byte of the last character.
  for (let back = 1; back <= 4 && i - back >= 0; back++) {
    const byte = bytes[i - back]!
    if ((byte & 0xc0) === 0x80) continue
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1
    return back >= need ? i : i - back
  }
  return i
}

const decode = (bytes: Uint8Array): string => new StringDecoder("utf8").write(Buffer.from(bytes))

export interface Window {
  /** Complete lines, rendered. Appended by the reader as they come. */
  text: string
  /** The line being written right now, when it has finished a frame with `\r` (a progress bar): its last state. */
  partial: string
  /** Bytes of the window that are delivered. The rest is read again next time. */
  consumed: number
}

/** How far back from the ideal cut a separator is looked for. */
const CUT_SEARCH = 8 * 1024

/**
 * Where to cut a line too long to hold: just after a separator, so the cut does not fall inside a secret (each piece is
 * redacted on its own). A comma or a semicolon first: a space may sit between a name and its value (`"password": "…"`).
 */
function longLineCut(buf: Buffer, from: number, ideal: number): number {
  const floor = Math.max(from, ideal - CUT_SEARCH)
  for (const separators of [[0x2c, 0x3b], [0x20, 0x09]]) {
    for (let i = ideal - 1; i >= floor; i--) if (separators.includes(buf[i]!)) return i + 1
  }
  return ideal
}

const BEGIN = Buffer.from("-----BEGIN ")
const END = Buffer.from("-----END ")

/**
 * What to deliver from one window of bytes. Only complete lines leave as `text`: the redactor sees a whole line, so a
 * secret cannot be split between two reads. The last unfinished line is held back (`consumed` stops before it) unless
 * the command is over (`final`) or the line is too long to hold. A block that opened with `-----BEGIN` and has not
 * closed is held back whole too, since the redactor masks a key block only when it sees both ends.
 */
export function renderWindow(window: Uint8Array, final: boolean): Window {
  const buf = Buffer.from(window.buffer, window.byteOffset, window.byteLength)
  const whole = final ? buf.length : utf8Boundary(buf, buf.length)
  // `lastIndexOf(x, -1)` searches from the END, so every search below runs on a subarray instead of a negative start.
  const lastNewline = buf.subarray(0, whole).lastIndexOf(0x0a)
  let completeEnd = final ? whole : lastNewline < 0 ? 0 : lastNewline + 1
  let partial = ""
  let consumed = completeEnd
  let heldBlock = false

  if (!final) {
    const lines = buf.subarray(0, completeEnd)
    const open = lines.lastIndexOf(BEGIN)
    if (open >= 0 && lines.indexOf(END, open) < 0) {
      const lineStart = lines.subarray(0, open).lastIndexOf(0x0a) + 1
      // Held also when it starts the window (the read after the one that held it does), so a key written slowly never
      // leaves in pieces. Past HOLD_MAX it is no key: it goes, or the reader would stop for ever.
      if (whole - lineStart <= HOLD_MAX) {
        completeEnd = lineStart
        consumed = lineStart
        heldBlock = true
      }
    }
    const rest = buf.subarray(completeEnd, whole)
    if (!heldBlock && rest.length > 0) {
      // A lone carriage return ends a frame, but the last byte may be the first half of `\r\n`: it waits for the next one.
      const lastReturn = rest.subarray(0, rest.length - 1).lastIndexOf(0x0d)
      if (lastReturn >= 0) {
        partial = lastFrame(stripEscapes(decode(rest.subarray(0, lastReturn))))
        consumed = completeEnd + lastReturn + 1
      } else if (rest.length > HOLD_MAX) {
        const cut = longLineCut(buf, completeEnd, utf8Boundary(buf, whole - HOLD_KEEP))
        completeEnd = cut
        consumed = cut
      }
    }
  }
  const text = renderLines(decode(buf.subarray(0, completeEnd)))
  return { text, partial, consumed }
}

// ---------------------------------------------------------------------------
// The file: where it may be, and a read from an offset
// ---------------------------------------------------------------------------

/** `<data>/opencode/shell` of this process: XDG_DATA_HOME or ~/.local/share, as OpenCode resolves it on every platform. */
export function shellDirectory(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const base = env.XDG_DATA_HOME && env.XDG_DATA_HOME.length > 0 ? env.XDG_DATA_HOME : join(home, ".local", "share")
  return join(base, "opencode", "shell")
}

export type PathCheck = { ok: true; file: string; project: string } | { ok: false; reason: string }

/**
 * Is `file` (as OpenCode reported it) one of the output files of the shell directory? Checked lexically and then on the
 * disk: the name, the folder level, the real path inside the real shell directory, and not a link.
 */
export async function checkOutputFile(file: string, root = shellDirectory()): Promise<PathCheck> {
  if (typeof file !== "string" || file.length === 0 || file.includes("\0")) return { ok: false, reason: "no file" }
  if (!OUTPUT_NAME.test(basename(file))) return { ok: false, reason: "not an output file" }
  const projectDir = dirname(file)
  if (dirname(projectDir) !== root) return { ok: false, reason: "outside the shell directory" }
  try {
    const realRoot = await realpath(root)
    const real = await realpath(file)
    if (!real.startsWith(realRoot + sep)) return { ok: false, reason: "outside the shell directory" }
    // The file itself must not be a link, even one that points inside.
    if (real !== join(await realpath(projectDir), basename(file))) return { ok: false, reason: "a link" }
    if (!(await stat(real)).isFile()) return { ok: false, reason: "not a file" }
    return { ok: true, file: real, project: basename(projectDir) }
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "unreadable" }
  }
}

export interface ReadInput {
  file: string
  /** Where to continue. Unset: near the end of the file. */
  offset?: number
  /** The command has ended: what is left is complete, and the last unfinished line is released. */
  ended: boolean
  root?: string
}

export interface ReadReply {
  /** Rendered complete lines to append (not yet redacted). */
  text: string
  /** The unfinished line's last frame to show in place of the one before (not yet redacted). */
  partial: string
  /** Where the next read starts. */
  next: number
  /** The file's size now. */
  size: number
  /** Where this read started (after a jump to the tail, not the offset asked). */
  from: number
  /** Bytes skipped between the offset asked (or the start) and `from`. */
  skipped: number
  /** The command ended and everything is delivered. */
  done: boolean
}

export type ReadResult = { ok: true; reply: ReadReply } | { ok: false; reason: string }

/** One read of the output file. Async I/O only; at most READ_CAP bytes. */
export async function readOutput(input: ReadInput): Promise<ReadResult> {
  const checked = await checkOutputFile(input.file, input.root)
  if (!checked.ok) return { ok: false, reason: checked.reason }
  // O_NOFOLLOW closes the gap between the check and the open (Windows has no such flag: 0).
  let handle
  try {
    handle = await open(checked.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "unreadable" }
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) return { ok: false, reason: "not a file" }
    const size = info.size
    const asked = input.offset !== undefined && Number.isInteger(input.offset) && input.offset >= 0 ? input.offset : undefined
    let start = asked === undefined ? Math.max(0, size - TAIL_BYTES) : Math.min(asked, size)
    // A reader far behind (or a first look at a big file) goes to the tail.
    const jumped = asked === undefined ? start > 0 : size - start > MAX_LAG
    if (jumped && asked !== undefined) start = size - TAIL_BYTES
    const length = Math.min(READ_CAP, Math.max(0, size - start))
    let buf = Buffer.alloc(length)
    const read = length > 0 ? (await handle.read(buf, 0, length, start)).bytesRead : 0
    buf = buf.subarray(0, read)
    let skippedTo = start
    if (jumped && start > 0) {
      // Begin at a line: past the rest of a character, then past the rest of the line the cut fell in.
      let at = 0
      while (at < buf.length && (buf[at]! & 0xc0) === 0x80) at++
      const newline = buf.indexOf(0x0a, at)
      at = newline >= 0 ? newline + 1 : at
      // The jump fell inside a key block: its head is gone, so the redactor would not know the rest. Begin after its end.
      const close = buf.indexOf(END, at)
      const opens = buf.indexOf(BEGIN, at)
      if (close >= 0 && (opens < 0 || close < opens)) {
        const after = buf.indexOf(0x0a, close)
        at = after >= 0 ? after + 1 : buf.length
      }
      buf = buf.subarray(at)
      skippedTo = start + at
    }
    const atEnd = skippedTo + buf.length >= size
    const final = input.ended && atEnd
    const window = renderWindow(buf, final)
    const next = skippedTo + window.consumed
    return {
      ok: true,
      reply: {
        text: window.text,
        partial: final ? "" : window.partial,
        next,
        size,
        from: skippedTo,
        skipped: Math.max(0, skippedTo - (asked ?? 0)),
        done: input.ended && next >= size,
      },
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** Size of the file now, or undefined when it cannot be read. For the list's `bytes`. */
export async function fileSize(file: string, root?: string): Promise<number | undefined> {
  const checked = await checkOutputFile(file, root)
  if (!checked.ok) return undefined
  try {
    return (await stat(checked.file)).size
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// The commands of a project
// ---------------------------------------------------------------------------

/** What OpenCode reports of a command (`Shell.Info`, packages/schema/src/shell.ts), as far as apex uses it. */
export interface ShellInfoLike {
  id?: unknown
  status?: unknown
  command?: unknown
  file?: unknown
  pid?: unknown
  exit?: unknown
  metadata?: unknown
  time?: unknown
}

export interface ShellRec {
  id: string
  command: string
  file: string
  /** The session that ran it: `metadata.sessionID`. Without one the command is not tied to anyone and is never shown. */
  sessionID?: string
  status: "running" | "exited" | "timeout" | "killed"
  started: number
  ended?: number
  exit?: number
}

const STATUSES = new Set(["running", "exited", "timeout", "killed"])
const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined)

/** The record for an `Info`, or undefined when it lacks what a record needs. */
export function recOf(info: ShellInfoLike): ShellRec | undefined {
  if (typeof info.id !== "string" || !info.id.startsWith("sh_") || typeof info.file !== "string") return undefined
  const metadata = typeof info.metadata === "object" && info.metadata !== null ? (info.metadata as Record<string, unknown>) : {}
  const time = typeof info.time === "object" && info.time !== null ? (info.time as Record<string, unknown>) : {}
  const status = typeof info.status === "string" && STATUSES.has(info.status) ? (info.status as ShellRec["status"]) : "running"
  const rec: ShellRec = {
    id: info.id,
    command: typeof info.command === "string" ? info.command : "",
    file: info.file,
    status,
    started: finite(time.started) ?? Date.now(),
  }
  if (typeof metadata.sessionID === "string") rec.sessionID = metadata.sessionID
  const ended = finite(time.completed)
  if (ended !== undefined) rec.ended = ended
  const exit = finite(info.exit)
  if (exit !== undefined) rec.exit = exit
  return rec
}

/** The commands of one project, in memory. Fed by events; at most REGISTRY_CAP, the oldest ended ones go first. */
export class ShellRegistry {
  private readonly recs = new Map<string, ShellRec>()

  constructor(private readonly now: () => number = Date.now) {}

  /** A command appeared (an event, or the running list). Never turns an ended record back into a running one. */
  upsert(info: ShellInfoLike): ShellRec | undefined {
    const next = recOf(info)
    if (!next) return undefined
    const known = this.recs.get(next.id)
    if (known && known.status !== "running") return known
    const rec = known ? { ...known, ...next, ...(known.sessionID && !next.sessionID ? { sessionID: known.sessionID } : {}) } : next
    this.recs.set(rec.id, rec)
    this.trim()
    return rec
  }

  /** `shell.exited`: the exit code and status. A command never seen is not recorded (nothing says who ran it). */
  exited(id: string, status: string, exit: unknown): ShellRec | undefined {
    const rec = this.recs.get(id)
    if (!rec) return undefined
    rec.status = STATUSES.has(status) && status !== "running" ? (status as ShellRec["status"]) : "exited"
    const code = finite(exit)
    if (code !== undefined) rec.exit = code
    rec.ended ??= this.now()
    return rec
  }

  /** `shell.deleted`: OpenCode forgot it. What was running is over; the output file may be gone. */
  deleted(id: string): ShellRec | undefined {
    const rec = this.recs.get(id)
    if (!rec) return undefined
    if (rec.status === "running") {
      rec.status = "killed"
      rec.ended ??= this.now()
    }
    return rec
  }

  get(id: string): ShellRec | undefined {
    return this.recs.get(id)
  }

  /** Running first, then the newest. Ended ones older than ENDED_KEEP_MS are left out. */
  all(): ShellRec[] {
    const cutoff = this.now() - ENDED_KEEP_MS
    return [...this.recs.values()]
      .filter((rec) => rec.status === "running" || (rec.ended ?? rec.started) >= cutoff)
      .sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.started - a.started)
  }

  private trim(): void {
    if (this.recs.size <= REGISTRY_CAP) return
    const ended = [...this.recs.values()].filter((rec) => rec.status !== "running").sort((a, b) => (a.ended ?? a.started) - (b.ended ?? b.started))
    for (const rec of ended) {
      if (this.recs.size <= REGISTRY_CAP) break
      this.recs.delete(rec.id)
    }
  }
}

/** One registry per plugin instance's directory, shared by every copy of this module (a hot reload can load it twice). */
const CELL = Symbol.for("apex.shell-live.v1")
export function registryOf(directory: string): ShellRegistry {
  const bag = globalThis as unknown as Record<symbol, Map<string, ShellRegistry> | undefined>
  const all = (bag[CELL] ??= new Map())
  let found = all.get(directory)
  if (!found) all.set(directory, (found = new ShellRegistry()))
  return found
}

/** Feeds the registry from one OpenCode event (`shell.created`, `shell.exited`, `shell.deleted`). Returns what changed. */
export function applyEvent(
  registry: ShellRegistry,
  event: { type?: unknown; data?: unknown },
): { rec: ShellRec; change: "started" | "ended" } | undefined {
  const data = (typeof event.data === "object" && event.data !== null ? event.data : {}) as Record<string, unknown>
  if (event.type === "shell.created") {
    const rec = registry.upsert((data.info ?? {}) as ShellInfoLike)
    return rec ? { rec, change: "started" } : undefined
  }
  if (event.type === "shell.exited" && typeof data.id === "string") {
    const rec = registry.exited(data.id, String(data.status ?? "exited"), data.exit)
    return rec ? { rec, change: "ended" } : undefined
  }
  if (event.type === "shell.deleted" && typeof data.id === "string") {
    const rec = registry.deleted(data.id)
    return rec && rec.status !== "running" ? { rec, change: "ended" } : undefined
  }
  return undefined
}

// ---------------------------------------------------------------------------
// The RPC methods
// ---------------------------------------------------------------------------

/** What a session is, for the tree and the agent column (cached by the caller). */
export interface SessionFacts {
  rootID: string
  agent?: string
  projectID?: string
}

export interface ShellLiveDeps {
  registry: ShellRegistry
  /** Root, agent and project of a session; undefined when it cannot be read. */
  session(sessionID: string): Promise<SessionFacts | undefined>
  /** What runs now in this project (`GET /api/shell`): commands that began before the plugin loaded. Never throws. */
  running(): Promise<ShellInfoLike[]>
  /** The apex redactor (strict). Undefined: no engine, and no output leaves. */
  redact(text: string): string | undefined
  /** The shell directory (tests use their own). */
  root?: string
  now?: () => number
  /** `shell.liveOutput.follow` (the window's view follows the newest command); true when not given. */
  follow?: () => boolean
}

type Reply = Record<string, unknown>

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
const NO_REDACTOR = { error: "no redactor is available, so no output is shown", code: "no-redactor" }

/** The two methods. `sessionID` is the session the person looks at; the tree is its root's. */
export function shellLiveHandlers(deps: ShellLiveDeps): Record<"shell.list" | "shell.read", (input: any) => Promise<Reply>> {
  const now = deps.now ?? Date.now
  let seededAt = 0

  /** The running list is asked at most every 2 s, and only when a person asks for the list. */
  const seed = async (): Promise<void> => {
    if (now() - seededAt < 2000) return
    seededAt = now()
    for (const info of await deps.running()) deps.registry.upsert(info)
  }

  const inTree = async (sessionID: string, rec: ShellRec): Promise<SessionFacts | undefined> => {
    if (!rec.sessionID) return undefined
    const [asked, owner] = await Promise.all([deps.session(sessionID), deps.session(rec.sessionID)])
    if (!asked || !owner || asked.rootID !== owner.rootID) return undefined
    // The same project: the file sits in the folder of the owner's project, and so does the asking session's.
    if (asked.projectID !== undefined && owner.projectID !== undefined && asked.projectID !== owner.projectID) return undefined
    if (owner.projectID !== undefined && basename(dirname(rec.file)) !== owner.projectID) return undefined
    return owner
  }

  return {
    "shell.list": async (input) => {
      const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
      if (!sessionID) return { error: "missing sessionID", code: "invalid" }
      const asked = await deps.session(sessionID)
      if (!asked) return { error: "unknown session", code: "unknown-session" }
      await seed()
      const rows: Reply[] = []
      for (const rec of deps.registry.all()) {
        if (rows.length >= LIST_MAX) break
        const owner = await inTree(sessionID, rec)
        if (!owner) continue
        const bytes = await fileSize(rec.file, deps.root)
        const command = deps.redact(clip(rec.command.replace(/\s+/g, " ").trim(), COMMAND_CHARS))
        if (command === undefined) return { ...NO_REDACTOR }
        rows.push({
          id: rec.id,
          command,
          sessionID: rec.sessionID,
          agent: owner.agent ?? null,
          own: rec.sessionID === sessionID,
          status: rec.status,
          started: rec.started,
          ...(rec.ended !== undefined ? { ended: rec.ended } : {}),
          ...(rec.exit !== undefined ? { exit: rec.exit } : {}),
          bytes: bytes ?? null,
        })
      }
      return { rootID: asked.rootID, commands: rows, now: now(), follow: deps.follow?.() ?? true }
    },

    "shell.read": async (input) => {
      const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
      const id = typeof input?.id === "string" ? input.id : ""
      if (!sessionID || !id) return { error: "missing sessionID or id", code: "invalid" }
      const rec = deps.registry.get(id)
      if (!rec || !(await inTree(sessionID, rec))) return { error: "unknown command", code: "unknown-command" }
      const offset = typeof input.offset === "number" && Number.isInteger(input.offset) && input.offset >= 0 ? input.offset : undefined
      const read = await readOutput({ file: rec.file, ...(offset !== undefined ? { offset } : {}), ended: rec.status !== "running", ...(deps.root ? { root: deps.root } : {}) })
      if (!read.ok) {
        if (read.reason === "gone") return { error: "the output file is gone", code: "gone", status: rec.status }
        return { error: `output not readable: ${read.reason}`, code: "unreadable" }
      }
      const text = deps.redact(read.reply.text)
      const partial = deps.redact(read.reply.partial)
      if (text === undefined || partial === undefined) return { ...NO_REDACTOR }
      const { next, size, from, skipped, done } = read.reply
      return {
        text,
        partial,
        next,
        size,
        from,
        skipped,
        done,
        status: rec.status,
        ...(rec.exit !== undefined ? { exit: rec.exit } : {}),
      }
    },
  }
}
