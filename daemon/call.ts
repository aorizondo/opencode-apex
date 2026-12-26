/**
 * Voice call of the daemon (2.4.20): owns the microphone, the speakers and the WebSocket to the voice server, so the
 * Desktop window only sends start / stop / mute and polls the state (the window cannot stream audio: its capture
 * returns the clip only at the end, and its VM is too slow to decode audio chunks).
 *
 *   - One call at a time (`start` while one runs answers `in-call`). The voice server also allows one: its refusal is `busy`.
 *   - Audio: `parecord` and `pacat` at 24 kHz mono s16 (PulseAudio or PipeWire), through the injectable `CallAudio`. The
 *     playback buffer is small (50 ms); barge-in kills and restarts `pacat`, which drops everything queued at once.
 *   - Mute keeps sending silence (the server's timeline goes on, and a delegated result can still be spoken).
 *   - What the person says that is work is a delegation: it is queued for the plugin (`state` drains it), which sends it to the
 *     OpenCode session as a user prompt and brings the shortened answer back with `result`.
 *   - The plugin polls `state`; if nobody polls for WATCHDOG_MS (window closed, plugin reloaded) the call hangs up.
 *   - The key of the voice server comes from core/voice/call-config.ts and never leaves this module: not in a reply, a log or an error.
 */

import { spawn as nodeSpawn, spawnSync, type ChildProcess } from "node:child_process"
import { Buffer } from "node:buffer"
import {
  BUSY_CODE,
  CALL_RATE,
  DELEGATE_TOOL,
  HANG_UP_FUNCTION,
  HANG_UP_TOOL,
  MUTE_FUNCTION,
  MUTE_TOOL,
  audioMessage,
  busyText,
  closeMessage,
  delegationAck,
  end,
  initialState,
  langCode,
  mapLive,
  mapRealtime,
  muteMessage,
  forgetMessage,
  openMessages,
  readable,
  reduce,
  sayMessages,
  snapshotOf,
  tail,
  type CallEvent,
  type CallProtocol,
  type CallSessionOptions,
  type CallSnapshot,
  type CallState,
  type ToolDef,
} from "../core/voice/call.js"
import { callInstructions, GREETING, longWorkLine, quietLine, startLine, withExtra } from "../core/voice/spoken.js"
import type { CallTarget, ResolveResult } from "../core/voice/call-config.js"
import { holdLine, mouthInstructions } from "../core/voice/brain.js"

/** 40 ms of pcm16 mono 24 kHz. */
export const FRAME_BYTES = (CALL_RATE * 2 * 40) / 1000
export const CONNECT_TIMEOUT_MS = 20_000
/** A microphone with no sound at all for this long is taken for dead. */
export const SILENT_MIC_MS = 4000
/** After the warning. */
const LAST_CHANCE_MS = 15_000
const BYE_MAX_MS = 10_000
const STUCK_MS = 120_000
/** 160 ms: the pop of a Bluetooth microphone lasts 100. */
const POP_FRAMES = 4
/** The tone, the greeting and the delay of a Bluetooth output. */
const GREETING_MS = 2500
/** The window shows a silent microphone after this long. */
const MIC_QUIET_MS = 600
/** Up to 30 s of speech kept while the server gets ready (frames of 40 ms). */
const EARLY_FRAMES = 750
export const WATCHDOG_MS = 25_000
export const MAX_CALL_MS = 55 * 60_000

export interface CallAudio {
  /** Starts the microphone (again, with another source); `onFrame` gets frames of FRAME_BYTES. Throws when no program or no device. */
  startCapture(onFrame: (pcm: Uint8Array) => void, source?: string): void
  /** Another microphone to try when the default one gives no sound. */
  otherMic?(): string | undefined
  /** Queues pcm16 for the speakers. */
  play(pcm: Uint8Array): void
  /** Drops everything queued and playing, at once. */
  flush(): void
  stop(): void
}

export interface CallSocket {
  send(text: string): void
  close(): void
}

export interface SocketHandlers {
  open(): void
  message(text: string): void
  /** `denied`: the server refused the upgrade with this HTTP status (429 = busy). */
  close(info: { code: number; status?: number }): void
}

export interface CallConfig {
  readonly enabled: boolean
  readonly model: string
  readonly voice?: string
  readonly instructions?: string
  /** The voice model's whole prompt, already read (voice.call.prompt): it replaces apex's own, `instructions` still follows it. */
  readonly prompt?: string
  /** Functions after `delegate` (Realtime): `hang_up` and `mute` act on the call; a custom one is handed over like a delegation. */
  readonly tools?: { readonly hangUp?: boolean; readonly mute?: boolean; readonly custom?: ReadonlyArray<{ readonly name: string; readonly description: string; readonly parameters?: Record<string, unknown> }> }
  /** Realtime: ask for the transcript of the person's speech. Unset: asked, with the default model and the call's language. */
  readonly transcription?: { readonly enabled?: boolean; readonly model?: string; readonly languages?: readonly string[] }
  readonly turnDetection?: { readonly type?: "server_vad" | "semantic_vad"; readonly silenceMs?: number }
  readonly source?: string
  /** Another model decides (core/voice/brain.ts): the voice one passes everything on. */
  readonly brain?: boolean
  /** Silence before the call asks whether the person is there (0: never). */
  readonly silenceMs?: number
  /** Work under way with nobody talking, before the call hangs up and leaves it running (0: never). */
  readonly workMs?: number
}

export interface CallDeps {
  config(): Promise<CallConfig>
  resolve(ref: string): ResolveResult
  audio(): CallAudio
  socket(target: CallTarget, handlers: SocketHandlers): CallSocket
  now(): number
  /** The watchdog's check interval (default 5 s); tests shorten it. */
  tickMs?: number
  /** Optional: one line per notable moment, for the end-to-end timings. Never carries text or keys. */
  trace?(what: string): void
  /** A problem with the person's settings, said once per process (never carries text of the call). */
  warn?(what: string): void
  /** How long a delegation may wait for the transcript of the person's words (default LATE_WORDS_MS). */
  readonly lateMs?: number
  /** How long the brain's filler waits for the brain's own answer (default HOLD_DELAY_MS). */
  readonly holdMs?: number
  readonly silentMicMs?: number
}

export type StartReply = { ok: true } | { error: string; code: string }

export interface Delegation {
  readonly id: string
  readonly request: string
  /** `request` is the person's own transcribed words. False: only the voice model's reading of them (or nothing came through): never enough to answer a permission. */
  readonly heard: boolean
  /** What the voice model understood, when it is not the same. */
  readonly reading?: string
  /** A custom tool the voice model called: its name and arguments (parsed when they were JSON). The brain or the session decides what it means. */
  readonly tool?: { readonly name: string; readonly arguments: unknown }
}

export interface StateReply {
  readonly snapshot: CallSnapshot | null
  /** New delegations since the last read (drained). */
  readonly delegations: readonly Delegation[]
}

export interface CallManager {
  start(request: { lang: string }): Promise<StartReply>
  stop(): void
  mute(muted: boolean): boolean
  state(): StateReply
  /** The session's spoken answer for a delegation. False when there is no such call or delegation. */
  result(id: string, spoken: string): boolean
  /** Something to say that answers no request (the brain's words, a question of a session). */
  say(line: string): boolean
  /** Says goodbye and hangs up when it has been heard. */
  bye(line: string): boolean
  /** A line while the session works. False when it is not the moment (someone is talking, or a result waits): ask again later. */
  progress(id: string, line: string): boolean
  /** The model the config names and whether it resolves, with no secret: for the composer's icon. */
  status(): Promise<{ enabled: boolean; available: boolean; code?: string; error?: string; name?: string; protocol?: CallProtocol }>
  active(): boolean
}

interface Call {
  readonly target: CallTarget
  readonly lang: string
  readonly brain: boolean
  state: CallState
  socket?: CallSocket
  audio?: CallAudio
  captured: boolean
  /** The microphone gave real sound: a Bluetooth one sends a second or more of nothing while it wakes up. */
  live: boolean
  /** The last frame that was not dead silence: a working microphone always has some noise. */
  lastSound: number
  /** Frames still to drop: a microphone that slept (Bluetooth) wakes up with a loud pop, which is not a voice. */
  pop: number
  /** Until then nothing cuts the greeting: the person has not heard yet that somebody answered. */
  greetingUntil: number
  /** The server took the session. */
  ready: boolean
  /** What the person said before the session was ready; it is sent then, so the first words are not lost. */
  readonly early: Buffer[]
  /** Audio played since the last flush. */
  playing: boolean
  /** After a barge-in, the old response's audio is dropped until the next response starts. */
  dropping: boolean
  readonly delegations: Delegation[]
  readonly seen: Set<string>
  readonly open: Array<Record<string, unknown>>
  lastPoll: number
  timers: ReturnType<typeof setTimeout>[]
  closing: boolean
  /** What the voice model still has to say, one response each: a server refuses a response while another is being made. */
  readonly outbox: Array<Array<Record<string, unknown>>>
  /** A response was asked for or is being made. */
  responding: boolean
  /** The messages of the response asked for, until the server starts it. */
  asked: Array<Record<string, unknown>> | undefined
  lastEvent: number
  /** When the audio received so far has finished playing. */
  playUntil: number
  /** Requests whose answer has not come back. */
  readonly pending: Set<string>
  /** When the person last said words (a noise is not words), or got an answer. */
  lastTalk: number
  /** How many of the lines for a silent person were said; the last one is the goodbye. */
  nudges: number
  /** What the first `session.update` asked for, so it can be asked again without what the server refuses. */
  session: CallSessionOptions
  retried: boolean
  /** Names of the functions the voice model has besides `delegate`. */
  readonly direct: ReadonlySet<string>
  readonly custom: ReadonlySet<string>
  /** Turns committed whose transcript has not arrived (Realtime), by the time they were committed. */
  readonly transcribing: Map<string, number>
  /** The server sends the person's words as transcripts: Live always, Realtime when asked and not refused. */
  expectWords: boolean
  /** Delegations waiting a moment for the person's words. */
  readonly held: Held[]
  /** The voice model's conversation, oldest first: with a brain only the end of it is kept (the brain holds the rest). */
  readonly items: Array<{ id: string; itemType: string }>
  /** When the call last said something. */
  spokeAt: number
  /** The goodbye was said: hang up when it has been heard. */
  bye?: { at: number; error?: string; code?: string }
}

interface Held {
  readonly id: string
  readonly request: string
  readonly tool?: Delegation["tool"]
  readonly deadline: number
  timer?: ReturnType<typeof setTimeout>
}

/** The most a delegation waits for the transcript of the person's words, which is made apart from the answer and can come after the tool call. */
export const LATE_WORDS_MS = 1500
/** GPT-Live sends words in pieces: this long without a new piece and they are all there. */
const LIVE_GAP_MS = 400
const MAX_TOOL_ARGS = 2000
/** With a brain, the "one moment" filler waits this long for the brain's own answer. */
export const HOLD_DELAY_MS = 1500
/** With a brain, the voice model keeps about this many items of the conversation; older ones are deleted once more than KEEP_MAX pile up. */
export const KEEP_ITEMS = 10
export const KEEP_MAX = 18
/** The default transcription model: what the docs name for Realtime sessions (realtime-transcription.md). */
export const DEFAULT_TRANSCRIPTION_MODEL = "gpt-transcribe"

/** With no event for this long, a turn that never got its answer (a cough, an empty transcript) stops holding the outbox. */
const STALE_TURN_MS = 6000
const STALE_RESPONSE_MS = 20_000

const send = (call: Call, message: Record<string, unknown> | undefined): void => {
  if (message) call.socket?.send(JSON.stringify(message))
}

/** The functions after `delegate`, from the settings. A custom tool cannot take the name of `delegate` or of a built-in one. */
export function toolsOf(cfg: CallConfig): ToolDef[] {
  const reserved = new Set([DELEGATE_TOOL, HANG_UP_TOOL, MUTE_TOOL])
  const custom: ToolDef[] = (cfg.tools?.custom ?? []).filter((tool) => !reserved.has(tool.name)).map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.parameters ?? { type: "object", properties: {} } }))
  return [...(cfg.tools?.hangUp ? [HANG_UP_FUNCTION] : []), ...(cfg.tools?.mute ? [MUTE_FUNCTION] : []), ...custom]
}

/** A tool call's arguments: the JSON they hold, or the text; never more than MAX_TOOL_ARGS characters. */
function parsedArgs(args: string): unknown {
  const text = args.slice(0, MAX_TOOL_ARGS)
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

export function createCallManager(deps: CallDeps): CallManager {
  let current: Call | undefined
  let last: { snapshot: CallSnapshot } | undefined
  let starting = false
  let model = ""
  let warnedPrompt = false

  const snapshot = (call: Call): CallSnapshot => ({
    ...snapshotOf(call.state, call.target.name, deps.now()),
    ...(call.state.phase !== "ended" && deps.now() - call.lastSound > MIC_QUIET_MS ? { micSilent: true } : {}),
  })

  function teardown(call: Call): void {
    for (const t of call.timers) clearTimeout(t)
    call.timers = []
    try {
      call.audio?.stop()
    } catch {
      // already gone
    }
    try {
      call.socket?.close()
    } catch {
      // already closed
    }
    call.audio = undefined
  }

  /** Ends the call for good: state, process, socket. The last snapshot stays for one more read. */
  function finish(call: Call, error?: string, code?: string): void {
    if (call.state.phase !== "ended") call.state = end(call.state, deps.now(), error, code)
    teardown(call)
    last = { snapshot: snapshot(call) }
    if (current === call) current = undefined
    deps.trace?.("ended")
  }

  /** Queues one response for Realtime; GPT-Live orders its own speech. */
  function say(call: Call, messages: Array<Record<string, unknown>>): void {
    call.spokeAt = deps.now()
    if (call.target.protocol === "openai-live") for (const message of messages) send(call, message)
    else {
      call.outbox.push(messages)
      flushOutbox(call)
    }
  }

  function flushOutbox(call: Call): void {
    if (call.state.phase === "ended" || call.outbox.length === 0) return
    const idle = deps.now() - call.lastEvent
    if (call.responding && idle < STALE_RESPONSE_MS) return
    if (call.state.phase === "hearing" || (call.state.phase === "thinking" && idle < STALE_TURN_MS)) return
    const messages = call.outbox.shift()!
    call.responding = true
    call.asked = messages
    call.lastEvent = deps.now()
    for (const message of messages) send(call, message)
  }

  /** A request from the voice model (a delegation or a custom tool): acknowledged now, handed to the plugin with the person's words once they are there. */
  function accept(call: Call, id: string, request: string, tool?: Delegation["tool"]): void {
    call.seen.add(id)
    call.pending.add(id)
    // The tool's output now; the response that says "on it" once the one that made the call is over.
    const [output, ...rest] = delegationAck(call.target.protocol, id, (call.brain ? holdLine : startLine)(call.lang, call.seen.size - 1))
    send(call, output)
    if (call.brain && rest.length > 0) {
      // With a brain the filler waits a moment: when the brain answers before, the person hears one answer, not two (2.4.37).
      const at = deps.now()
      const timer = setTimeout(() => {
        if (call.state.phase !== "ended" && call.pending.has(id) && call.spokeAt <= at) say(call, rest)
      }, deps.holdMs ?? HOLD_DELAY_MS)
      call.timers.push(timer)
    } else if (rest.length > 0) say(call, rest)
    if (!wordsComing(call)) return release(call, { id, request, ...(tool ? { tool } : {}), deadline: 0 })
    const deadline = deps.now() + (deps.lateMs ?? LATE_WORDS_MS)
    // Out of time: the turns still waited for are given up, so they do not hold the next request too.
    const timer = setTimeout(() => (call.transcribing.clear(), release(call, held)), deps.lateMs ?? LATE_WORDS_MS)
    const held: Held = { id, request, ...(tool ? { tool } : {}), deadline, timer }
    call.held.push(held)
    call.timers.push(timer)
  }

  /** A turn that never got its transcript (noise) stops counting after a while. */
  function pendingWords(call: Call): boolean {
    for (const [id, at] of call.transcribing) if (deps.now() - at > STALE_TURN_MS * 2) call.transcribing.delete(id)
    return call.transcribing.size > 0
  }

  /** The transcript is made apart from the answer: a turn committed and not transcribed yet, or no words at all so far, means they are still on their way. */
  const wordsComing = (call: Call): boolean => pendingWords(call) || (call.expectWords && call.state.sinceDelegation.trim() === "")

  /** Hands a request to the plugin: the person's words since the last one when there are any (the model's version is only a hint). */
  function release(call: Call, held: Held): void {
    const at = call.held.indexOf(held)
    if (at >= 0) call.held.splice(at, 1)
    clearTimeout(held.timer)
    if (call.state.phase === "ended") return
    const words = tail(call.state.sinceDelegation, 1200)
    call.state = { ...call.state, sinceDelegation: "" }
    const reading = held.request !== "" && held.request.toLowerCase() !== words.toLowerCase() ? held.request : ""
    const tool = held.tool ? { tool: held.tool } : {}
    call.delegations.push(words === "" ? { id: held.id, request: held.request, heard: false, ...tool } : { id: held.id, request: words, heard: true, ...(reading ? { reading } : {}), ...tool })
  }

  /** Words arrived (or a transcript failed): the requests that waited for them go now, GPT-Live's after a short gap in its stream. */
  function settle(call: Call, pieces = false): void {
    for (const held of [...call.held]) {
      if (pieces) {
        clearTimeout(held.timer)
        held.timer = setTimeout(() => release(call, held), Math.max(0, Math.min(held.deadline - deps.now(), LIVE_GAP_MS)))
        call.timers.push(held.timer)
      } else if (!pendingWords(call)) release(call, held)
    }
  }

  /** Asks the session again without what the server seems to refuse. True when it did. */
  function retry(call: Call, event: { message: string; param?: string }): boolean {
    const text = `${event.param ?? ""} ${event.message}`
    const dropTurn = call.session.turnDetection !== undefined && /turn.?detection|silence/i.test(text)
    const dropWords = call.session.transcription !== undefined && (/transcri|language/i.test(text) || !dropTurn)
    if (!dropTurn && !dropWords) return false
    call.retried = true
    if (dropWords) call.expectWords = false
    const next: { -readonly [K in keyof CallSessionOptions]: CallSessionOptions[K] } = { ...call.session }
    if (dropWords) delete next.transcription
    if (dropTurn) delete next.turnDetection
    call.session = next
    for (const message of openMessages(call.session)) send(call, message)
    deps.trace?.("retry")
    return true
  }

  function apply(call: Call, event: CallEvent): void {
    if (event.kind === "item") {
      // Bookkeeping only: it is no sign of life of a turn.
      if (call.brain && !call.items.some((i) => i.id === event.id)) call.items.push({ id: event.id, itemType: event.itemType })
      prune(call)
      return
    }
    deps.trace?.(`event:${event.kind}`)
    call.lastEvent = deps.now()
    const protocol = call.target.protocol
    // GPT-Live has no "response started": the first sound or word after the person spoke is it.
    if (protocol === "openai-live" && call.state.phase === "hearing" && (event.kind === "audio" || event.kind === "assistant-text"))
      call.state = reduce({ ...call.state, phase: "thinking" }, { kind: "response-started" }, deps.now())
    switch (event.kind) {
      case "created":
        // Realtime: the session is configured once it exists (the voice route must come before any audio).
        for (const message of call.open) send(call, message)
        call.open.length = 0
        break
      case "ready":
        call.ready = true
        begin(call)
        return
      case "speech-started":
        // Barge-in: what is playing stops now, and the old answer's remaining audio is dropped.
        if (deps.now() < call.greetingUntil) break
        if (call.playing) {
          call.audio?.flush()
          call.playing = false
          call.playUntil = 0
          deps.trace?.("flush")
        }
        // GPT-Live stops its own answer when the person speaks and never says when the next one starts, so nothing is dropped there.
        call.dropping = protocol !== "openai-live"
        break
      case "response-started":
        call.dropping = false
        call.responding = true
        call.asked = undefined
        break
      case "response-done":
        call.responding = false
        break
      case "committed":
        call.transcribing.set(event.id, deps.now())
        break
      case "transcript-failed":
        call.transcribing.delete(event.id)
        call.state = reduce(call.state, event, deps.now())
        settle(call)
        return
      case "user-text":
        if (event.id) call.transcribing.delete(event.id)
        if (/\p{L}|\p{N}/u.test(event.text)) {
          call.lastTalk = deps.now()
          call.nudges = 0
          call.bye = undefined
        }
        call.state = reduce(call.state, event, deps.now())
        settle(call, protocol === "openai-live")
        flushOutbox(call)
        return
      case "audio":
        if (!call.dropping && call.audio) {
          const pcm = new Uint8Array(Buffer.from(event.audio, "base64"))
          call.audio.play(pcm)
          call.playUntil = Math.max(call.playUntil, deps.now()) + pcm.length / ((CALL_RATE * 2) / 1000)
          call.playing = true
        }
        break
      case "delegation":
        if (call.seen.has(event.id)) return
        accept(call, event.id, event.request)
        // The words may still be on their way: the state keeps them until the request is released.
        flushOutbox(call)
        return
      case "tool": {
        if (call.seen.has(event.id)) return
        const args = parsedArgs(event.args)
        if (call.custom.has(event.name)) {
          accept(call, event.id, "", { name: event.name, arguments: args })
          break
        }
        call.seen.add(event.id)
        const output = (text: string): void => send(call, { type: "conversation.item.create", item: { type: "function_call_output", call_id: event.id, output: text } })
        if (event.name === HANG_UP_TOOL && call.direct.has(event.name)) {
          output("Hanging up.")
          call.pending.clear()
          call.bye = { at: deps.now() }
          say(call, sayMessages(protocol, null, quietLine(call.lang, 2, false)))
        } else if (event.name === MUTE_TOOL && call.direct.has(event.name)) {
          const muted = !(typeof args === "object" && args !== null && (args as { muted?: unknown }).muted === false)
          call.state = { ...call.state, muted }
          output(muted ? "Muted." : "Unmuted.")
        } else output("There is no such function.")
        break
      }
      case "error":
        // A deletion of an item that is already gone: nothing to tell the person.
        if (/\bitem\b/i.test(event.message) && /delet|not found|does not exist|no such/i.test(event.message)) return
        if (event.code === BUSY_CODE) {
          call.state = reduce(call.state, event, deps.now())
          finish(call, busyText(), "busy")
          return
        }
        // Refused because the server had started an answer of its own: ask again when that one ends.
        if (/active_response/.test(event.code) && call.asked) {
          call.outbox.unshift(call.asked.filter((m) => m.type === "response.create"))
          call.asked = undefined
          call.responding = true
          return
        }
        // The session was refused, most likely for one of the optional fields (transcription, turn detection): ask once more without it.
        if (!call.ready && !call.retried && retry(call, event)) return
        break
      case "closed":
        call.state = reduce(call.state, event, deps.now())
        finish(call)
        return
      default:
        break
    }
    call.state = reduce(call.state, event, deps.now())
    flushOutbox(call)
  }

  /**
   * With a brain the voice model only passes words on, and the brain keeps the state: a long conversation of fillers and
   * one-line answers only teaches it to repeat itself and slows it down. Past KEEP_MAX items the oldest go, never
   * leaving the output of a function call without its call.
   */
  function prune(call: Call): void {
    if (!call.brain || call.responding || call.items.length <= KEEP_MAX) return
    let cut = call.items.length - KEEP_ITEMS
    while (cut < call.items.length && call.items[cut]!.itemType === "function_call_output") cut++
    for (const item of call.items.splice(0, cut)) send(call, forgetMessage(item.id))
  }

  /** The call listens once the server is ready and the microphone sounds; only then is it "answered": a tone and a greeting. */
  function begin(call: Call): void {
    if (!call.ready || !call.live || call.state.connectedAt !== undefined) return
    call.state = reduce(call.state, { kind: "ready" }, deps.now())
    const talking = call.early.filter((pcm) => loud(pcm)).length >= 5
    while (call.early.length > 0) send(call, audioMessage(call.target.protocol, Buffer.concat(call.early.splice(0, 10)).toString("base64")))
    call.audio?.play(READY_TONE)
    // Whoever is already talking gets an answer, not a greeting over their words.
    if (!talking) call.greetingUntil = deps.now() + GREETING_MS
    if (!talking) say(call, sayMessages(call.target.protocol, null, GREETING))
    deps.trace?.("listening")
  }

  /** A call left open spends money with nobody on it: ask, warn, say goodbye and hang up. */
  function checkSilence(call: Call, silenceMs: number, workMs: number): void {
    if (call.state.connectedAt === undefined) return
    const now = deps.now()
    const free = !call.responding && call.outbox.length === 0 && now >= call.playUntil
    if (call.bye) {
      // Heard to the end, or the server never said it.
      if ((free && call.playUntil > call.bye.at) || now - call.bye.at > BYE_MAX_MS) hangup(call, call.bye.error, call.bye.code)
      return
    }
    const goodbye = (line: string, error: string, code: string): void => {
      call.bye = { at: now, error, code }
      say(call, sayMessages(call.target.protocol, null, line))
    }
    if (call.pending.size > 0) {
      if (workMs > 0 && now - call.lastTalk > workMs) goodbye(longWorkLine(call.lang), "The call ended to save cost. The work goes on in the session.", "long-work")
      return
    }
    if (silenceMs === 0) return
    const quiet = now - Math.max(call.lastTalk, call.state.connectedAt, call.playUntil)
    const over = "The call ended because nobody was talking."
    // A noise can keep the server "hearing" for ever: past this, hang up without a word.
    if (quiet > silenceMs * 2 + STUCK_MS) return hangup(call, over, "silence")
    if (!free || call.state.phase !== "listening" || quiet < (call.nudges === 2 ? Math.min(silenceMs, LAST_CHANCE_MS) : silenceMs)) return
    const line = quietLine(call.lang, call.nudges, call.state.muted)
    if (++call.nudges > 2) goodbye(line, over, "silence")
    else say(call, sayMessages(call.target.protocol, null, line))
  }

  function startAudio(call: Call): void {
    if (call.captured || call.state.phase === "ended") return
    call.captured = true
    const audio = deps.audio()
    call.audio = audio
    void deps.config().then((cfg) => {
      if (current !== call) return
      const onFrame = (frame: Uint8Array): void => {
        if (call.state.phase === "ended") return
        if (frame.some((byte) => byte !== 0)) {
          call.lastSound = deps.now()
          if (call.pop > 0 && call.pop-- > 0) return
          call.live = true
        } else if (!call.live) {
          call.pop = POP_FRAMES
          return
        }
        const data = Buffer.from(call.state.muted ? new Uint8Array(frame.length) : frame)
        if (call.state.connectedAt !== undefined) return send(call, audioMessage(call.target.protocol, data.toString("base64")))
        call.early.push(data)
        if (call.early.length > EARLY_FRAMES) call.early.shift()
        begin(call)
      }
      const open = (source?: string): boolean => {
        try {
          audio.startCapture(onFrame, source)
          return true
        } catch {
          finish(call, "The microphone could not start (is PulseAudio or PipeWire running?).", "mic")
          return false
        }
      }
      const giveUp = (): void => {
        if (current === call && !call.live) finish(call, "The microphone gives no sound. Check which one is selected and that it is not muted.", "silent-mic")
      }
      if (!open(cfg.source)) return
      const silence = deps.silentMicMs ?? SILENT_MIC_MS
      call.timers.push(
        setTimeout(() => {
          if (current !== call || call.live) return
          const other = cfg.source ? undefined : audio.otherMic?.()
          if (other === undefined) return giveUp()
          deps.trace?.("other-mic")
          if (open(other)) call.timers.push(setTimeout(giveUp, silence))
        }, silence),
      )
    })
  }

  return {
    active: () => current !== undefined || starting,

    async status() {
      const cfg = await deps.config()
      if (!cfg.enabled) return { enabled: false, available: false }
      const resolved = deps.resolve(cfg.model)
      if (!resolved.ok) return { enabled: true, available: false, code: resolved.code, error: resolved.error }
      return { enabled: true, available: true, name: resolved.target.name, protocol: resolved.target.protocol }
    },

    async start(request) {
      if (current || starting) return { error: "A call is already running.", code: "in-call" }
      starting = true
      try {
        const cfg = await deps.config()
        if (!cfg.enabled) return { error: "Voice calls are off (voice.call.enabled).", code: "off" }
        const resolved = deps.resolve(cfg.model)
        if (!resolved.ok) return { error: resolved.error, code: resolved.code }
        const target = resolved.target
        model = target.name
        const realtime = target.protocol === "openai-realtime"
        const tools = realtime ? toolsOf(cfg) : []
        const asked = realtime && cfg.transcription?.enabled !== false
        const languages = cfg.transcription?.languages ?? (langCode(request.lang) ? [langCode(request.lang)] : [])
        const session: CallSessionOptions = {
          protocol: target.protocol,
          model: target.model,
          ...(cfg.voice ? { voice: cfg.voice } : {}),
          instructions: cfg.prompt !== undefined ? withExtra(cfg.prompt, cfg.instructions) : (cfg.brain ? mouthInstructions : callInstructions)(request.lang, cfg.instructions),
          ...(tools.length > 0 ? { tools } : {}),
          ...(asked ? { transcription: { model: cfg.transcription?.model ?? DEFAULT_TRANSCRIPTION_MODEL, languages } } : {}),
          ...(realtime && cfg.turnDetection?.type ? { turnDetection: { type: cfg.turnDetection.type, ...(cfg.turnDetection.silenceMs ? { silenceMs: cfg.turnDetection.silenceMs } : {}) } } : {}),
        }
        // A custom prompt that never says to call delegate leaves the call unable to do anything: say so once.
        if (cfg.prompt !== undefined && !/delegate/i.test(cfg.prompt) && !warnedPrompt) {
          warnedPrompt = true
          deps.warn?.(`[apex] voice.call.prompt never mentions "${DELEGATE_TOOL}": the voice model will not know it must pass work on, and the call will not be able to do anything.`)
        }
        const call: Call = {
          target,
          lang: request.lang,
          brain: cfg.brain === true,
          state: initialState(),
          captured: false,
          live: false,
          lastSound: deps.now(),
          pop: 0,
          greetingUntil: 0,
          ready: false,
          early: [],
          playing: false,
          dropping: false,
          delegations: [],
          seen: new Set(),
          open: [],
          lastPoll: deps.now(),
          timers: [],
          closing: false,
          outbox: [],
          responding: false,
          asked: undefined,
          lastEvent: deps.now(),
          playUntil: 0,
          pending: new Set(),
          lastTalk: deps.now(),
          nudges: 0,
          session,
          retried: false,
          direct: new Set([...(realtime && cfg.tools?.hangUp ? [HANG_UP_TOOL] : []), ...(realtime && cfg.tools?.mute ? [MUTE_TOOL] : [])]),
          custom: new Set(tools.filter((tool) => tool.name !== HANG_UP_TOOL && tool.name !== MUTE_TOOL).map((tool) => tool.name)),
          transcribing: new Map(),
          expectWords: !realtime || session.transcription !== undefined,
          held: [],
          items: [],
          spokeAt: 0,
        }
        const opening = openMessages(call.session)
        current = call
        last = undefined
        // The microphone opens now, not when the server answers: what is said meanwhile is kept.
        startAudio(call)
        const map = target.protocol === "openai-live" ? mapLive : mapRealtime
        call.socket = deps.socket(target, {
          open() {
            deps.trace?.("open")
            // GPT-Live starts on its first message; Realtime configures after session.created.
            if (target.protocol === "openai-live") for (const message of opening) send(call, message)
            else call.open.push(...opening)
          },
          message(text) {
            if (current !== call) return
            let parsed: unknown
            try {
              parsed = JSON.parse(text)
            } catch {
              return
            }
            for (const event of map(parsed)) {
              if (current !== call) return
              apply(call, event)
            }
          },
          close(info) {
            if (current !== call) return
            if (call.state.phase === "ended") return
            if (call.closing) return finish(call)
            if (info.status === 429 || info.code === 1013) return finish(call, busyText(), "busy")
            const connected = call.ready
            finish(call, connected ? "The call was cut: the voice server closed the connection." : "Could not connect to the voice server (is it running? is it busy?).", connected ? "closed" : "connect")
          },
        })
        call.timers.push(
          setTimeout(() => {
            if (current === call && !call.ready) finish(call, "The voice server did not answer in time.", "connect")
          }, CONNECT_TIMEOUT_MS),
          setTimeout(() => {
            if (current === call) hangup(call)
          }, MAX_CALL_MS),
        )
        const watchdog = setInterval(() => {
          if (current !== call) return clearInterval(watchdog)
          if (deps.now() - call.lastPoll > WATCHDOG_MS) {
            clearInterval(watchdog)
            return hangup(call, "The call ended: the window stopped asking for it.", "abandoned")
          }
          checkSilence(call, cfg.silenceMs ?? 0, cfg.workMs ?? 0)
        }, deps.tickMs ?? 1000)
        ;(watchdog as { unref?: () => void }).unref?.()
        call.timers.push(watchdog as unknown as ReturnType<typeof setTimeout>)
        return { ok: true }
      } catch {
        if (current) finish(current, "The call could not start.", "failed")
        return { error: "The call could not start.", code: "failed" }
      } finally {
        starting = false
      }
    },

    stop() {
      if (current) hangup(current)
    },

    mute(muted) {
      const call = current
      if (!call || call.state.phase === "ended") return false
      call.state = { ...call.state, muted }
      send(call, muteMessage(call.target.protocol, muted))
      return true
    },

    state() {
      const call = current
      if (!call) return { snapshot: last?.snapshot ?? null, delegations: [] }
      call.lastPoll = deps.now()
      flushOutbox(call)
      // Heard something that was no words: nobody is thinking about it.
      if (call.state.phase === "thinking" && !call.responding && deps.now() - call.lastEvent > STALE_TURN_MS) call.state = { ...call.state, phase: "listening" }
      const delegations = call.delegations.splice(0)
      return { snapshot: snapshot(call), delegations }
    },

    result(id, spoken) {
      const call = current
      if (!call || call.state.phase === "ended" || !call.seen.has(id)) return false
      call.pending.delete(id)
      call.lastTalk = deps.now()
      call.nudges = 0
      call.bye = undefined
      if (spoken !== "") say(call, sayMessages(call.target.protocol, id, spoken))
      return true
    },

    say(line) {
      const call = current
      if (!call || call.state.phase === "ended") return false
      say(call, sayMessages(call.target.protocol, null, line))
      return true
    },

    bye(line) {
      const call = current
      if (!call || call.state.phase === "ended") return false
      call.pending.clear()
      call.bye = { at: deps.now() }
      if (line !== "") say(call, sayMessages(call.target.protocol, null, line))
      else hangup(call)
      return true
    },

    progress(id, line) {
      const call = current
      if (!call || !call.seen.has(id) || call.responding || call.outbox.length > 0) return false
      if (call.state.phase !== "listening" && call.state.phase !== "speaking") return false
      if (deps.now() < call.playUntil + 1000) return false
      say(call, sayMessages(call.target.protocol, id, line))
      return true
    },
  }

  function hangup(call: Call, error?: string, code?: string): void {
    call.closing = true
    send(call, closeMessage(call.target.protocol))
    finish(call, error, code)
  }
}

// ---------------------------------------------------------------------------
// The real audio and socket
// ---------------------------------------------------------------------------

const PCM_ARGS = ["--raw", "--format=s16le", `--rate=${CALL_RATE}`, "--channels=1"]

/** Speech close to the microphone, not the noise of a room (which has peaks, but little energy). */
const loud = (pcm: Buffer): boolean => {
  let sum = 0
  for (let i = 0; i + 1 < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2
  return Math.sqrt(sum / Math.max(1, pcm.length >> 1)) > 1800
}

/** Two soft rising notes: the call was answered. */
const READY_TONE = ((): Uint8Array => {
  const note = Math.round(CALL_RATE * 0.09)
  const pcm = new Int16Array(note * 2)
  for (let i = 0; i < pcm.length; i++) {
    const at = i % note
    pcm[i] = Math.round(Math.sin((2 * Math.PI * (i < note ? 660 : 880) * at) / CALL_RATE) * Math.sin((Math.PI * at) / note) * 5000)
  }
  return new Uint8Array(pcm.buffer)
})()

const AEC_MIC = "apex_call_mic"
const AEC_OUT = "apex_call_out"

/** Runs `pactl`; its output, or null when it failed. */
export type Pactl = (args: readonly string[]) => string | null
const pactl: Pactl = (args) => {
  const out = spawnSync("pactl", [...args], { encoding: "utf8", timeout: 2000, env: { ...process.env, LC_ALL: "C" } })
  return out.status === 0 ? out.stdout.trim() : null
}

/**
 * Echo cancellation for the time of the call: the sound server's own (WebRTC's), between the default microphone and the
 * default output, so the voice coming out of the speakers is not taken for the person. Returns how to remove it, or null
 * when it is not needed (Bluetooth output: it is in the ears) or not available: the call then uses the plain devices.
 */
export function echoCancel(run: Pactl = pactl, mic?: string): (() => void) | null {
  // One left behind by a process that was killed.
  for (const line of (run(["list", "short", "modules"]) ?? "").split("\n")) if (line.includes(`source_name=${AEC_MIC}`)) run(["unload-module", line.split("\t")[0]!])
  const sink = run(["get-default-sink"])
  const source = mic ?? run(["get-default-source"])
  if (!sink || !source || sink.startsWith("bluez_output") || source.endsWith(".monitor")) return null
  const id = run(["load-module", "module-echo-cancel", "aec_method=webrtc", `source_name=${AEC_MIC}`, `sink_name=${AEC_OUT}`, `source_master=${source}`, `sink_master=${sink}`, "rate=48000", "channels=1"])
  if (!id || !/^\d+$/.test(id)) return null
  return () => void run(["unload-module", id])
}

/** parecord / pacat. `spawn` is injectable for tests of the process handling. */
export function pulseAudio(spawn: typeof nodeSpawn = nodeSpawn, cancel: (mic?: string) => (() => void) | null = (mic) => echoCancel(pactl, mic), run: Pactl = pactl): CallAudio {
  let endCancel: (() => void) | null = null
  let rec: ChildProcess | undefined
  let play: ChildProcess | undefined
  let rest = Buffer.alloc(0)
  let stopped = false
  let fallback: string | undefined

  const startPlayer = (): ChildProcess => {
    const child = spawn("pacat", ["--playback", ...PCM_ARGS, "--latency-msec=50", "--stream-name=apex-call", ...(endCancel ? [`--device=${AEC_OUT}`] : [])], { stdio: ["pipe", "ignore", "ignore"] })
    child.on("error", () => {
      if (play === child) play = undefined
    })
    child.stdin?.on("error", () => {})
    return child
  }

  return {
    startCapture(onFrame, source) {
      const before = rec
      rec = undefined
      before?.kill("SIGKILL")
      rest = Buffer.alloc(0)
      endCancel?.()
      // A source set by hand is used as it is.
      endCancel = !source || source === fallback ? cancel(source) : null
      const device = (source === fallback && endCancel ? undefined : source) ?? (endCancel ? AEC_MIC : undefined)
      const args = [...PCM_ARGS, "--latency-msec=20", "--stream-name=apex-call-mic", ...(device ? [`--device=${device}`] : [])]
      const child = spawn("parecord", args, { stdio: ["ignore", "pipe", "ignore"] })
      rec = child
      child.on("error", () => {})
      child.stdout?.on("data", (data: Buffer) => {
        rest = Buffer.concat([rest, data])
        while (rest.length >= FRAME_BYTES) {
          onFrame(new Uint8Array(rest.subarray(0, FRAME_BYTES)))
          rest = rest.subarray(FRAME_BYTES)
        }
      })
    },
    otherMic() {
      const now = run(["get-default-source"])
      const names = (run(["list", "short", "sources"]) ?? "").split("\n").map((line) => line.split("\t")[1] ?? "")
      fallback = names.find((name) => name.startsWith("alsa_input") && name !== now)
      return fallback
    },
    play(pcm) {
      if (stopped) return
      play ??= startPlayer()
      play.stdin?.write(pcm)
    },
    flush() {
      const old = play
      play = undefined
      if (old) {
        old.stdin?.destroy()
        old.kill("SIGKILL")
      }
    },
    stop() {
      stopped = true
      const kill = (child: ChildProcess | undefined) => {
        if (!child) return
        child.stdin?.destroy()
        child.kill("SIGKILL")
      }
      kill(rec)
      kill(play)
      rec = undefined
      play = undefined
      endCancel?.()
      endCancel = null
    },
  }
}

/** The runtime's WebSocket (Bun and Node 22 both take `{ headers }` as the second argument). */
export function liveSocket(target: CallTarget, handlers: SocketHandlers): CallSocket {
  const Ctor = WebSocket as unknown as new (url: string, options: { headers?: Record<string, string> }) => WebSocket
  const headers: Record<string, string> = target.authorization ? { Authorization: target.authorization } : {}
  const ws = new Ctor(target.url, { headers })
  let opened = false
  let closed = false
  const gone = (code: number): void => {
    if (closed) return
    closed = true
    if (opened || code === 1006 || code === 1000) return handlers.close({ code })
    // The runtime reports a refused upgrade as a bare close (1002 "Expected 101") with no HTTP status, so the refusal is
    // asked again, aborted at once if it were accepted: 429 is a busy voice server.
    void probeStatus(target).then((status) => handlers.close(status === undefined ? { code } : { code, status }))
  }
  ws.onopen = () => {
    opened = true
    handlers.open()
  }
  ws.onmessage = (event) => {
    if (typeof event.data === "string") handlers.message(event.data)
  }
  ws.onerror = () => {
    // The handshake refusal (HTTP 429 busy) is reported as a close by the runtime; nothing readable here by design.
  }
  ws.onclose = (event) => gone(event.code)
  return {
    send(text) {
      if (ws.readyState === 1) ws.send(text)
    },
    close() {
      closed = true
      try {
        ws.close()
      } catch {
        // already closed
      }
    },
  }
}

/** The HTTP status the voice server gives to an upgrade request, or undefined (accepted, unreachable, or no answer in 2 s). */
export async function probeStatus(target: CallTarget, fetcher: typeof fetch = fetch): Promise<number | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2000)
  try {
    const key = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64")
    const response = await fetcher(target.url.replace(/^ws/, "http"), {
      headers: { ...(target.authorization ? { Authorization: target.authorization } : {}), Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": key },
      signal: controller.signal,
    })
    void response.body?.cancel().catch(() => undefined)
    return response.status === 101 ? undefined : response.status
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}
