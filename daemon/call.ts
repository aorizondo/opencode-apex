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

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process"
import { Buffer } from "node:buffer"
import {
  BUSY_CODE,
  CALL_RATE,
  audioMessage,
  busyText,
  callInstructions,
  closeMessage,
  delegationAck,
  end,
  initialState,
  mapLive,
  mapRealtime,
  muteMessage,
  openMessages,
  readable,
  reduce,
  resultMessages,
  snapshotOf,
  type CallEvent,
  type CallProtocol,
  type CallSnapshot,
  type CallState,
} from "../core/voice/call.js"
import type { CallTarget, ResolveResult } from "../core/voice/call-config.js"

/** 40 ms of pcm16 mono 24 kHz. */
export const FRAME_BYTES = (CALL_RATE * 2 * 40) / 1000
export const CONNECT_TIMEOUT_MS = 20_000
export const WATCHDOG_MS = 25_000
export const MAX_CALL_MS = 55 * 60_000

export interface CallAudio {
  /** Starts the microphone; `onFrame` gets frames of FRAME_BYTES. Throws when no program or no device. */
  startCapture(onFrame: (pcm: Uint8Array) => void, source?: string): void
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
  readonly source?: string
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
}

export type StartReply = { ok: true } | { error: string; code: string }

export interface Delegation {
  readonly id: string
  readonly request: string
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
  /** The model the config names and whether it resolves, with no secret: for the composer's icon. */
  status(): Promise<{ enabled: boolean; available: boolean; code?: string; error?: string; name?: string; protocol?: CallProtocol }>
  active(): boolean
}

interface Call {
  readonly target: CallTarget
  state: CallState
  socket?: CallSocket
  audio?: CallAudio
  captured: boolean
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
}

const send = (call: Call, message: Record<string, unknown> | undefined): void => {
  if (message) call.socket?.send(JSON.stringify(message))
}

export function createCallManager(deps: CallDeps): CallManager {
  let current: Call | undefined
  let last: { snapshot: CallSnapshot } | undefined
  let starting = false
  let model = ""

  const snapshot = (call: Call): CallSnapshot => snapshotOf(call.state, call.target.name, deps.now())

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

  function apply(call: Call, event: CallEvent): void {
    deps.trace?.(`event:${event.kind}`)
    const protocol = call.target.protocol
    switch (event.kind) {
      case "created":
        // Realtime: the session is configured once it exists (the voice route must come before any audio).
        for (const message of call.open) send(call, message)
        call.open.length = 0
        break
      case "ready":
        startAudio(call)
        break
      case "speech-started":
        // Barge-in: what is playing stops now, and the old answer's remaining audio is dropped.
        if (call.playing) {
          call.audio?.flush()
          call.playing = false
          deps.trace?.("flush")
        }
        call.dropping = true
        break
      case "response-started":
        call.dropping = false
        break
      case "audio":
        if (!call.dropping && call.audio) {
          call.audio.play(new Uint8Array(Buffer.from(event.audio, "base64")))
          call.playing = true
        }
        break
      case "delegation": {
        if (call.seen.has(event.id)) return
        call.seen.add(event.id)
        // GPT-Live's event has no text: the request is what the person said since the last delegation.
        const request = event.request !== "" ? event.request : call.state.sinceDelegation.trim()
        call.delegations.push({ id: event.id, request })
        for (const message of delegationAck(protocol, event.id)) send(call, message)
        break
      }
      case "error":
        if (event.code === BUSY_CODE) {
          call.state = reduce(call.state, event, deps.now())
          finish(call, busyText(), "busy")
          return
        }
        break
      case "closed":
        call.state = reduce(call.state, event, deps.now())
        finish(call)
        return
      default:
        break
    }
    call.state = reduce(call.state, event, deps.now())
  }

  function startAudio(call: Call): void {
    if (call.captured || call.state.phase === "ended") return
    call.captured = true
    const audio = deps.audio()
    call.audio = audio
    void deps.config().then((cfg) => {
      if (current !== call) return
      try {
        audio.startCapture((frame) => {
          if (call.state.phase === "ended") return
          const data = call.state.muted ? new Uint8Array(frame.length) : frame
          send(call, audioMessage(call.target.protocol, Buffer.from(data).toString("base64")))
        }, cfg.source)
      } catch {
        finish(call, "The microphone could not start (is PulseAudio or PipeWire running?).", "mic")
      }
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
        const call: Call = {
          target,
          state: initialState(),
          captured: false,
          playing: false,
          dropping: false,
          delegations: [],
          seen: new Set(),
          open: [],
          lastPoll: deps.now(),
          timers: [],
          closing: false,
        }
        const opening = openMessages({ protocol: target.protocol, model: target.model, ...(cfg.voice ? { voice: cfg.voice } : {}), instructions: callInstructions(request.lang, cfg.instructions) })
        current = call
        last = undefined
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
            const connected = call.state.connectedAt !== undefined
            finish(call, connected ? "The call was cut: the voice server closed the connection." : "Could not connect to the voice server (is it running? is it busy?).", connected ? "closed" : "connect")
          },
        })
        call.timers.push(
          setTimeout(() => {
            if (current === call && call.state.connectedAt === undefined) finish(call, "The voice server did not answer in time.", "connect")
          }, CONNECT_TIMEOUT_MS),
          setTimeout(() => {
            if (current === call) hangup(call)
          }, MAX_CALL_MS),
        )
        const watchdog = setInterval(() => {
          if (current !== call) return clearInterval(watchdog)
          if (deps.now() - call.lastPoll > WATCHDOG_MS) {
            clearInterval(watchdog)
            hangup(call, "The call ended: the window stopped asking for it.", "abandoned")
          }
        }, deps.tickMs ?? 5000)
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
      const delegations = call.delegations.splice(0)
      return { snapshot: snapshot(call), delegations }
    },

    result(id, spoken) {
      const call = current
      if (!call || call.state.phase === "ended" || !call.seen.has(id)) return false
      for (const message of resultMessages(call.target.protocol, id, spoken)) send(call, message)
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

/** parecord / pacat. `spawn` is injectable for tests of the process handling. */
export function pulseAudio(spawn: typeof nodeSpawn = nodeSpawn): CallAudio {
  let rec: ChildProcess | undefined
  let play: ChildProcess | undefined
  let rest = Buffer.alloc(0)
  let stopped = false

  const startPlayer = (): ChildProcess => {
    const child = spawn("pacat", ["--playback", ...PCM_ARGS, "--latency-msec=50", "--stream-name=apex-call"], { stdio: ["pipe", "ignore", "ignore"] })
    child.on("error", () => {
      if (play === child) play = undefined
    })
    child.stdin?.on("error", () => {})
    return child
  }

  return {
    startCapture(onFrame, source) {
      const args = [...PCM_ARGS, "--latency-msec=20", "--stream-name=apex-call-mic", ...(source ? [`--device=${source}`] : [])]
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
