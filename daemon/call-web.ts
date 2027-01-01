/**
 * A voice call whose microphone and speaker are a page in a browser (docs/WORKBENCH.md#voice-call-in-the-browser). The call itself is the
 * daemon's one call (daemon/call.ts): this module gives it a microphone and a socket that are really a page, and serves that page.
 *
 *   plugin  → `begin`: a link with a random token, good for one page, for two minutes.
 *   page    → GET <link> (the page; once more as <link>?window when its Start button moves the call to a small window), GET <link>/down (SSE: what the call sends, and its state), POST <link>/up (the voice server's events
 *             and what the person presses), POST <link>/offer (its WebRTC offer; the reply is the answer).
 *   daemon  → the OpenCode server brokers the offer (core/voice/web-broker.ts). The audio goes from the browser to the voice server.
 *
 *   room    → GET <path of the calls>/room: OpenCode Web with the call in a bar (daemon/call-room.ts), and GET / from a proxy that enters by it. Only with
 *             voice.call.web.url and .port: its port opens when apex loads (`keepRoom`), and until the first call it serves nothing but this.
 *
 * Its listener serves these routes and nothing else. No key, address or password of a server reaches the page; the token and what is said
 * are never logged. The page owns the call: when it goes away the call ends, whatever the OpenCode windows do.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { type CallSnapshot } from "../core/voice/call.js"
import type { CallTarget } from "../core/voice/call-config.js"
import { brokerSession, webAddress, webTarget, type AskServer, type CallFailure, type WebAddress, type WebCallSettings } from "../core/voice/web-broker.js"
import { FRAME_BYTES, type CallAudio, type CallContext, type CallManager, type CallSocket, type SocketHandlers, type StateReply } from "./call.js"
import { callPage, invalidPage, pageHeaders } from "./call-page.js"
import { entryAddress, plainAddress, roomHeaders, roomPage } from "./call-room.js"
import { registerProtectedPort, unregisterProtectedPort } from "./ports.js"
import { readPassword, type ServerTarget } from "./shared.js"

/** The largest WebRTC offer the voice server takes, and the largest batch of events. */
export const MAX_OFFER = 64 * 1024
const MAX_UP = 256 * 1024
const MAX_PARTS = 32
/** How long the room goes by what the settings said last. */
const ROOM_CHECK_MS = 3_000
/** The voice server takes no longer text than 2000 characters at once, and joins what follows quickly. */
export const MAX_CONTENT = 1400
/** Messages kept for a page whose link was cut for a moment. */
const KEEP_OUT = 256

const LIMITS = {
  /** An unopened link, and an opened page where nobody presses Start. */
  openMs: 120_000,
  startMs: 120_000,
  /** The page's link was cut and it did not come back. */
  goneMs: 5_000,
  /**
   * A page in a call says something every 5 s (6 when hidden): a computer that sleeps leaves its connection open. Chromium wakes a page hidden
   * for long only once a minute, but not one with an open data channel or a live microphone, and a muted microphone is still live.
   */
  quietMs: 15_000,
  /** The plugin stopped asking while the page was not started (daemon/call.ts has its own watchdog after that). */
  windowMs: 25_000,
  /** An ended call stays readable for its page this long. */
  keepMs: 10_000,
  tickMs: 250,
}

export interface WebCallDeps {
  readonly manager: () => CallManager
  /** From the global config, never from a request. */
  readonly settings: () => Promise<{ readonly enabled: boolean; readonly model: string; readonly web: WebCallSettings }>
  readonly now?: () => number
  readonly limits?: Partial<typeof LIMITS>
}

export interface WebCallRequest {
  readonly lang: string
  readonly context?: CallContext
  /** The OpenCode server that brokers the call. */
  readonly ask: AskServer
}

export interface WebCalls {
  begin(request: WebCallRequest): Promise<{ ok: true; url: string } | { error: string; code: string }>
  /** What the plugin reads while the page has not started the call. Null: the call manager answers. */
  pending(): StateReply | null
  /** A browser call is waiting or running. */
  busy(): boolean
  /** The window of OpenCode whose bar holds the call right now: it leaves mute, hang up and "Keep the call" to it. Empty: none, or its page is not connected. */
  bar(): string
  /**
   * Opens the port of the room when the settings ask for it, and keeps it. Called when the daemon starts and again every few seconds: a port that
   * was still taken, or a setting that changed, is seen the next time. Says whether the room is served.
   */
  keepRoom(): Promise<boolean>
  /** Hangs up a call its page has not started. False: there is none. */
  stop(): boolean
  /** The call before was another kind: its state is the manager's. */
  clear(): void
  /** Ends everything, the listener too. */
  close(): void
}

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)

interface WebCall {
  readonly hash: Buffer
  readonly target: CallTarget
  readonly request: WebCallRequest
  /** What a browser says as the origin of the page's requests, and the path the link has. */
  readonly origin: string
  readonly prefix: string
  readonly createdAt: number
  openedAt: number
  /** The random name of the one page that opened the link. */
  page?: string
  stage: "page" | "mic" | "call"
  /** Which of the two took the line after Start: the small window, or the page again because the window never came. The first one keeps it. */
  side?: "window" | "page"
  /** What the page says of its connection to the voice server while the call has not begun. */
  link: string
  /** The voice server said that the call started. Said again by the page until the call has begun, and taken once. */
  begun: boolean
  /** The window of OpenCode that has this call in the bar above it (daemon/call-room.ts), by the name its plugin gave it. */
  bar: string
  /** The call manager took it. */
  started: boolean
  polledAt: number
  heardAt: number
  lostAt?: number
  stream?: ServerResponse
  readonly out: Array<{ readonly id: number; readonly data: string }>
  sent: number
  batch: number
  /** The last press of the page's mute button that the call took: its states say it, so the page knows which ones are older than its press. */
  mutes: number
  /** The last state told, to tell only changes. */
  told: string
  handlers?: SocketHandlers
  onFrame?: (pcm: Uint8Array) => void
  micLive: boolean
  answer?: (reply: Obj) => void
  ended?: CallSnapshot
  endedAt: number
}

/** What a page that could not start says, in words. The window and the page have their own, by code. */
const FAILS: Readonly<Record<string, CallFailure>> = {
  "mic-denied": { code: "mic-denied", text: "The browser did not allow the microphone." },
  "no-mic": { code: "no-mic", text: "The browser found no microphone." },
  mic: { code: "mic-busy", text: "The browser could not start the microphone." },
  rtc: { code: "rtc", text: "The browser could not make the call." },
}
const LATE: CallFailure = { code: "page-timeout", text: "The call page was not opened, or nobody started the call in it." }
const GONE: CallFailure = { code: "page-closed", text: "The call ended because its page was closed." }

const FRAME = new Uint8Array(FRAME_BYTES).fill(1)
const digest = (token: string): Buffer => createHash("sha256").update(token).digest()

/** An OpenCode server as the broker asks it: its password is read on every request, and goes nowhere else (no redirect is followed). */
export function askServer(target: ServerTarget, directory: string): AskServer {
  return async (method, path, body, timeoutMs = 8_000, signal) => {
    const password = readPassword(target)
    const headers: Record<string, string> = { "content-type": "application/json", ...(password ? { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } : {}) }
    try {
      const response = await fetch(`${target.baseUrl.replace(/\/+$/, "")}${path}?location%5Bdirectory%5D=${encodeURIComponent(directory)}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) })
      const text = await response.text()
      try {
        return { status: response.status, body: JSON.parse(text) }
      } catch {
        return { status: response.status, body: undefined }
      }
    } catch {
      return null
    }
  }
}

/** What the call sends, as the page's data channel takes it: no session start (the broker did it) nor audio, and long texts in parts. */
export function toChannel(text: string): string[] {
  const message: unknown = JSON.parse(text)
  if (!isObj(message) || message.type === "session.start" || message.type === "session.input_audio.append") return []
  if (typeof message.content !== "string" || message.content.length <= MAX_CONTENT) return [text]
  const parts: string[] = []
  let rest = message.content
  while (rest.length > MAX_CONTENT) {
    const space = rest.lastIndexOf(" ", MAX_CONTENT)
    const at = space > MAX_CONTENT / 2 ? space + 1 : MAX_CONTENT
    parts.push(rest.slice(0, at))
    rest = rest.slice(at)
  }
  return [...parts, rest].map((content) => JSON.stringify({ ...message, content }))
}

export function createWebCalls(deps: WebCallDeps): WebCalls {
  const now = deps.now ?? Date.now
  const limits = { ...LIMITS, ...deps.limits }
  /** The ones whose page may still ask; `current` is the last one made. */
  let calls: WebCall[] = []
  let current: WebCall | undefined
  let beginning = false
  let timer: ReturnType<typeof setInterval> | undefined
  let listener: { key: string; server: Server; port: number; prefix: string; room: boolean } | undefined
  let checked: { at: number; on: Promise<boolean> } | undefined
  let beat = 0

  // ---- To the page ------------------------------------------------------------------------------------------------

  function push(call: WebCall, message: Obj): void {
    const entry = { id: ++call.sent, data: JSON.stringify(message) }
    call.out.push(entry)
    if (call.out.length > KEEP_OUT) call.out.shift()
    call.stream?.write(`id: ${entry.id}\ndata: ${entry.data}\n\n`)
  }

  function tell(call: WebCall, snapshot: CallSnapshot): void {
    const { elapsedMs, ...rest } = snapshot
    const { phase, muted, micSilent, heard, said, idle } = rest
    // The page counts the seconds left by itself.
    const what = JSON.stringify({ phase, muted, micSilent, heard, said, idle: idle && [idle.last, idle.work], running: elapsedMs > 0, mutes: call.mutes })
    if (what === call.told) return
    call.told = what
    push(call, { t: "state", k: call.mutes, s: { phase, muted, micSilent, heard, said, idle, elapsedMs } })
  }

  const waiting = (call: WebCall): CallSnapshot => ({ phase: "connecting", muted: false, elapsedMs: 0, heard: "", said: "", model: call.target.name, ...(call.stage === "call" ? {} : { stage: call.stage }) })

  // ---- The end ----------------------------------------------------------------------------------------------------

  function finish(call: WebCall, snapshot: CallSnapshot): void {
    if (call.ended) return
    call.ended = snapshot
    call.endedAt = now()
    call.handlers = undefined
    call.onFrame = undefined
    const why = { ...(snapshot.error !== undefined ? { error: snapshot.error } : {}), ...(snapshot.errorCode !== undefined ? { errorCode: snapshot.errorCode } : {}) }
    call.answer?.({ error: snapshot.error ?? "", code: snapshot.errorCode ?? "" })
    push(call, { t: "end", s: why })
  }

  /** Ends it from this side: through the call when it runs, else by itself. */
  function end(call: WebCall, failure?: CallFailure): void {
    if (call.ended) return
    if (call.started) {
      if (failure) call.handlers?.close({ code: 1006, error: failure })
      else deps.manager().stop()
      return
    }
    finish(call, { ...waiting(call), phase: "ended", ...(failure ? { error: failure.text, errorCode: failure.code } : {}) })
  }

  function tick(): void {
    const at = now()
    if (++beat % Math.max(1, Math.round(5_000 / limits.tickMs)) === 0) for (const call of calls) call.stream?.write(": here\n\n")
    for (const call of calls) {
      if (call.ended) continue
      if (call.started) {
        const snapshot = deps.manager().peek()
        if (!snapshot || snapshot.phase === "ended") {
          finish(call, snapshot ?? { ...waiting(call), phase: "ended" })
          continue
        }
        tell(call, snapshot)
        if (call.micLive) call.onFrame?.(FRAME)
      } else if (at - call.polledAt > limits.windowMs) {
        end(call, { code: "abandoned", text: "The call ended: the window stopped asking for it." })
        continue
      }
      if ((call.stage === "page" && at - call.createdAt > limits.openMs) || (call.stage === "mic" && at - call.openedAt > limits.startMs)) end(call, LATE)
      else if (call.lostAt !== undefined && at - call.lostAt > limits.goneMs) end(call, GONE)
      else if (call.started && at - call.heardAt > limits.quietMs) end(call, GONE)
    }
    const over = calls.filter((call) => call.ended && at - call.endedAt > limits.keepMs)
    for (const call of over) call.stream?.end()
    calls = calls.filter((call) => !over.includes(call))
    if (calls.length === 0 && timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  // ---- The call's microphone and socket ---------------------------------------------------------------------------

  /** The audio never passes here: a frame that is not silence says that the page's microphone gives sound. */
  const audioOf = (call: WebCall): CallAudio => ({
    startCapture(onFrame) {
      call.onFrame = onFrame
      if (call.micLive) queueMicrotask(() => call.onFrame?.(FRAME))
    },
    play() {},
    flush() {},
    stop() {
      call.onFrame = undefined
    },
  })

  function socketOf(call: WebCall, sdp: string, handlers: SocketHandlers): CallSocket {
    call.handlers = handlers
    queueMicrotask(() => handlers.open())
    let asked = false
    const left = new AbortController()
    return {
      send(text) {
        const message: unknown = JSON.parse(text)
        if (isObj(message) && message.type === "session.start" && isObj(message.session) && !asked) {
          asked = true
          void brokerSession(call.request.ask, { model: call.target.model, session: message.session, sdp }, left.signal).then((reply) => {
            if (call.ended || left.signal.aborted) return
            if (reply.ok) {
              call.answer?.({ sdp: reply.sdp })
              call.answer = undefined
            } else handlers.close({ code: 1006, error: reply.failure })
          })
          return
        }
        for (const m of toChannel(text)) push(call, { t: "send", m })
      },
      // The manager ended it: its last snapshot is there when it has finished.
      close() {
        // Hung up while OpenCode was still asking: the voice server drops the session nobody waits for.
        left.abort()
        queueMicrotask(() => {
          const last = deps.manager().peek()
          if (last?.phase === "ended") finish(call, last)
        })
      },
    }
  }

  // ---- From the page ----------------------------------------------------------------------------------------------

  /** An event of the voice server. The start of the session comes more than once, in case the first was lost. */
  function fromServer(call: WebCall, text: string): void {
    if (!call.handlers) return
    if (/"type"\s*:\s*"session\.started"/.test(text)) {
      if (call.begun) return
      call.begun = true
    }
    call.handlers.message(text)
  }

  function hear(call: WebCall, part: Obj): void {
    if (call.ended) return
    if (typeof part.bar === "string") call.bar = /^[a-z0-9]{1,16}$/.test(part.bar) ? part.bar : ""
    if (part.ping === true) {
      if (typeof part.link === "string") call.link = part.link.replace(/[^a-z, -]/g, "").slice(0, 60)
      if (typeof part.started === "string") fromServer(call, part.started)
    }
    if (typeof part.event === "string") {
      if (part.event.length <= MAX_OFFER && !part.event.includes('"session.output_audio.delta"')) fromServer(call, part.event)
    } else if (part.silent === true) call.handlers?.message('{"type":"response.done"}')
    else if (typeof part.mic === "boolean") {
      call.micLive = part.mic
      if (part.mic) call.onFrame?.(FRAME)
    } else if (typeof part.mute === "boolean") {
      if (call.started && deps.manager().mute(part.mute) && typeof part.k === "number") call.mutes = part.k
    } else if (part.keep === true) {
      if (call.started) deps.manager().keep()
    } else if (part.hangup === true) end(call)
    else if (part.lost === true) call.handlers?.close({ code: 1006 })
    else if (part.bye === true) end(call, GONE)
    else if (typeof part.fail === "string") end(call, FAILS[part.fail] ?? FAILS.rtc!)
  }

  /** What a call that did not begin in time was still waiting for. */
  function missing(call: WebCall): CallFailure {
    if (call.link === "connected") return { code: "no-start", text: "The voice server is connected, but it did not say that the call started." }
    return { code: "no-link", text: `The browser did not connect to the voice server (${call.link || "its page said nothing of the connection"}).` }
  }

  async function offer(call: WebCall, sdp: string): Promise<Obj> {
    call.stage = "call"
    const reply = new Promise<Obj>((done) => (call.answer = done))
    const started = await deps.manager().start({
      lang: call.request.lang,
      ...(call.request.context ? { context: call.request.context } : {}),
      transport: { target: call.target, audio: () => audioOf(call), socket: (handlers) => socketOf(call, sdp, handlers), missing: () => missing(call) },
    })
    if ("error" in started) end(call, { code: started.code, text: started.error })
    else {
      call.started = true
      // Hung up while it was starting.
      if (call.ended) deps.manager().stop()
    }
    return reply
  }

  function down(call: WebCall, request: IncomingMessage, response: ServerResponse): void {
    call.stream?.end()
    call.stream = response
    call.lostAt = undefined
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no", "x-content-type-options": "nosniff" })
    response.write(": here\n\n")
    const last = Number(request.headers["x-apex-last"]) || 0
    for (const entry of call.out) if (entry.id > last) response.write(`id: ${entry.id}\ndata: ${entry.data}\n\n`)
    response.on("close", () => {
      if (call.stream !== response) return
      call.stream = undefined
      call.lostAt = now()
    })
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const reply = (status: number, body?: Obj): void => {
      if (response.headersSent) return
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" })
      response.end(body ? JSON.stringify(body) : "")
    }
    const page = (status: number, html: (nonce: string) => string): void => {
      const nonce = randomBytes(16).toString("base64")
      response.writeHead(status, pageHeaders(nonce))
      response.end(html(nonce))
    }
    const lang = request.headers["accept-language"] ?? "en"
    const path = /^(.*)\/([A-Za-z0-9_-]{43})(?:\/(down|up|offer))?\/?$/.exec((request.url ?? "/").split("?")[0]!)
    if (!path && listener?.room) {
      const [at, query = ""] = (request.url ?? "/").split("?") as [string, string?]
      const room = at === `${listener.prefix}/room` || at === "/room"
      // A proxy that sends OpenCode's own address here by mistake would go round for ever: that one is not answered with a way.
      const entry = at === "/" && !new URLSearchParams(query).has("apex-room")
      if ((room || entry) && request.method !== "GET") return reply(405)
      if (room || entry) {
        const on = await roomOn()
        if (room && on) {
          const nonce = randomBytes(16).toString("base64")
          response.writeHead(200, roomHeaders(nonce))
          response.end(roomPage(lang, nonce, { prefix: listener.prefix, query, home: new URLSearchParams(query).has("home") }))
          return
        }
        // Turned off: whoever still comes here gets OpenCode, not an error.
        response.writeHead(302, { location: entry ? entryAddress(listener.prefix, query, on) : plainAddress(query), "cache-control": "no-store", "referrer-policy": "no-referrer" })
        response.end()
        return
      }
    }
    // The reverse proxy may keep the path of voice.call.web.url or take it off.
    const ours = path !== null && (path[1] === "" || path[1] === listener?.prefix)
    const hash = ours ? digest(path[2]!) : undefined
    const call = hash ? calls.find((c) => timingSafeEqual(c.hash, hash)) : undefined
    const action = path?.[3]

    if (!action) {
      if (request.method !== "GET") return reply(405)
      // One page per link: a reloaded one, a second one, one that is over and one that never was read the same. Not a 404: the service worker
      // of OpenCode's web app, on the same address, turns the 404 of a page into the app.
      // The exception is the small window its Start button opens: the same page under the same name, before the call begins (daemon/call-page.ts).
      // A proxy may write the query its own way (`?window=`, one more parameter).
      const moving = call?.stage === "mic" && call.side === undefined && new URLSearchParams((request.url ?? "").split("?")[1] ?? "").has("window")
      if (!call || call.ended || (call.page !== undefined && !moving)) return page(ours ? 410 : 404, (nonce) => invalidPage(lang, nonce))
      return page(200, (nonce) => callPage(call.request.lang, nonce))
    }
    if (!call) return reply(404)
    if (request.method !== (action === "down" ? "GET" : "POST")) return reply(405)
    const site = request.headers["sec-fetch-site"]
    if ((site !== undefined && site !== "same-origin") || (action !== "down" || request.headers.origin !== undefined) && request.headers.origin !== call.origin) return reply(403)
    const name = request.headers["x-apex-page"]
    if (typeof name !== "string" || !/^[0-9a-f]{48}$/.test(name)) return reply(400)

    if (action === "down") {
      if (call.page === undefined && !call.ended) {
        call.page = name
        call.stage = "mic"
        call.openedAt = call.heardAt = now()
        tell(call, waiting(call))
      }
      if (call.page !== name) return reply(409)
      const asks = request.headers["x-apex-window"]
      const side = asks === "join" ? "window" : asks === "back" ? "page" : undefined
      if (side !== undefined) call.side ??= side
      // One side holds the line: the other one, and a page that does not say which it is, do not take it.
      if (call.side !== side) return reply(409)
      return down(call, request, response)
    }
    if (call.page !== name) return reply(409)
    call.heardAt = now()
    if (!/^application\/json\b/.test(request.headers["content-type"] ?? "")) return reply(415)
    const raw = await bodyOf(request, action === "offer" ? MAX_OFFER * 2 : MAX_UP)
    if (raw === null) return reply(413)
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      return reply(400)
    }
    if (!isObj(body)) return reply(400)
    if (action === "offer") {
      const sdp = body.sdp
      if (typeof sdp !== "string" || !sdp.startsWith("v=0") || !/^m=audio /m.test(sdp) || !/^m=application /m.test(sdp)) return reply(400, { code: "rtc", error: FAILS.rtc!.text })
      if (Buffer.byteLength(sdp) > MAX_OFFER) return reply(413)
      if (call.stage !== "mic" || call.ended) return reply(409, { code: "rtc", error: FAILS.rtc!.text })
      return reply(200, await offer(call, sdp))
    }
    // The page whose small window closed before it came. Apart from the batches: the window counts its own. One that did come says its own goodbye.
    if (body.bye === true) {
      if (call.side !== "window") end(call, GONE)
      return reply(200, { ok: true })
    }
    if (typeof body.n !== "number" || !Array.isArray(body.parts) || body.parts.length > MAX_PARTS) return reply(400)
    // Sent again because its reply was lost: taken once.
    if (body.n > call.batch) {
      call.batch = body.n
      for (const part of body.parts) if (isObj(part)) hear(call, part)
    }
    return reply(200, { ok: true })
  }

  // ---- The listener -----------------------------------------------------------------------------------------------

  /** What the settings say of the room, asked at most every few seconds: anybody who reaches the port may ask for the page. */
  function roomOn(): Promise<boolean> {
    if (!checked || now() - checked.at > ROOM_CHECK_MS) checked = { at: now(), on: deps.settings().then((s) => s.enabled && s.web.enabled, () => false) }
    return checked.on
  }

  async function listen(host: string, port: number, prefix: string, room: boolean): Promise<number | null> {
    const key = `${host}:${port}`
    if (listener?.key === key) {
      listener.prefix = prefix
      listener.room = room
      return listener.port
    }
    closeListener()
    const server = createServer((request, response) => {
      handle(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500)
        response.end()
      })
    })
    const got = await new Promise<number | null>((done) => {
      // For as long as it lives: an error nobody listens to would end the daemon.
      server.on("error", () => done(null))
      server.listen(port, host, () => done((server.address() as { port: number }).port))
    })
    if (got === null) return null
    registerProtectedPort(got, "voice calls in the browser")
    listener = { key, server, port: got, prefix, room }
    return got
  }

  function closeListener(): void {
    if (!listener) return
    unregisterProtectedPort(listener.port)
    listener.server.close()
    listener.server.closeAllConnections()
    listener = undefined
  }

  /** Two that open at once would take the port from each other. */
  let opening: Promise<unknown> = Promise.resolve()
  function open(address: Extract<WebAddress, { ok: true }>): Promise<number | null> {
    const next = opening.then(() => listen(address.host, address.port, address.prefix, address.origin !== undefined))
    opening = next.catch(() => undefined)
    return next
  }

  const busy = (): boolean => beginning || (current !== undefined && !current.ended)

  return {
    busy,
    bar: () => (current && !current.ended && current.stream ? current.bar : ""),

    async keepRoom() {
      const settings = await deps.settings().catch(() => undefined)
      if (!settings?.enabled || !settings.web.enabled) return false
      const address = webAddress(settings.web)
      // Without the address of a proxy there is no OpenCode beside the page.
      if (!address.ok || address.origin === undefined) return false
      // A call keeps the port it has, whatever the settings say now.
      if (busy() || deps.manager().active()) return listener?.room === true
      return (await open(address)) !== null
    },

    async begin(request) {
      if (busy() || deps.manager().active()) return { error: "A call is already running.", code: "in-call" }
      beginning = true
      try {
        const settings = await deps.settings()
        if (!settings.enabled) return { error: "Voice calls are off (voice.call.enabled).", code: "off" }
        if (!settings.web.enabled) return { error: "Calls in the browser are off (voice.call.web.enabled).", code: "web-off" }
        const address = webAddress(settings.web)
        if (!address.ok) return { error: address.failure.text, code: address.failure.code }
        const resolved = await webTarget(request.ask, settings.model)
        if (!resolved.ok) return { error: resolved.error, code: resolved.code }
        const port = await open(address)
        if (port === null) return { error: `The port ${address.port} of voice.call.web.port is taken by another program.`, code: "web-port" }
        const token = randomBytes(32).toString("base64url")
        const origin = address.origin ?? `http://127.0.0.1:${port}`
        const at = now()
        current = { hash: digest(token), target: resolved.target, request, origin, prefix: address.prefix, createdAt: at, openedAt: at, stage: "page", started: false, polledAt: at, heardAt: at, out: [], sent: 0, batch: 0, mutes: 0, told: "", micLive: false, link: "", begun: false, bar: "", endedAt: 0 }
        calls.push(current)
        timer ??= setInterval(tick, limits.tickMs)
        timer.unref?.()
        return { ok: true, url: `${origin}${address.prefix}/${token}` }
      } finally {
        beginning = false
      }
    },

    pending() {
      const call = current
      if (!call || call.started) return null
      call.polledAt = now()
      return { snapshot: call.ended ?? waiting(call), delegations: [] }
    },

    stop() {
      if (!current || current.ended || current.started) return false
      end(current)
      return true
    },

    clear() {
      if (current?.ended) current = undefined
    },

    close() {
      if (current && !current.ended) end(current)
      if (timer) clearInterval(timer)
      timer = undefined
      calls = []
      closeListener()
    },
  }
}

/** The body as text, or null when it is larger than `max`. */
function bodyOf(request: IncomingMessage, max: number): Promise<string | null> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size <= max) return void chunks.push(chunk)
      chunks.length = 0
      done(null)
    })
    request.on("end", () => done(size <= max ? Buffer.concat(chunks).toString("utf8") : null))
    request.on("error", fail)
  })
}