/**
 * The talk between the Desktop app and the call helper it starts on the person's computer (daemon/call-helper.ts): one JSON object per line, in
 * both directions. The app writes commands to the helper's stdin; the helper writes events to its stdout. Pure: parsing and limits only.
 *
 * The first line is always `start`. It carries the voice server's credential, so it is written to stdin and nowhere else: never an argument, a
 * log line or the interface. The helper never prints a command it read.
 */

import type { CallConfig, CallContext, Delegation, AskCut, SpeechMeta } from "../../daemon/call.js"
import { speechMetaOf } from "./speech-meta.js"
import type { CallTarget } from "./call-config.js"
import type { CallSnapshot } from "./call.js"

/** Who decides what the person says: `remote` hands every request to the app (which asks a server's butler or session), `session` is the helper's own. */
export type Decider = "remote" | "session"

export interface HelperStart {
  readonly op: "start"
  readonly lang: string
  readonly config: CallConfig
  /** The voice server. `authorization` is secret: only here. */
  readonly target: CallTarget
  readonly context?: CallContext
  /** The exact words to say after the tone; absent: the short default. */
  readonly greeting?: string
  readonly decider: Decider
  /** Decider `session` only: the session the voice talks to (on the server the relay reaches). */
  readonly session?: { readonly sessionID: string; readonly directory: string }
}

export type HelperCommand =
  | HelperStart
  | { readonly op: "stop" }
  | { readonly op: "mute"; readonly muted: boolean }
  | { readonly op: "result"; readonly id: string; readonly text: string; readonly meta?: SpeechMeta }
  | { readonly op: "toolresult"; readonly id: string; readonly text: string }
  | { readonly op: "progress"; readonly id: string; readonly text: string }
  | { readonly op: "say"; readonly text: string; readonly meta?: SpeechMeta }
  | { readonly op: "bye"; readonly text: string }
  | { readonly op: "vocab"; readonly terms: readonly string[]; readonly fixes: readonly { readonly said: string; readonly meant: string }[] }
  /** The answer to a `request` event (decider `session`). */
  | { readonly op: "response"; readonly id: string; readonly status: number; readonly json?: unknown }

export type HelperEvent =
  | { readonly ev: "started" }
  | { readonly ev: "failed"; readonly code: string; readonly error: string }
  | { readonly ev: "state"; readonly snapshot: CallSnapshot | null; readonly delegations: readonly Delegation[]; readonly askCuts?: readonly AskCut[] }
  /** Decider `session`: the helper needs a request made on the session's server. */
  | { readonly ev: "request"; readonly id: string; readonly method: "GET" | "POST"; readonly path: string; readonly body?: unknown }
  | { readonly ev: "ended" }

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)
const str = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "")
const PHASES = ["connecting", "listening", "hearing", "thinking", "speaking", "ended"]
const list = (value: unknown, max: number): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").slice(0, max).map((v) => v.slice(0, 200)) : [])

/** The marks of a question, for a command. */
export const withMeta = (body: Record<string, unknown>): { meta?: SpeechMeta } => {
  const meta = speechMetaOf(body)
  return meta ? { meta } : {}
}

/** One line from the app, or null when it is not a command the helper knows. */
export function parseCommand(line: string): HelperCommand | null {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (!isObj(raw)) return null
  switch (raw.op) {
    case "start": {
      if (!isObj(raw.config) || !isObj(raw.target) || typeof raw.target.url !== "string" || typeof raw.target.model !== "string") return null
      const protocol = raw.target.protocol
      if (protocol !== "openai-realtime" && protocol !== "openai-live") return null
      const session = isObj(raw.session) && typeof raw.session.sessionID === "string" ? { sessionID: raw.session.sessionID, directory: str(raw.session.directory, 1000) } : undefined
      return {
        op: "start",
        lang: str(raw.lang, 20) || "en",
        config: raw.config as unknown as CallConfig,
        target: raw.target as unknown as CallTarget,
        ...(isObj(raw.context) ? { context: raw.context as CallContext } : {}),
        ...(typeof raw.greeting === "string" && raw.greeting.trim() !== "" ? { greeting: raw.greeting.slice(0, 200) } : {}),
        decider: raw.decider === "session" ? "session" : "remote",
        ...(session ? { session } : {}),
      }
    }
    case "stop":
      return { op: "stop" }
    case "mute":
      return { op: "mute", muted: raw.muted === true }
    case "result":
    case "toolresult":
    case "progress": {
      const id = str(raw.id, 100)
      return id === "" ? null : { op: raw.op, id, text: str(raw.text, raw.op === "progress" ? 300 : 4000), ...(raw.op === "result" && isObj(raw.meta) ? withMeta(raw.meta) : {}) }
    }
    case "say":
      return { op: "say", text: str(raw.text, 4000), ...(isObj(raw.meta) ? withMeta(raw.meta) : {}) }
    case "bye":
      return { op: "bye", text: str(raw.text, 4000) }
    case "vocab": {
      const fixes = (Array.isArray(raw.fixes) ? raw.fixes : []).slice(0, 16).flatMap((f: unknown) => (isObj(f) && typeof f.said === "string" && typeof f.meant === "string" ? [{ said: f.said.slice(0, 100), meant: f.meant.slice(0, 100) }] : []))
      return { op: "vocab", terms: list(raw.terms, 32), fixes }
    }
    case "response": {
      const id = str(raw.id, 100)
      return id === "" ? null : { op: "response", id, status: typeof raw.status === "number" ? raw.status : 0, ...("json" in raw ? { json: raw.json } : {}) }
    }
    default:
      return null
  }
}

export const eventLine = (event: HelperEvent): string => `${JSON.stringify(event)}\n`

/** One line from the helper, or null when it is not an event. */
export function parseEvent(line: string): HelperEvent | null {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (!isObj(raw)) return null
  switch (raw.ev) {
    case "started":
    case "ended":
      return { ev: raw.ev }
    case "failed":
      return { ev: "failed", code: str(raw.code, 40) || "failed", error: str(raw.error, 300) }
    case "state":
      return { ev: "state", snapshot: isObj(raw.snapshot) && typeof raw.snapshot.phase === "string" && PHASES.includes(raw.snapshot.phase) ? (raw.snapshot as unknown as CallSnapshot) : null, delegations: Array.isArray(raw.delegations) ? (raw.delegations.filter(isObj) as unknown as Delegation[]) : [], ...(Array.isArray(raw.askCuts) ? { askCuts: raw.askCuts.filter(isObj) as unknown as AskCut[] } : {}) }
    case "request": {
      const id = str(raw.id, 100)
      const path = str(raw.path, 500)
      return id === "" || path === "" || (raw.method !== "GET" && raw.method !== "POST") ? null : { ev: "request", id, method: raw.method, path, ...("body" in raw ? { body: raw.body } : {}) }
    }
    default:
      return null
  }
}

/**
 * Splits a stream of bytes into lines, without breaking a character that arrives in two chunks. `push` takes a chunk and returns the complete
 * lines it finished; `rest` is what is waiting for its newline (a line longer than `max` is dropped, not kept for ever).
 */
export function lineSplitter(max = 1_000_000): { push(chunk: Uint8Array | string): string[]; rest(): string } {
  const decoder = new TextDecoder()
  let held = ""
  let dropping = false
  return {
    push(chunk) {
      held += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
      const out: string[] = []
      for (;;) {
        const at = held.indexOf("\n")
        if (at < 0) break
        const line = held.slice(0, at).replace(/\r$/, "")
        held = held.slice(at + 1)
        if (dropping) dropping = false
        else if (line.trim() !== "") out.push(line)
      }
      if (held.length > max) {
        held = ""
        dropping = true
      }
      return out
    },
    rest: () => held,
  }
}
