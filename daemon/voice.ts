/**
 * Voice calls of the daemon (WORKBENCH.md D11): the `/workbench/voice/call/*` routes over the one call (daemon/call.ts).
 * Dictation and read-aloud are not here: the plugin asks OpenCode's own speech routes (core/wb-voice-rpc.ts).
 *
 * Replies are `{ ... }` or `{ error, code }` with fixed text (HTTP 200, like the other wb lanes). Nothing here logs
 * the body, the audio, what was said or a key.
 */

import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { daemonHome } from "./shared.js"
import { homedir } from "node:os"
import { loadApexConfig } from "../core/config.js"
import { resolveCallTarget } from "../core/voice/call-config.js"
import { callConfigOf } from "../core/voice/call-settings.js"
import { speechMetaOf } from "../core/voice/speech-meta.js"
import { createCallManager, liveSocket, pulseAudio, type CallConfig, type CallContext, type CallManager, type VocabStats } from "./call.js"
import { askServer, createWebCalls, type WebCalls } from "./call-web.js"
import type { ServerTarget } from "./shared.js"
import type { ToolDef } from "../core/voice/call.js"
import type { RouteReply } from "./routes.js"

const CALL_PREFIX = "/workbench/voice/call/"

export interface VoiceRouteOptions {
  /** Injected for tests. Defaults to the daemon's one call (daemon/call.ts). */
  readonly call?: CallManager
  readonly web?: WebCalls
}

const fail = (code: string, error: string): RouteReply => ({ status: 200, body: { error, code } })

let liveCall: CallManager | undefined
const CALL_CONFIG_TTL_MS = 3_000
let callSource: { value: CallConfig; until: number } | undefined

/** The call's settings come from the global config here, never from the request (the model decides where the audio goes). */
async function serverCallConfig(): Promise<CallConfig> {
  if (callSource && callSource.until > Date.now()) return callSource.value
  const { config } = await loadApexConfig({ projectDir: homedir(), home: homedir(), env: process.env })
  const value = await callConfigOf(config.voice)
  callSource = { value, until: Date.now() + CALL_CONFIG_TTL_MS }
  return value
}

/** One line of counters per call that used the vocabulary, in the daemon's folder: local, no text of the call, no terms (docs/WORKBENCH.md). */
function recordVocabulary(stats: VocabStats): void {
  try {
    const home = daemonHome()
    mkdirSync(home, { recursive: true })
    appendFileSync(join(home, "voice-vocabulary.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...stats })}\n`)
  } catch {
    // a log that cannot be written is not worth a failed call
  }
}

const callManager = (): CallManager =>
  (liveCall ??= createCallManager({ config: serverCallConfig, record: recordVocabulary, warn: (text) => void process.stderr.write(`${text}\n`), resolve: (ref) => resolveCallTarget(ref), audio: pulseAudio, socket: liveSocket, now: Date.now }))

let liveWeb: WebCalls | undefined
/** The calls whose microphone is a page in a browser (daemon/call-web.ts). Nothing listens until the first one, or the room. */
const webCalls = (): WebCalls =>
  (liveWeb ??= createWebCalls({
    manager: callManager,
    settings: async () => {
      const { config } = await loadApexConfig({ projectDir: homedir(), home: homedir(), env: process.env })
      const { call } = config.voice
      return { enabled: config.workbench.enabled && config.voice.enabled && call.enabled, model: call.model, web: call.web }
    },
  }))

/** The room of the calls (daemon/call-room.ts) is served: the daemon has something to keep. */
let room = false
/** Opens the room's port when the settings ask for it (`keepRoom` in daemon/call-web.ts). The daemon asks at its start and while it lives; one daemon per person, so nobody else wants the port. */
export async function keepCallRoom(): Promise<boolean> {
  return (room = await webCalls().keepRoom().catch(() => false))
}
export const callRoomOpen = (): boolean => room

/** Hangs up the call, if one runs (the daemon's shutdown and 'exit' handler call it). */
export function stopCall(): void {
  liveCall?.stop()
  liveWeb?.close()
}

/** The context of a call as the plugin sends it, cut down to what the daemon takes: sizes and shapes are checked again in daemon/call.ts. */
function contextOf(value: unknown): CallContext | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const raw = value as Record<string, unknown>
  const mode = raw.mode === "session" || raw.mode === "butler" || raw.mode === "direct" ? raw.mode : undefined
  const persona = typeof raw.persona === "object" && raw.persona !== null ? (raw.persona as Record<string, unknown>) : undefined
  const tools = persona && Array.isArray(persona.tools) ? persona.tools.filter((t): t is ToolDef => typeof t === "object" && t !== null && typeof (t as ToolDef).name === "string" && typeof (t as ToolDef).description === "string" && typeof (t as ToolDef).parameters === "object").slice(0, 24).map((t) => ({ type: "function" as const, name: t.name, description: t.description.slice(0, 400), parameters: t.parameters })) : undefined
  const terms = Array.isArray(raw.terms) ? raw.terms.filter((t): t is string => typeof t === "string").slice(0, 64) : undefined
  return {
    ...(mode ? { mode } : {}),
    ...(persona ? { persona: { ...(typeof persona.prompt === "string" ? { prompt: persona.prompt.slice(0, 16_000) } : {}), ...(tools ? { tools } : {}) } } : {}),
    ...(terms ? { terms } : {}),
  }
}

/** Where the plugin says its OpenCode server is (core/daemon-client.ts `serverTarget`). */
function serverOf(value: unknown): ServerTarget | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const { baseUrl, password } = value as Partial<ServerTarget>
  return typeof baseUrl === "string" && /^https?:\/\//.test(baseUrl) ? { baseUrl, password: password ?? null, updatedAt: Date.now() } : undefined
}

/** `/workbench/voice/call/<action>`. Replies carry fixed text only: never the key, the URL or what was said. */
async function callRoute(call: CallManager, web: WebCalls | undefined, action: string, body: Record<string, unknown>): Promise<RouteReply> {
  try {
    switch (action) {
      case "status":
        return { status: 200, body: await call.status() }
      case "web": {
        const server = serverOf(body.server)
        if (!server) return fail("connect", "The address of the OpenCode server is not known: set events.server.url in the apex config.")
        const context = contextOf(body.context)
        return { status: 200, body: await (web ?? webCalls()).begin({ lang: typeof body.lang === "string" ? body.lang : "en", ...(context ? { context } : {}), ask: askServer(server, typeof body.directory === "string" ? body.directory : "") }) }
      }
      case "room":
        return { status: 200, body: { ok: await keepCallRoom() } }
      case "start":
        if (web?.busy()) return fail("in-call", "A call is already running.")
        web?.clear()
        return { status: 200, body: await call.start({ lang: typeof body.lang === "string" ? body.lang : "en", context: contextOf(body.context) }) }
      case "stop":
        if (!web?.stop()) call.stop()
        return { status: 200, body: { ok: true } }
      case "mute":
        return { status: 200, body: { ok: call.mute(body.muted === true) } }
      case "keep":
        return { status: 200, body: { ok: call.keep() } }
      case "state": {
        const reply = web?.pending() ?? call.state()
        const bar = web?.bar() ?? ""
        return { status: 200, body: bar !== "" && reply.snapshot && reply.snapshot.phase !== "ended" ? { ...reply, snapshot: { ...reply.snapshot, bar } } : reply }
      }
      case "result": {
        const id = typeof body.id === "string" ? body.id : ""
        const text = typeof body.text === "string" ? body.text.slice(0, 4000) : ""
        return { status: 200, body: { ok: id !== "" && call.result(id, text, speechMetaOf(body)) } }
      }
      case "toolresult": {
        const id = typeof body.id === "string" ? body.id : ""
        const text = typeof body.text === "string" ? body.text.slice(0, 4000) : ""
        return { status: 200, body: { ok: id !== "" && call.toolResult(id, text) } }
      }
      case "vocab": {
        const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").slice(0, 32) : [])
        const fixes = (Array.isArray(body.fixes) ? body.fixes : []).slice(0, 16).flatMap((f: unknown) => (typeof f === "object" && f !== null && typeof (f as { said?: unknown }).said === "string" && typeof (f as { meant?: unknown }).meant === "string" ? [{ said: (f as { said: string }).said, meant: (f as { meant: string }).meant }] : []))
        return { status: 200, body: { ok: call.vocabulary({ terms: list(body.terms), fixes }) } }
      }
      case "progress": {
        const id = typeof body.id === "string" ? body.id : ""
        const text = typeof body.text === "string" ? body.text.slice(0, 300) : ""
        return { status: 200, body: { ok: id !== "" && text !== "" && call.progress(id, text) } }
      }
      case "say":
      case "bye": {
        const text = typeof body.text === "string" ? body.text.slice(0, 4000) : ""
        return { status: 200, body: { ok: action === "bye" ? call.bye(text) : text !== "" && call.say(text, speechMetaOf(body)) } }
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
    if (method === "POST" && pathname.startsWith(CALL_PREFIX)) return callRoute(options.call ?? callManager(), options.web ?? (options.call ? undefined : liveWeb), pathname.slice(CALL_PREFIX.length), body)
    return null
  }
}

export const voiceRoute = createVoiceRoute()
