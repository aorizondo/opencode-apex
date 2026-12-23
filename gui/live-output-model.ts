/**
 * Live output view, the pure part (2.4.11), shared by the Desktop panel (gui/live-output.ts) and the TUI page
 * (client/tui-live-output.tsx): what the `shell.list` and `shell.read` replies of `apex-ui` (rpc-ui.ts) become on screen.
 * No host, no Solid, no `@opencode/ui`: Desktop loads gui/ as it is (gui/README.md), and the TUI build copies this file
 * to dist/ (client/build.mjs). Test: test/wb-live-output-model.test.ts.
 */

export interface LiveCommand {
  id: string
  command: string
  sessionID: string
  agent: string | null
  /** Started by the session the person looks at (not by one of its subagents). */
  own: boolean
  status: "running" | "exited" | "timeout" | "killed"
  started: number
  ended?: number
  exit?: number
  bytes: number | null
}

/** One command's output as the view holds it. `text` is complete lines; `partial` is the line being written. */
export interface LiveBuffer {
  id: string
  text: string
  partial: string
  /** Where the next `shell.read` starts. Undefined before the first read (the server then starts near the end). */
  next?: number
  /** The command ended and the server delivered everything. */
  done: boolean
  /** Older text was dropped here (a jump to the tail, or the view's own cap). */
  trimmed: boolean
  /** Why the last read failed, in one line. Cleared by the next good read. */
  error?: string
}

/** The view keeps at most this much text of one command (the server's file keeps the rest). */
export const MAX_CHARS = 200_000
/** Seconds between reads while a command runs and the view is open. A read that returned a full page goes again at once. */
export const READ_EVERY_SECONDS = 1
/** The view stops reading when nothing drew it for this long (the panel is hidden or closed). */
export const IDLE_STOP_SECONDS = 5

export const emptyBuffer = (id: string): LiveBuffer => ({ id, text: "", partial: "", done: false, trimmed: false })

const isObj = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

/** The commands of a `shell.list` reply; rows that lack what the view needs are dropped. */
export function commandsOf(reply: unknown): LiveCommand[] {
  if (!isObj(reply) || !Array.isArray(reply.commands)) return []
  const out: LiveCommand[] = []
  for (const row of reply.commands) {
    if (!isObj(row) || typeof row.id !== "string" || typeof row.command !== "string" || typeof row.sessionID !== "string") continue
    const status = row.status === "running" || row.status === "exited" || row.status === "timeout" || row.status === "killed" ? row.status : "running"
    out.push({
      id: row.id,
      command: row.command,
      sessionID: row.sessionID,
      agent: typeof row.agent === "string" ? row.agent : null,
      own: row.own === true,
      status,
      started: typeof row.started === "number" ? row.started : 0,
      ...(typeof row.ended === "number" ? { ended: row.ended } : {}),
      ...(typeof row.exit === "number" ? { exit: row.exit } : {}),
      bytes: typeof row.bytes === "number" ? row.bytes : null,
    })
  }
  return out
}

/**
 * The command to show: the one picked if it is still listed, else the running command of this session, else any running
 * one, else the newest. Undefined with no command at all.
 */
export function pickCommand(commands: readonly LiveCommand[], picked: string | undefined): string | undefined {
  if (picked && commands.some((command) => command.id === picked)) return picked
  const running = commands.filter((command) => command.status === "running")
  return (running.find((command) => command.own) ?? running[0] ?? commands[0])?.id
}

/**
 * Folds one `shell.read` reply into the buffer. A reply with an `error` keeps the text and says why. A reply that
 * skipped bytes (a first look at a big file, or a reader that fell behind) says so in the text, once.
 */
export function applyRead(buffer: LiveBuffer, reply: unknown): LiveBuffer {
  if (!isObj(reply)) return { ...buffer, error: "no answer from apex" }
  if (typeof reply.error === "string") return { ...buffer, error: reply.error }
  const text = typeof reply.text === "string" ? reply.text : ""
  const skipped = typeof reply.skipped === "number" && reply.skipped > 0 ? reply.skipped : 0
  let joined = buffer.text
  let trimmed = buffer.trimmed
  if (skipped > 0) {
    joined += `${joined === "" || joined.endsWith("\n") ? "" : "\n"}… ${bytesLabel(skipped)} not shown (the output is longer) …\n`
    trimmed = true
  }
  joined += text
  if (joined.length > MAX_CHARS) {
    const cut = joined.indexOf("\n", joined.length - MAX_CHARS)
    joined = joined.slice(cut < 0 ? joined.length - MAX_CHARS : cut + 1)
    trimmed = true
  }
  const next: LiveBuffer = {
    id: buffer.id,
    text: joined,
    partial: typeof reply.partial === "string" ? reply.partial : "",
    done: reply.done === true,
    trimmed,
  }
  if (typeof reply.next === "number") next.next = reply.next
  else if (buffer.next !== undefined) next.next = buffer.next
  return next
}

/** What to draw: the text and the unfinished line. */
export const shown = (buffer: LiveBuffer): string => buffer.text + buffer.partial

/** True while the view should keep reading this command: it runs, or it ended and there is more to deliver. */
export const shouldRead = (command: LiveCommand | undefined, buffer: LiveBuffer): boolean =>
  command !== undefined && !buffer.done && buffer.error === undefined

export function bytesLabel(bytes: number | null | undefined): string {
  if (typeof bytes !== "number") return "–"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function durationLabel(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

/** `running 12s`, `exit 0 · 3s`, `exit 2 · 3s`, `stopped · 3s`, `timed out · 3s`. `now` is the server's clock of the reply. */
export function statusLabel(command: LiveCommand, now: number): string {
  const took = durationLabel((command.ended ?? now) - command.started)
  if (command.status === "running") return `running ${took}`
  if (command.status === "killed") return `stopped · ${took}`
  if (command.status === "timeout") return `timed out · ${took}`
  return `exit ${command.exit ?? "?"} · ${took}`
}

/** One line for the picker: who ran it, the state and the command. */
export function commandLine(command: LiveCommand, now: number, width = 80): string {
  const who = command.own ? "" : `${command.agent ?? "subagent"} · `
  const line = `${who}${statusLabel(command, now)} · $ ${command.command}`
  return line.length > width ? `${line.slice(0, Math.max(1, width - 1))}…` : line
}

/** Plain text of a command for Copy: its command line, then the output. */
export const copyText = (command: LiveCommand | undefined, buffer: LiveBuffer): string =>
  `${command ? `$ ${command.command}\n` : ""}${shown(buffer)}`

/**
 * Should a `shell.live` event open the view? Only when the person asked (`autoOpen`), the command just started, and it is
 * in the tree of the session this window shows (`rootID` of its last `shell.list`; undefined: not known yet).
 */
export function opensView(event: unknown, shownRootID: string | undefined): { id: string } | undefined {
  if (!isObj(event) || event.autoOpen !== true || event.change !== "started") return undefined
  if (typeof event.id !== "string" || typeof event.rootID !== "string") return undefined
  return shownRootID !== undefined && event.rootID === shownRootID ? { id: event.id } : undefined
}

/** The text one draw shows: the last `max` characters, from a line start (the full text stays for Copy). */
export function drawText(buffer: LiveBuffer, max = 60_000): string {
  const all = shown(buffer)
  if (all.length <= max) return all
  const cut = all.indexOf("\n", all.length - max)
  return `… earlier output not drawn (Copy has it) …\n${all.slice(cut < 0 ? all.length - max : cut + 1)}`
}
