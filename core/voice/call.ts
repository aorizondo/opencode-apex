/**
 * Pure model of a voice call (2.4.20): the state machine of the call, the mapping of the voice server's events (OpenAI
 * Realtime and GPT-Live over WebSocket) to a small common set, the lines the drawer shows, and the routing of a
 * delegation (what the voice model asks the session to do, and how the answer comes back). No I/O: the daemon
 * (daemon/call.ts) owns audio and socket, the plugin (core/wb-voice-call-rpc.ts) owns the OpenCode session.
 */

import { mergeSession } from "./persona.js"

export type CallProtocol = "openai-realtime" | "openai-live"

/** What the drawer shows. `ended` keeps the last state for one more read, with its error when there was one. */
export type CallPhase = "connecting" | "listening" | "hearing" | "thinking" | "speaking" | "ended"

/** The sample rate both ways: pcm16 mono. */
export const CALL_RATE = 24000
/** The longest text of heard / said the state carries: a whole answer, the drawer wraps and scrolls it. */
export const CALL_LINE_MAX = 4_000
/** The longest answer sent back to the call to be spoken (about 150 words). */
export const RESULT_SPEECH_MAX = 420

export interface CallSnapshot {
  readonly phase: CallPhase
  readonly muted: boolean
  /** Milliseconds since the call connected (0 while connecting). */
  readonly elapsedMs: number
  readonly heard: string
  readonly said: string
  /** Fixed text of the failure that ended the call (or refused it). */
  readonly error?: string
  /** `busy` when the voice server already has a call. */
  readonly errorCode?: string
  readonly model: string
  /** The microphone gives no sound right now (asleep, or muted outside the call). */
  readonly micSilent?: boolean
  /** A call in the browser that has not begun: its page is not open yet (`page`), or waits for the person and the microphone (`mic`). */
  readonly stage?: "page" | "mic"
  /** Nobody has talked for a while and the voice cannot ask aloud (a call in the browser): the question to show. `last`: the countdown before hanging up. `work`: a request is still being worked on. */
  readonly idle?: { readonly last: boolean; readonly work: boolean; readonly leftMs: number }
  /** The window of OpenCode that has the call in a bar above it (daemon/call-room.ts): its buttons are there. */
  readonly bar?: string
}

/** The common events of both protocols. */
export type CallEvent =
  | { readonly kind: "created" }
  | { readonly kind: "ready" }
  | { readonly kind: "speech-started" }
  | { readonly kind: "speech-stopped" }
  | { readonly kind: "user-text"; readonly text: string; readonly final: boolean; readonly id?: string }
  /** Realtime committed a turn of the person's audio: its transcript is on its way (`id` matches `user-text` / `transcript-failed`). */
  | { readonly kind: "committed"; readonly id: string }
  | { readonly kind: "transcript-failed"; readonly id: string }
  | { readonly kind: "response-started" }
  | { readonly kind: "assistant-text"; readonly text: string; readonly itemId?: string }
  /** `itemId` and `contentIndex`: Realtime says which message the sound belongs to (needed to truncate it). */
  | { readonly kind: "audio"; readonly audio: string; readonly itemId?: string; readonly contentIndex?: number }
  | { readonly kind: "response-done"; readonly cancelled?: boolean }
  /** The server stopped its own voice because the person spoke over it. */
  | { readonly kind: "interrupted" }
  | { readonly kind: "delegation"; readonly id: string; readonly request: string }
  /** The voice model called a function other than `delegate`: a built-in extra or a custom tool (the daemon knows which). */
  | { readonly kind: "tool"; readonly id: string; readonly name: string; readonly args: string }
  /** An item entered the voice model's conversation (its own, the person's or a function's): the daemon keeps that conversation short. */
  | { readonly kind: "item"; readonly id: string; readonly itemType: string }
  | { readonly kind: "error"; readonly code: string; readonly message: string; readonly param?: string }
  | { readonly kind: "closed" }

export const BUSY_CODE = "session_limit_reached"

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)
const str = (value: unknown): string => (typeof value === "string" ? value : "")

/** The name of the one tool the voice model has. */
export const DELEGATE_TOOL = "delegate"

/** Realtime events → common events. Anything not listed maps to nothing. */
export function mapRealtime(event: unknown): CallEvent[] {
  if (!isObj(event)) return []
  switch (str(event.type)) {
    case "session.created":
      return [{ kind: "created" }]
    case "session.updated":
      return [{ kind: "ready" }]
    case "input_audio_buffer.speech_started":
      return [{ kind: "speech-started" }]
    case "input_audio_buffer.speech_stopped":
      return [{ kind: "speech-stopped" }]
    case "conversation.item.input_audio_transcription.completed":
      return str(event.transcript) === "" ? [] : [{ kind: "user-text", text: str(event.transcript), final: true, ...(str(event.item_id) ? { id: str(event.item_id) } : {}) }]
    // Transcription is asynchronous: the turn is committed first, its words arrive (or fail) later, possibly after the tool call.
    case "input_audio_buffer.committed":
      return str(event.item_id) === "" ? [] : [{ kind: "committed", id: str(event.item_id) }]
    case "conversation.item.input_audio_transcription.failed":
      return str(event.item_id) === "" ? [] : [{ kind: "transcript-failed", id: str(event.item_id) }]
    case "conversation.item.added":
    case "conversation.item.created": {
      const item = event.item
      return isObj(item) && str(item.id) !== "" ? [{ kind: "item", id: str(item.id), itemType: str(item.type) }] : []
    }
    case "response.created":
      return [{ kind: "response-started" }]
    case "response.output_audio_transcript.delta":
      return str(event.delta) === "" ? [] : [{ kind: "assistant-text", text: str(event.delta), ...(str(event.item_id) ? { itemId: str(event.item_id) } : {}) }]
    case "response.output_audio.delta":
      return str(event.delta) === "" ? [] : [{ kind: "audio", audio: str(event.delta), ...(str(event.item_id) ? { itemId: str(event.item_id), contentIndex: typeof event.content_index === "number" ? event.content_index : 0 } : {}) }]
    case "response.output_item.done": {
      const item = event.item
      if (!isObj(item) || item.type !== "function_call") return []
      if (item.name !== DELEGATE_TOOL) return str(item.name) === "" ? [] : [{ kind: "tool", id: str(item.call_id), name: str(item.name), args: str(item.arguments) }]
      return [{ kind: "delegation", id: str(item.call_id), request: requestOf(str(item.arguments)) }]
    }
    case "response.done":
      return [{ kind: "response-done", ...(isObj(event.response) && event.response.status === "cancelled" ? { cancelled: true } : {}) }]
    case "error":
      return [errorOf(event.error)]
    default:
      return []
  }
}

const TASK_MAX = 4_000

/**
 * GPT-Live events → common events. The delegation carries no text: the caller supplies the user's words since the last one. A gateway may add
 * its own reading of them (`x_task.text`), which is the request when the words are missing.
 */
export function mapLive(event: unknown): CallEvent[] {
  if (!isObj(event)) return []
  switch (str(event.type)) {
    case "session.started":
      return [{ kind: "ready" }]
    case "session.input_transcript.delta":
      return str(event.delta) === "" ? [] : [{ kind: "speech-started" }, { kind: "user-text", text: str(event.delta), final: false }]
    case "session.output_transcript.delta":
      return str(event.delta) === "" ? [] : [{ kind: "assistant-text", text: str(event.delta) }]
    case "session.output_audio.delta":
      return str(event.delta) === "" ? [] : [{ kind: "audio", audio: str(event.delta) }]
    case "session.delegation.created": {
      const delegation = event.delegation
      if (!isObj(delegation) || delegation.target !== "client") return []
      return [{ kind: "delegation", id: str(delegation.id), request: isObj(delegation.x_task) ? str(delegation.x_task.text).trim().slice(0, TASK_MAX) : "" }]
    }
    case "info":
      return event.code === "output_audio_interrupted" ? [{ kind: "interrupted" }] : []
    case "response.done":
      return [{ kind: "response-done" }]
    case "error":
      return [errorOf(event.error)]
    case "session.closed":
      return [{ kind: "closed" }]
    default:
      return []
  }
}

function errorOf(raw: unknown): CallEvent {
  const e = isObj(raw) ? raw : {}
  return { kind: "error", code: str(e.code), message: str(e.message), ...(str(e.param) ? { param: str(e.param) } : {}) }
}

/** The text of the tool call's arguments (`{ request }`), or the raw text when it is not JSON. */
export function requestOf(args: string): string {
  try {
    const parsed: unknown = JSON.parse(args)
    if (isObj(parsed)) return (str(parsed.request) || str(parsed.task) || str(parsed.text)).trim()
  } catch {
    // not JSON: the text is the request
  }
  return args.trim()
}

/** The state after one event. `now` is the clock, for the call's duration. */
export interface CallState {
  readonly phase: CallPhase
  readonly muted: boolean
  readonly connectedAt: number | undefined
  readonly endedAt: number | undefined
  readonly heard: string
  readonly said: string
  /** The user's words since the last delegation (GPT-Live has no request text in its delegation event). */
  readonly sinceDelegation: string
  readonly error?: string
  readonly errorCode?: string
}

export const initialState = (): CallState => ({ phase: "connecting", muted: false, connectedAt: undefined, endedAt: undefined, heard: "", said: "", sinceDelegation: "" })

/** Keeps the end of a line, whole words when it can. */
export function tail(text: string, max = CALL_LINE_MAX, keepEnds = false): string {
  const collapsed = text.replace(/\s+/g, " ")
  const flat = keepEnds ? collapsed.replace(/^ /, "") : collapsed.trim()
  if (flat.length <= max) return flat
  const cut = flat.slice(flat.length - max)
  const space = cut.indexOf(" ")
  return "…" + (space > 0 && space < 24 ? cut.slice(space + 1) : cut)
}

export function reduce(state: CallState, event: CallEvent, now: number): CallState {
  if (state.phase === "ended") return state
  switch (event.kind) {
    case "created":
    case "item":
    case "committed":
    case "transcript-failed":
    case "tool":
      return state
    case "ready":
      return { ...state, phase: "listening", connectedAt: state.connectedAt ?? now }
    case "speech-started":
      return { ...state, phase: "hearing" }
    case "speech-stopped":
      return { ...state, phase: "thinking" }
    case "user-text": {
      // A final transcript is a whole line; a delta (GPT-Live) continues the current one until the model answers.
      const heard = event.final ? event.text : state.heard + event.text
      const since = event.final ? `${state.sinceDelegation} ${event.text}`.trim() : state.sinceDelegation + event.text
      return { ...state, heard: tail(heard, CALL_LINE_MAX, !event.final), sinceDelegation: since }
    }
    case "response-started":
      return { ...state, said: "", phase: state.phase === "hearing" ? state.phase : "thinking" }
    case "assistant-text":
      return { ...state, said: tail(state.said + event.text, CALL_LINE_MAX, true), phase: state.phase === "hearing" ? state.phase : "speaking" }
    case "audio":
      return state.phase === "hearing" || state.phase === "speaking" ? state : { ...state, phase: "speaking" }
    case "response-done":
      return { ...state, phase: state.phase === "hearing" ? state.phase : "listening" }
    case "interrupted":
      return state.phase === "speaking" || state.phase === "thinking" ? { ...state, phase: "listening" } : state
    case "delegation":
      return { ...state, sinceDelegation: "" }
    case "error":
      return event.code === BUSY_CODE ? end(state, now, busyText(), "busy") : { ...state, error: readable(event), errorCode: event.code || "error" }
    case "closed":
      return end(state, now)
  }
}

/** The state of a call that ended, with the reason when it failed. */
export function end(state: CallState, now: number, error?: string, errorCode?: string): CallState {
  return { ...state, phase: "ended", endedAt: now, ...(error !== undefined ? { error } : state.error !== undefined ? { error: state.error } : {}), ...(errorCode !== undefined ? { errorCode } : state.errorCode !== undefined ? { errorCode: state.errorCode } : {}) }
}

export const busyText = (): string => "The voice server already has a call."

/** An error of the server: its own short message, bounded, never anything that looks like a key. */
export function readable(event: { code: string; message: string }): string {
  const message = event.message.replace(/\s+/g, " ").trim().slice(0, 160)
  const safe = /(sk-|bearer\s|rtv\.bearer)/i.test(message) ? "" : message
  return safe || event.code || "The voice server reported an error."
}

export function snapshotOf(state: CallState, model: string, now: number): CallSnapshot {
  const base = state.connectedAt === undefined ? 0 : Math.max(0, (state.endedAt ?? now) - state.connectedAt)
  return {
    phase: state.phase,
    muted: state.muted,
    elapsedMs: base,
    heard: state.heard,
    said: state.said,
    model,
    ...(state.error !== undefined ? { error: state.error } : {}),
    ...(state.errorCode !== undefined ? { errorCode: state.errorCode } : {}),
  }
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

// ---------------------------------------------------------------------------
// Messages to the server
// ---------------------------------------------------------------------------

export interface CallSessionOptions {
  readonly protocol: CallProtocol
  /** The model id the server takes (`gpt-realtime-2.1`). */
  readonly model: string
  readonly voice?: string
  readonly instructions: string
  /** Functions after `delegate` (Realtime only: GPT-Live's client delegation has no function calling, see docs/CONFIG.md). */
  readonly tools?: readonly ToolDef[]
  /** Ask for the transcript of the person's speech (Realtime; GPT-Live always sends it). `languages`: ISO codes, the window's first. */
  readonly transcription?: { readonly model: string; readonly languages?: readonly string[] }
  /** Realtime only, passed through as given. */
  readonly turnDetection?: { readonly type: "server_vad" | "semantic_vad"; readonly silenceMs?: number }
  /** Realtime: false leaves `delegate` out (a voice that only talks and runs its own tools). Default true. */
  readonly delegate?: boolean
  /** Realtime: free parameters of the session (`voice.call.session`), laid under what apex sets (core/voice/persona.ts mergeSession). */
  readonly extra?: Record<string, unknown>
  /** Realtime: terms the transcription should hear right (hints, never required output). Only with `transcription`. */
  readonly keywords?: readonly string[]
}

export interface ToolDef {
  readonly type: "function"
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

/** The tool of the Realtime call: one function, the whole request in the person's words. */
export const DELEGATE_FUNCTION = {
  type: "function",
  name: DELEGATE_TOOL,
  description: "Ask the person's OpenCode session to do something (read or change files, run commands, search, answer a question about the project or the computer). The result comes back later as a message.",
  parameters: { type: "object", properties: { request: { type: "string", description: "What the person asked for, in their own words. Add nothing they did not say." } }, required: ["request"] },
} as const

/** Built-in extras the person can switch on: they act on the call itself, no session involved. */
export const HANG_UP_TOOL = "hang_up"
export const MUTE_TOOL = "mute"
export const HANG_UP_FUNCTION: ToolDef = { type: "function", name: HANG_UP_TOOL, description: "End the call, when the person says goodbye or asks to hang up.", parameters: { type: "object", properties: {} } }
export const MUTE_FUNCTION: ToolDef = {
  type: "function",
  name: MUTE_TOOL,
  description: "Mute or unmute the person's microphone, only when they ask for it. They unmute from the window.",
  parameters: { type: "object", properties: { muted: { type: "boolean", description: "true to mute (the default), false to unmute." } } },
}

/** `es-ES` → `es`: the ISO 639-1 code the transcription model takes. "" when the window's language is not a plain code. */
export const langCode = (lang: string): string => (/^[a-z]{2,3}(?=$|[-_])/i.exec(lang)?.[0] ?? "").toLowerCase()

/** gpt-transcribe and gpt-live-transcribe take `languages` (a list); older models (`whisper-1`, `gpt-4o-transcribe`) take one `language`. */
export function transcriptionOf(options: NonNullable<CallSessionOptions["transcription"]>, keywords: readonly string[] = []): Obj {
  const languages = options.languages ?? []
  const family = /^gpt-(live-)?transcribe(\b|$)/.test(options.model)
  // OpenAI's Realtime transcription takes `keywords` (a list of one-line terms, hints) for the gpt-transcribe family and `prompt` (text) for older models.
  const hints = keywords.length === 0 ? {} : family ? { keywords: [...keywords] } : { prompt: `Terms: ${keywords.join(", ")}.` }
  if (languages.length === 0) return { model: options.model, ...hints }
  return family ? { model: options.model, languages: [...languages], ...hints } : { model: options.model, language: languages[0], ...hints }
}

/** Messages sent right after the socket opens (Live: at once; Realtime: after `session.created`). */
export function openMessages(options: CallSessionOptions): Obj[] {
  if (options.protocol === "openai-live") {
    return [{ type: "session.start", session: { model: options.model, instructions: options.instructions, delegation: { type: "client" }, ...(options.voice ? { audio: { output: { voice: options.voice } } } : {}) } }]
  }
  // `delegate` is first and cannot be replaced (`delegate: false` takes it away, 2.4.42).
  const tools = [...(options.delegate === false ? [] : [DELEGATE_FUNCTION as ToolDef]), ...(options.tools ?? []).filter((tool) => tool.name !== DELEGATE_TOOL)]
  const input = {
    ...(options.transcription ? { transcription: transcriptionOf(options.transcription, options.keywords) } : {}),
    ...(options.turnDetection ? { turn_detection: { type: options.turnDetection.type, ...(options.turnDetection.type === "server_vad" && options.turnDetection.silenceMs ? { silence_duration_ms: options.turnDetection.silenceMs } : {}) } } : {}),
  }
  const audio = { ...(Object.keys(input).length > 0 ? { input } : {}), ...(options.voice ? { output: { voice: options.voice } } : {}) }
  const own: Obj = { type: "realtime", instructions: options.instructions, ...(tools.length > 0 ? { tools, tool_choice: "auto" } : {}), ...(Object.keys(audio).length > 0 ? { audio } : {}) }
  return [{ type: "session.update", session: mergeSession(own, options.extra) }]
}

/** The vocabulary changed in a running call (Realtime): only the instructions and the transcription hints. Nothing restarts, no response is asked for. */
export function vocabularyMessage(options: CallSessionOptions): Obj | undefined {
  if (options.protocol !== "openai-realtime") return undefined
  return {
    type: "session.update",
    session: { type: "realtime", instructions: options.instructions, ...(options.transcription ? { audio: { input: { transcription: transcriptionOf(options.transcription, options.keywords) } } } : {}) },
  }
}

export function audioMessage(protocol: CallProtocol, base64: string): Obj {
  return protocol === "openai-live" ? { type: "session.input_audio.append", audio: base64 } : { type: "input_audio_buffer.append", audio: base64 }
}

export function muteMessage(protocol: CallProtocol, muted: boolean): Obj | undefined {
  return protocol === "openai-live" ? { type: muted ? "session.input_audio.mute" : "session.input_audio.unmute" } : undefined
}

export function closeMessage(protocol: CallProtocol): Obj | undefined {
  return protocol === "openai-live" ? { type: "session.close" } : undefined
}

/**
 * A text the call says word for word: the wait lines and the session's answer, which the session already wrote to be heard.
 * The voice model does not retell it: a small one changes numbers.
 */
export function sayMessages(protocol: CallProtocol, delegationID: string | null, line: string): Obj[] {
  if (protocol === "openai-live") return [{ type: "session.commentary.append", delegation_id: delegationID, content: line }]
  return [{ type: "response.create", response: { tool_choice: "none", instructions: `Say exactly this and nothing else, and call no function: ${line}` } }]
}

/** Over WebRTC the first words on a request are its answer, unless they begin like this (OpenCode's mobile app says it the same way). */
export const PROGRESS_LEAD = "Status update, not the result:"

/** A line about work that goes on. */
export const progressMessages = (protocol: CallProtocol, delegationID: string, line: string, quiet = false): Obj[] => sayMessages(protocol, delegationID, quiet ? `${PROGRESS_LEAD} ${line}` : line)

/** Tells the server where the person stopped hearing an answer (Realtime only). */
export const truncateMessage = (itemId: string, contentIndex: number, audioEndMs: number): Obj => ({ type: "conversation.item.truncate", item_id: itemId, content_index: contentIndex, audio_end_ms: audioEndMs })

/** A note for the voice model's context (a system message with an id of ours, so it can be taken out again). */
export const noteMessage = (id: string, text: string): Obj => ({ type: "conversation.item.create", item: { id, type: "message", role: "system", content: [{ type: "input_text", text }] } })

/** Takes an item out of the voice model's conversation. */
export const forgetMessage = (id: string): Obj => ({ type: "conversation.item.delete", item_id: id })

/** Right after a Realtime delegation: the tool call needs an output, and then the voice says it is on it. */
export function delegationAck(protocol: CallProtocol, callID: string, line: string): Obj[] {
  if (protocol === "openai-live") return []
  return [
    { type: "conversation.item.create", item: { type: "function_call_output", call_id: callID, output: "Sent to the session. The result arrives later as a message." } },
    ...sayMessages(protocol, callID, line),
  ]
}

// ---------------------------------------------------------------------------
// Delegation: the session's answer, shortened to be spoken
// ---------------------------------------------------------------------------

interface MessageLike {
  readonly type?: unknown
  readonly id?: unknown
  readonly text?: unknown
  readonly payload?: { readonly text?: unknown }
  readonly time?: { readonly created?: unknown }
  readonly content?: ReadonlyArray<{ type?: unknown; text?: unknown; name?: unknown; tool?: unknown; state?: { status?: unknown } }>
}

/** The list the server returns, whatever its wrapper (`[..]`, `{ data: [..] }`, `{ items: [..] }`), oldest first when times are present. */
export function messagesOf(body: unknown): MessageLike[] {
  const raw = Array.isArray(body) ? body : isObj(body) ? (Array.isArray(body.data) ? body.data : Array.isArray(body.items) ? body.items : isObj(body.data) && Array.isArray(body.data.items) ? body.data.items : []) : []
  const list = raw.filter(isObj) as MessageLike[]
  const times = list.map((m) => (typeof m.time?.created === "number" ? m.time.created : undefined))
  if (times.length > 1 && times.every((t) => t !== undefined)) return [...list].sort((a, b) => (a.time!.created as number) - (b.time!.created as number))
  return list
}

/**
 * Where the session is with a request: the last assistant text after our prompt, and whether it has settled: no tool
 * running, and either an `idle` entry came after the prompt or the text did not change for `stable` reads in a row
 * (the caller counts them).
 */
export function progressOf(messages: readonly MessageLike[], sent: string): { found: boolean; text: string; running: boolean; idleAfter: boolean; tool: string } {
  let at = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    const text = m.type === "user" ? str(m.text) || str(m.payload?.text) : ""
    if (text !== "" && text.trim() === sent.trim()) {
      at = i
      break
    }
  }
  if (at < 0) return { found: false, text: "", running: false, idleAfter: false, tool: "" }
  let text = ""
  let running = false
  let idleAfter = false
  let tool = ""
  for (let i = at + 1; i < messages.length; i++) {
    const m = messages[i]!
    if (m.type === "idle") {
      // The turn of our request ended here: what follows answers another prompt (a second request waiting in the queue).
      idleAfter = true
      break
    }
    if (m.type !== "assistant" || !Array.isArray(m.content)) continue
    const parts = m.content
    running = parts.some((p) => p?.type === "tool" && (p.state?.status === "running" || p.state?.status === "pending"))
    const last = parts.findLast((p) => p?.type === "tool")
    tool = last ? str(last.name) || str(last.tool) || "tool" : ""
    const said = parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text as string).join("\n").trim()
    if (said !== "") text = said
  }
  return { found: true, text, running, idleAfter, tool }
}

/** The last thing the session said, wherever its request is: a long job pushes the request out of the messages read. */
export function lastSaid(messages: readonly MessageLike[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.type === "user") return ""
    if (m.type !== "assistant" || !Array.isArray(m.content)) continue
    const said = m.content.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text as string).join("\n").trim()
    if (said !== "") return said
  }
  return ""
}

/** Reads needed with an unchanged text before it counts as the final answer when no `idle` entry shows. */
export const STABLE_READS = 3

export function settled(progress: { found: boolean; text: string; running: boolean; idleAfter: boolean }, unchangedReads: number): boolean {
  if (!progress.found) return false
  // An ended turn is final even with no text (the model failed): the call says so instead of waiting in silence.
  if (progress.idleAfter) return true
  return !progress.running && progress.text !== "" && unchangedReads >= STABLE_READS
}

/** What to tell the call when the session cannot answer. */
export function failureSpeech(lang: string): string {
  return /^es\b/i.test(lang) ? "No pude completar esa petición en la sesión." : "I could not complete that request in the session."
}
