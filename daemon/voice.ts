/**
 * Voice calls of the daemon (WORKBENCH.md D11): the `/workbench/voice/call/*` routes over the one call (daemon/call.ts).
 * Dictation and read-aloud are not here: the plugin asks OpenCode's own speech routes (core/wb-voice-rpc.ts).
 *
 * Replies are `{ ... }` or `{ error, code }` with fixed text (HTTP 200, like the other wb lanes). Nothing here logs
 * the body, the audio, what was said or a key.
 */

import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { loadApexConfig } from "../core/config.js"
import { resolveCallTarget } from "../core/voice/call-config.js"
import { createCallManager, liveSocket, pulseAudio, type CallConfig, type CallManager } from "./call.js"
import type { RouteReply } from "./routes.js"

const CALL_PREFIX = "/workbench/voice/call/"

export interface VoiceRouteOptions {
  /** Injected for tests. Defaults to the daemon's one call (daemon/call.ts). */
  readonly call?: CallManager
}

const fail = (code: string, error: string): RouteReply => ({ status: 200, body: { error, code } })

let liveCall: CallManager | undefined
const CALL_CONFIG_TTL_MS = 3_000
let callSource: { value: CallConfig; until: number } | undefined

/** The call's settings come from the global config here, never from the request (the model decides where the audio goes). */
async function serverCallConfig(): Promise<CallConfig> {
  if (callSource && callSource.until > Date.now()) return callSource.value
  const { config } = await loadApexConfig({ projectDir: homedir(), home: homedir(), env: process.env })
  const call = config.voice.call
  const prompt = call.prompt === undefined ? undefined : await promptOf(call.prompt)
  const value: CallConfig = { enabled: config.voice.enabled && call.enabled, model: call.model, brain: call.brain.enabled, silenceMs: call.silenceSeconds * 1000, workMs: call.workMinutes * 60_000, ...(call.voice ? { voice: call.voice } : {}), ...(call.instructions ? { instructions: call.instructions } : {}), ...(prompt !== undefined ? { prompt } : {}), tools: call.tools, transcription: call.transcription, ...(call.turnDetection.type ? { turnDetection: call.turnDetection } : {}), ...(call.source ? { source: call.source } : {}) }
  callSource = { value, until: Date.now() + CALL_CONFIG_TTL_MS }
  return value
}

/** `voice.call.prompt`: the text, or the file it names (`file:/path`, `~` allowed). A file that cannot be read leaves apex's own prompt in place. */
async function promptOf(value: string): Promise<string | undefined> {
  if (!value.startsWith("file:")) return value.trim() === "" ? undefined : value
  const spec = value.slice(5).trim()
  const path = spec === "~" || spec.startsWith("~/") ? homedir() + spec.slice(1) : spec
  try {
    const text = (await readFile(path, "utf8")).trim()
    return text === "" ? undefined : text.slice(0, 16_000)
  } catch {
    console.error(`[apex] voice.call.prompt: ${value.slice(5)} cannot be read, the call uses apex's own prompt`)
    return undefined
  }
}

const callManager = (): CallManager =>
  (liveCall ??= createCallManager({ config: serverCallConfig, warn: (text) => void process.stderr.write(`${text}\n`), resolve: (ref) => resolveCallTarget(ref), audio: pulseAudio, socket: liveSocket, now: Date.now }))

/** Hangs up the call, if one runs (the daemon's shutdown and 'exit' handler call it). */
export function stopCall(): void {
  liveCall?.stop()
}

/** `/workbench/voice/call/<action>`. Replies carry fixed text only: never the key, the URL or what was said. */
async function callRoute(call: CallManager, action: string, body: Record<string, unknown>): Promise<RouteReply> {
  try {
    switch (action) {
      case "status":
        return { status: 200, body: await call.status() }
      case "start":
        return { status: 200, body: await call.start({ lang: typeof body.lang === "string" ? body.lang : "en" }) }
      case "stop":
        call.stop()
        return { status: 200, body: { ok: true } }
      case "mute":
        return { status: 200, body: { ok: call.mute(body.muted === true) } }
      case "state":
        return { status: 200, body: call.state() }
      case "result": {
        const id = typeof body.id === "string" ? body.id : ""
        const text = typeof body.text === "string" ? body.text.slice(0, 4000) : ""
        return { status: 200, body: { ok: id !== "" && call.result(id, text) } }
      }
      case "progress": {
        const id = typeof body.id === "string" ? body.id : ""
        const text = typeof body.text === "string" ? body.text.slice(0, 300) : ""
        return { status: 200, body: { ok: id !== "" && text !== "" && call.progress(id, text) } }
      }
      case "say":
      case "bye": {
        const text = typeof body.text === "string" ? body.text.slice(0, 4000) : ""
        return { status: 200, body: { ok: action === "bye" ? call.bye(text) : text !== "" && call.say(text) } }
      }
      default:
        return fail("unsupported", "unknown call action")
    }
  } catch {
    return fail("call-failed", "the call failed")
  }
}

/** Route handler for `/workbench/voice/…` (daemon/routes.ts). Null for any path it does not own. */
export function createVoiceRoute(options: VoiceRouteOptions = {}) {
  return async (method: string, pathname: string, body: Record<string, unknown>): Promise<RouteReply | null> => {
    if (method === "POST" && pathname.startsWith(CALL_PREFIX)) return callRoute(options.call ?? callManager(), pathname.slice(CALL_PREFIX.length), body)
    return null
  }
}

export const voiceRoute = createVoiceRoute()
