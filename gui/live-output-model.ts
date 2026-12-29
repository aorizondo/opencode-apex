/**
 * Live output view, the pure part (2.4.11), shared by the Desktop panel (gui/live-output.ts) and the TUI page
 * (client/tui-live-output.tsx): what the `shell.list` and `shell.read` replies of `apex-ui` (rpc-ui.ts) become on screen.
 * No host, no Solid, no `@opencode/ui`: Desktop loads gui/ as it is (gui/README.md), and the TUI build copies this file
 * to dist/ (client/build.mjs). Every text goes through gui/live-output-text.ts with the interface language (`locale`).
 * Test: test/wb-live-output-model.test.ts.
 */
import { formatBytes, formatDuration } from "./i18n"
import { say } from "./live-output-text"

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
  /** The last read failed (the reason is the server's, not shown). Cleared by the next good read. */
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
  return running.find((command) => command.own)?.id ?? running[0]?.id ?? newestOf(commands)
}

/**
 * Folds one `shell.read` reply into the buffer. A reply with an `error` keeps the text and says why. A reply that
 * skipped bytes (a first look at a big file, or a reader that fell behind) says so in the text, once.
 */
export function applyRead(buffer: LiveBuffer, reply: unknown, locale = ""): LiveBuffer {
  if (!isObj(reply)) return { ...buffer, error: "no-reply" }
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

export function bytesLabel(bytes: number | null | undefined, locale = ""): string {
  return typeof bytes === "number" ? formatBytes(locale, bytes) : "–"
}

export const durationLabel = (ms: number, locale = ""): string => formatDuration(locale, ms)

/** `Running · 12 s`, `Finished · 3 s`, `Failed (code 2) · 3 s`, `Stopped · 3 s`, `Timed out · 3 s`. `now` is the server's clock of the reply. */
export function statusLabel(command: LiveCommand, now: number, locale = ""): string {
  const time = durationLabel((command.ended ?? now) - command.started, locale)
  if (command.status === "running") return say(locale, "status.running", { time })
  if (command.status === "killed") return say(locale, "status.stopped", { time })
  if (command.status === "timeout") return say(locale, "status.timeout", { time })
  if (command.exit !== undefined && command.exit !== 0) return say(locale, "status.failed", { time, code: command.exit })
  return say(locale, "status.finished", { time })
}

/** The state without the time, only when something went wrong (a failed, stopped or timed out command). Empty otherwise. */
export function problemLabel(command: LiveCommand, locale = ""): string {
  if (command.status === "killed") return say(locale, "short.stopped")
  if (command.status === "timeout") return say(locale, "short.timeout")
  if (command.status === "exited" && command.exit !== undefined && command.exit !== 0) return say(locale, "short.failed", { code: command.exit })
  return ""
}

/** Who ran it: this session, or the subagent's name. */
export const ownerLabel = (command: LiveCommand, locale = ""): string =>
  command.own ? say(locale, "thisSession") : command.agent ? say(locale, "subagentNamed", { agent: command.agent }) : say(locale, "subagent")

/** One line for the picker: who ran it, the state and the command. */
export function commandLine(command: LiveCommand, now: number, width = 80, locale = ""): string {
  const who = command.own ? "" : `${command.agent ?? say(locale, "subagent")} · `
  const line = `${who}${statusLabel(command, now, locale)} · $ ${command.command}`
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
export function drawText(buffer: LiveBuffer, max = 60_000, locale = ""): string {
  const all = shown(buffer)
  if (all.length <= max) return all
  const cut = all.indexOf("\n", all.length - max)
  return `${say(locale, "earlier")}\n${all.slice(cut < 0 ? all.length - max : cut + 1)}`
}

/** A panel's place in a session, as Layout.PanelState reads it. */
export type PanelState = "closed" | "listed" | "selected" | "visible"

/** Options of the auto-open call: the tab is added without selecting it, so the keyboard stays where it is. */
export const AUTO_OPEN_OPTIONS = { background: true } as const

/** The newest command of a list (the last one started; a tie goes to the later row). Undefined with none. */
export function newestOf(commands: readonly LiveCommand[]): string | undefined {
  let best: LiveCommand | undefined
  for (const command of commands) if (best === undefined || command.started >= best.started) best = command
  return best?.id
}

/**
 * Whether following is on. The config's value (`shell.liveOutput.follow`) unless the person changed it in the panel while
 * the config had this same value: a later change in the settings wins.
 */
export function followOn(config: boolean, stored: { base: boolean; follow: boolean } | null | undefined): boolean {
  // The host's store gives `null` for a value never set, whatever default it was given (OpenCode 2.6.7, seen in OpenCode Web).
  return stored && typeof stored === "object" && stored.base === config && typeof stored.follow === "boolean" ? stored.follow : config
}

/** A hand pick that is not the newest command pauses following; picking the newest one resumes it. */
export const pausedByPick = (commands: readonly LiveCommand[], id: string): boolean => id !== newestOf(commands)

/**
 * The command to show after a list reply. While following and not paused (a hand pick, or the output scrolled up), a
 * command that was not in the previous list (`known`) becomes the shown one: the newest of them. Otherwise the picked
 * one stays (pickCommand).
 */
export function shownAfterList(input: {
  commands: readonly LiveCommand[]
  picked: string | undefined
  known: readonly string[]
  follow: boolean
  paused: boolean
}): string | undefined {
  // First look at a session: what is live (pickCommand's order), not the newest of all.
  if (input.known.length === 0) return pickCommand(input.commands, input.picked)
  const fresh = input.commands.filter((command) => !input.known.includes(command.id))
  if (input.follow && !input.paused && fresh.length > 0) return newestOf(fresh)
  return pickCommand(input.commands, input.picked)
}

/** The command a resumed following shows: the newest running one if any, else the newest. Undefined with none. */
export function resumeTarget(commands: readonly LiveCommand[]): string | undefined {
  return newestOf(commands.filter((command) => command.status === "running")) ?? newestOf(commands)
}

/** What a press of the Follow button does. `storeChoice`: write `follow` to the window's store (a resume does not change it). */
export interface FollowPress {
  follow: boolean
  paused: boolean
  jump: boolean
  storeChoice: boolean
}

/**
 * The Follow button. Following and not paused: it turns following off (the picked command stays). Paused: it resumes
 * (the pause and the scroll mark go, the newest is shown, the stored choice stays as it is unless following was off).
 * Not following: it turns following on and shows the newest.
 */
export function followPress(input: { following: boolean; paused: boolean }): FollowPress {
  if (input.paused) return { follow: true, paused: false, jump: true, storeChoice: !input.following }
  if (input.following) return { follow: false, paused: false, jump: false, storeChoice: true }
  return { follow: true, paused: false, jump: true, storeChoice: true }
}

/** The pause state after the person picks a command by hand. A pick always ends a scroll-up (the new view starts at the bottom). */
export function pickState(commands: readonly LiveCommand[], id: string): { paused: boolean; scrolledUp: boolean } {
  return { paused: pausedByPick(commands, id), scrolledUp: false }
}

/**
 * Whether the output is scrolled up, after a scroll event of the output column (`fy` in [0, 1], `maxY` the largest offset).
 * With nothing to scroll (`maxY` 0) the output is not scrolled up, so a short output never keeps the mark. Without `fy` the
 * mark stays as it was.
 */
export function readingAfterScroll(previous: boolean, event: { fy?: number; maxY?: number }): boolean {
  if (typeof event.fy !== "number") return previous
  if (typeof event.maxY !== "number" || event.maxY <= 0) return false
  return event.fy < 0.99
}

/** How the panel gets on screen for a command that started: as the auto-open of the window, or not at all. */
export type AutoOpenMode = "open" | "background" | "none"

/**
 * Should the panel come up for a command that just started? Never while it is on screen (selected or visible), and never
 * again for a session once it was opened for it (so a panel the person closed stays closed).
 * - side region closed, window not narrow: "open" (the tab is selected: nothing else is on screen to cover);
 * - side region closed, narrow window: "background" (without it the host switches the narrow-screen view);
 * - side region open: "background" only when our tab is `closed` (not listed yet), else "none" (never select over another panel).
 */
export function autoOpenDue(input: { state: PanelState; regionOpen: boolean; narrow: boolean; openedFor: boolean }): AutoOpenMode {
  if (input.state === "selected" || input.state === "visible") return "none"
  if (input.openedFor) return "none"
  if (!input.regionOpen) return input.narrow ? "background" : "open"
  return input.state === "closed" ? "background" : "none"
}
