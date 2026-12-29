/**
 * The window's half of the talk with the call helper (core/voice/helper-protocol.ts has the other half). Desktop reads only `gui/`, so the few
 * lines that parse the helper's events are copied here; test/call-desktop.test.ts feeds both the same samples and fails when they differ.
 * Pure: no host.
 */

export interface HelperSnapshot {
  phase: "connecting" | "listening" | "hearing" | "thinking" | "speaking" | "ended"
  muted: boolean
  elapsedMs: number
  heard: string
  said: string
  model: string
  error?: string
  errorCode?: string
  micSilent?: boolean
}

export type HelperEvent =
  | { ev: "started" }
  | { ev: "failed"; code: string; error: string }
  | { ev: "state"; snapshot: HelperSnapshot | null; delegations: Array<Record<string, unknown>>; askCuts?: Array<Record<string, unknown>> }
  | { ev: "request"; id: string; method: "GET" | "POST"; path: string; body?: unknown }
  | { ev: "ended" }

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)
const str = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "")
const PHASES = ["connecting", "listening", "hearing", "thinking", "speaking", "ended"]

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
    case "state": {
      const s = isObj(raw.snapshot) && typeof raw.snapshot.phase === "string" && PHASES.includes(raw.snapshot.phase) ? (raw.snapshot as unknown as HelperSnapshot) : null
      return { ev: "state", snapshot: s, delegations: Array.isArray(raw.delegations) ? raw.delegations.filter(isObj) : [], ...(Array.isArray(raw.askCuts) ? { askCuts: raw.askCuts.filter(isObj) } : {}) }
    }
    case "request": {
      const id = str(raw.id, 100)
      const path = str(raw.path, 500)
      return id === "" || path === "" || (raw.method !== "GET" && raw.method !== "POST") ? null : { ev: "request", id, method: raw.method, path, ...("body" in raw ? { body: raw.body } : {}) }
    }
    default:
      return null
  }
}

/** Text only: the window has no `TextDecoder`, and the process is started with text output (UTF-8). */
export function lineSplitter(max = 1_000_000): { push(chunk: string): string[]; rest(): string } {
  let held = ""
  let dropping = false
  return {
    push(chunk) {
      held += chunk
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

/**
 * The helper's runtimes to try, in order: the first that starts wins. A Node before 22 has no WebSocket unless told (`--experimental-websocket`,
 * which Node 22 and later accept too, so it is always given); a runtime that still has none says so (`failed`, code `runtime`) and the next one is tried.
 */
export const HELPER_PROGRAMS: ReadonlyArray<{ readonly program: string; readonly flags: readonly string[] }> = [
  { program: "node", flags: ["--experimental-websocket"] },
  { program: "bun", flags: [] },
  { program: "nodejs", flags: ["--experimental-websocket"] },
  { program: "/usr/bin/node", flags: ["--experimental-websocket"] },
  { program: "/usr/local/bin/node", flags: ["--experimental-websocket"] },
  { program: "/usr/bin/bun", flags: [] },
  { program: "/usr/local/bin/bun", flags: [] },
]
