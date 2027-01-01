/**
 * Pure part of the call controls (gui/call.ts): the snapshot the plugin returns, how its phase and errors read, and the
 * clock. No `@opencode/ui`, no host (Desktop loads gui/ as-is). Test: test/wb-voice-call-gui.test.ts.
 */
import { CODE_WORD, type CallWord } from "./call-text"

export type CallPhase = "connecting" | "listening" | "hearing" | "thinking" | "speaking" | "ended"

/** A copy of `CallSnapshot` in core/voice/call.ts (gui/ does not import core/). */
export interface CallSnapshot {
  phase: CallPhase
  muted: boolean
  elapsedMs: number
  heard: string
  said: string
  error?: string
  errorCode?: string
  model: string
  micSilent?: boolean
  /** A call in the browser that has not begun: its page is not open yet, or waits for the person. */
  stage?: "page" | "mic"
  /** Nobody has talked for a while in a call that cannot ask aloud. `last`: the countdown before hanging up. `work`: a request is still being worked on. */
  idle?: { last: boolean; work: boolean; leftMs: number }
  /** The window of OpenCode that has the call in a bar above it (daemon/call-room.ts). */
  bar?: string
}

/** The `call.status` reply (core/wb-voice-call-rpc.ts). */
export interface CallStatus {
  enabled: boolean
  available: boolean
  name?: string
  protocol?: string
  /** The mode of the setting: the window can pick session or butler for one call. */
  mode?: "session" | "butler" | "direct"
  code?: string
  error?: string
  /** 2.4.42, from the server's settings: the app makes the call (default), asks first, greets, and whether a butler reaches other servers (absent: not written, see `mayCross`). */
  desktop?: boolean
  confirm?: boolean
  greeting?: boolean
  crossServer?: boolean
  /** The server can make calls with a page of the browser (voice.call.web.enabled). */
  web?: boolean
  /** Which server process answers: the app may list one server twice, by its local and by its tunnel address. */
  server?: string
  /** The name of its computer. */
  host?: string
}

export const PHASES: readonly CallPhase[] = ["connecting", "listening", "hearing", "thinking", "speaking", "ended"]

const isObj = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

/** The snapshot inside a `call.state` reply, or null when it is not one. */
export function snapshotOf(out: unknown): CallSnapshot | null {
  if (!isObj(out) || !isObj(out.snapshot)) return null
  const s = out.snapshot
  if (typeof s.phase !== "string" || !(PHASES as readonly string[]).includes(s.phase)) return null
  return {
    phase: s.phase as CallPhase,
    muted: s.muted === true,
    elapsedMs: typeof s.elapsedMs === "number" ? s.elapsedMs : 0,
    heard: typeof s.heard === "string" ? s.heard : "",
    said: typeof s.said === "string" ? s.said : "",
    model: typeof s.model === "string" ? s.model : "",
    ...(s.micSilent === true ? { micSilent: true } : {}),
    ...(s.stage === "page" || s.stage === "mic" ? { stage: s.stage } : {}),
    ...(isObj(s.idle) ? { idle: { last: s.idle.last === true, work: s.idle.work === true, leftMs: typeof s.idle.leftMs === "number" ? s.idle.leftMs : 0 } } : {}),
    ...(typeof s.bar === "string" && s.bar !== "" ? { bar: s.bar } : {}),
    ...(typeof s.error === "string" ? { error: s.error } : {}),
    ...(typeof s.errorCode === "string" ? { errorCode: s.errorCode } : {}),
  }
}

/** A call that is no longer active has ended, whatever phase its last snapshot kept. */
export function endedUnlessActive(out: unknown, snap: CallSnapshot | null): CallSnapshot | null {
  return snap && isObj(out) && out.active !== true && snap.phase !== "ended" ? { ...snap, phase: "ended" } : snap
}

export function statusOf(out: unknown): CallStatus | null {
  if (!isObj(out) || typeof out.enabled !== "boolean") return null
  return {
    enabled: out.enabled,
    available: out.available === true,
    ...(typeof out.name === "string" ? { name: out.name } : {}),
    ...(typeof out.protocol === "string" ? { protocol: out.protocol } : {}),
    ...(out.mode === "session" || out.mode === "butler" || out.mode === "direct" ? { mode: out.mode } : {}),
    ...(typeof out.code === "string" ? { code: out.code } : {}),
    ...(typeof out.error === "string" ? { error: out.error } : {}),
    ...(typeof out.desktop === "boolean" ? { desktop: out.desktop } : {}),
    ...(typeof out.confirm === "boolean" ? { confirm: out.confirm } : {}),
    ...(typeof out.greeting === "boolean" ? { greeting: out.greeting } : {}),
    ...(typeof out.crossServer === "boolean" ? { crossServer: out.crossServer } : {}),
    ...(out.web === true ? { web: true } : {}),
    ...(typeof out.server === "string" && out.server !== "" ? { server: out.server.slice(0, 64) } : {}),
    ...(typeof out.host === "string" && out.host !== "" ? { host: out.host.slice(0, 64) } : {}),
  }
}

/** What the butler of the running call looks after, and its session (`about` of the sync, or the `call.state` reply itself). Null: no butler, or not known. */
export interface CallAbout {
  scope: "session" | "global"
  sessionID: string
}
export const aboutOf = (out: unknown): CallAbout | null => (isObj(out) && (out.scope === "session" || out.scope === "global") ? { scope: out.scope, sessionID: typeof out.sessionID === "string" ? out.sessionID : "" } : null)

/** The word of a phase. */
export function phaseWord(phase: CallPhase): CallWord {
  return phase === "ended" ? "ended" : phase
}

/** The text of a failure: the fixed words for known codes (in the interface language), else the server's own short text. */
export function errorLine(code: string | undefined, error: string | undefined, say: (word: CallWord) => string): string {
  const word = code ? CODE_WORD[code] : undefined
  if (word) return say(word)
  return error && error.trim() !== "" ? error.trim().slice(0, 200) : say("failed")
}

/** The question of a call nobody talks in, with the seconds left once it counts down. Empty: there is none. */
export function idleLine(snapshot: CallSnapshot | null, say: (word: CallWord) => string): string {
  const idle = snapshot && inCall(snapshot) ? snapshot.idle : undefined
  if (!idle) return ""
  const line = say(idle.last ? (idle.work ? "idleLastWork" : "idleLast") : idle.work ? "idleWork" : "idle")
  return (idle.last ? `${line} ${Math.ceil(idle.leftMs / 1000)} s` : line) + (snapshot!.muted ? ` ${say("idleMuted")}` : "")
}

/** `m:ss` or `h:mm:ss`. */
export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const s = total % 60
  const m = Math.floor(total / 60) % 60
  const h = Math.floor(total / 3600)
  const two = (n: number) => String(n).padStart(2, "0")
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`
}

/** Whether two snapshots draw the same (the clock aside): a poll that changed nothing redraws nothing. */
export function sameSnapshot(a: CallSnapshot | null, b: CallSnapshot | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.phase === b.phase && a.muted === b.muted && a.micSilent === b.micSilent && a.stage === b.stage && a.bar === b.bar && a.idle?.last === b.idle?.last && a.idle?.work === b.idle?.work && a.heard === b.heard && a.said === b.said && a.error === b.error && a.errorCode === b.errorCode
}

/** The call counts as running while its snapshot is not `ended`. */
export const inCall = (snapshot: CallSnapshot | null): boolean => !!snapshot && snapshot.phase !== "ended"
