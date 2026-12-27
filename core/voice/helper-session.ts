/**
 * The helper's own decider when the server of the session has no apex and the call has no butler (`voice.call.mode: "direct"`, 2.4.42): the voice talks straight to the session and
 * nothing else decides. A request becomes a user prompt on that session, its answer is read when it settles and spoken in short form, and a
 * line is said now and then while it works. All requests go through `relay` (the Desktop app makes them on the session's server, with the
 * permissions that server gives the person's app).
 *
 * What it never does: answer a permission. A session waiting for one is said to wait (the card is on the screen), and the yes is given there.
 * That is the rule of the server decider too (core/voice-call-consent.ts), which has the spoken yes and is not available here.
 */

import { failureSpeech, messagesOf, progressOf, RESULT_SPEECH_MAX, settled } from "./call.js"
import { doingOf, promptOf, speechOf, waitGap, waitLine, WAIT_FIRST_MS, type Doing } from "./spoken.js"

export interface Relay {
  (method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; json?: unknown } | null>
}

export interface SessionDeciderDeps {
  readonly relay: Relay
  readonly sessionID: string
  readonly lang: string
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
  /** Hands a spoken line to the call. */
  readonly progress: (id: string, text: string) => boolean
  readonly pollMs?: number
  readonly maxMs?: number
  readonly stopped: () => boolean
}

const POLL_MS = 1500
const MAX_MS = 30 * 60_000
const PERMISSION_AFTER_MS = 3000

const path = (sessionID: string): string => `/api/session/${encodeURIComponent(sessionID)}`
const ok = (reply: { status: number } | null): boolean => !!reply && reply.status < 300

/** One request of the voice, carried to the session and back: the spoken answer. */
export async function sessionTurn(deps: SessionDeciderDeps, id: string, request: { text: string; reading?: string; hints?: readonly string[]; chat?: readonly string[] }): Promise<string> {
  const text = promptOf(request.text, deps.lang, request.reading ?? "", request.hints ?? [], request.chat ?? [])
  let spoken = failureSpeech(deps.lang)
  if (!ok(await deps.relay("POST", `${path(deps.sessionID)}/prompt`, { text }))) return spoken
  const began = deps.now()
  const until = began + (deps.maxMs ?? MAX_MS)
  let next = began + WAIT_FIRST_MS
  let said = 0
  let before: Doing | undefined
  let last = ""
  let unchanged = 0
  let found = false
  while (!deps.stopped() && deps.now() < until) {
    await deps.sleep(deps.pollMs ?? POLL_MS)
    const reply = await deps.relay("GET", `${path(deps.sessionID)}/message?limit=40`)
    const progress = progressOf(messagesOf(reply && reply.status < 300 ? reply.json : null), text)
    found ||= progress.found
    unchanged = progress.text === last ? unchanged + 1 : 0
    last = progress.text
    if (settled(progress, unchanged)) {
      spoken = speechOf(progress.text, RESULT_SPEECH_MAX, deps.lang) || spoken
      break
    }
    if (deps.stopped() || deps.now() - began < PERMISSION_AFTER_MS) continue
    const waiting = await deps.relay("GET", `${path(deps.sessionID)}/permission`)
    const data = waiting && waiting.status < 300 ? (waiting.json as { data?: unknown } | null)?.data : undefined
    const asks = Array.isArray(data) && data.length > 0
    if (!(asks && before !== "permission") && deps.now() < next) continue
    const doing: Doing = asks ? "permission" : !found ? "queued" : progress.tool === "" ? "thinking" : doingOf(progress.tool)
    // `byVoice` is false: the yes is given on the screen.
    if (!deps.progress(id, waitLine(deps.lang, doing, said, before, false))) continue
    next = deps.now() + waitGap(said)
    said++
    before = doing
  }
  return spoken
}
