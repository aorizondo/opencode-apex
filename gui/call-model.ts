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
}

/** The `call.status` reply (core/wb-voice-call-rpc.ts). */
export interface CallStatus {
  enabled: boolean
  available: boolean
  name?: string
  protocol?: string
  code?: string
  error?: string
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
    ...(typeof out.code === "string" ? { code: out.code } : {}),
    ...(typeof out.error === "string" ? { error: out.error } : {}),
  }
}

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
  return a.phase === b.phase && a.muted === b.muted && a.micSilent === b.micSilent && a.heard === b.heard && a.said === b.said && a.error === b.error && a.errorCode === b.errorCode
}

/** The call counts as running while its snapshot is not `ended`. */
export const inCall = (snapshot: CallSnapshot | null): boolean => !!snapshot && snapshot.phase !== "ended"
