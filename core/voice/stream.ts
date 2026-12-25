/**
 * `core/voice/stream.ts` — streaming read-aloud (2.4.34): the sound starts while the audio is still being made.
 *
 * OpenCode's speech route streams the bytes as the provider makes them. The window plays them through `Audio.PlayFileAsync`
 * with a URL, which on Linux is `ffplay` (it plays while it downloads). apex serves one read as one live WAV at a loopback
 * URL (WAV, or CAF for ffplay): `StreamSession` joins the parts' PCM into one timeline (asking for the next part before the playhead gets to the end
 * of the current one), `Relay` is the little HTTP server that hands the timeline to the player. Everything here is pure
 * Node (no OpenCode, no config): the speech requests come in through `StreamOptions.open`, so tests fake them. Nothing here
 * logs text or audio.
 *
 * Only 16-bit PCM can be joined and cut to the second: raw PCM (`format: "pcm"`, 24 kHz mono, also Google's) and WAV
 * whose header says PCM 16-bit. MP3, Ogg or anything else is not streamed: the session stops before its first byte and
 * hands the whole clip to the old path (`Broke.clip`), which asks for no second request.
 */

import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { GOOGLE_PCM_RATE, audioKindOf } from "./speech.js"

/** Rate and channels of the joined PCM (always 16-bit). */
export interface Fmt {
  rate: number
  channels: number
}

/** The PCM layout of a reply's first bytes: where its samples start. `more`: the head is too short to tell. */
export type Sniff = { fmt: Fmt; skip: number } | "more" | undefined

/** Longest WAV head read looking for the `data` chunk. */
const WAV_HEAD_MAX = 4096

const u32 = (b: Uint8Array, at: number): number => (b[at] ?? 0) + (b[at + 1] ?? 0) * 256 + (b[at + 2] ?? 0) * 65536 + (b[at + 3] ?? 0) * 16777216
const u16 = (b: Uint8Array, at: number): number => (b[at] ?? 0) + (b[at + 1] ?? 0) * 256
const tag = (b: Uint8Array, at: number): string => String.fromCharCode(b[at] ?? 0, b[at + 1] ?? 0, b[at + 2] ?? 0, b[at + 3] ?? 0)

/**
 * What the first bytes of a speech reply are. Raw PCM (anything that is not a container, as `audioKindOf` says) is 24 kHz mono
 * 16-bit; a WAV is read up to its `data` chunk and must be PCM 16-bit (its sizes are not trusted: a stream may declare any).
 * MP3, Ogg and the rest: undefined. `last`: no more bytes will come.
 */
export function sniffPcm(head: Uint8Array, providerID: string, last: boolean): Sniff {
  if (head.length < 4) return last ? undefined : "more"
  const kind = audioKindOf(head, providerID)
  if (kind === "pcm") return { fmt: { rate: GOOGLE_PCM_RATE, channels: 1 }, skip: 0 }
  if (kind !== "wav") return undefined
  let fmt: Fmt | undefined
  for (let at = 12; at + 8 <= head.length; ) {
    const size = u32(head, at + 4)
    if (tag(head, at) === "fmt ") {
      if (at + 8 + 16 > head.length) break
      const format = u16(head, at + 8)
      const bits = u16(head, at + 22)
      // 1: PCM. 0xFFFE: extensible, whose sub-format is not read: accepted only as 16-bit.
      if ((format !== 1 && format !== 0xfffe) || bits !== 16) return undefined
      const channels = u16(head, at + 10)
      const rate = u32(head, at + 12)
      if (channels < 1 || channels > 2 || rate < 8000 || rate > 96000) return undefined
      fmt = { rate, channels }
    } else if (tag(head, at) === "data") {
      return fmt ? { fmt, skip: at + 8 } : undefined
    }
    at += 8 + size + (size % 2)
  }
  return last || head.length >= WAV_HEAD_MAX ? undefined : "more"
}

/** A WAV header for a stream of unknown length: both sizes at the maximum, which players read as "until the end". */
export function liveWavHeader(fmt: Fmt): Uint8Array {
  const out = new Uint8Array(44)
  const view = new DataView(out.buffer)
  const ascii = (at: number, text: string): void => {
    for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i)
  }
  ascii(0, "RIFF")
  view.setUint32(4, 0xffffffff, true)
  ascii(8, "WAVE")
  ascii(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, fmt.channels, true)
  view.setUint32(24, fmt.rate, true)
  view.setUint32(28, fmt.rate * fmt.channels * 2, true)
  view.setUint16(32, fmt.channels * 2, true)
  view.setUint16(34, 16, true)
  ascii(36, "data")
  view.setUint32(40, 0xffffffff, true)
  return out
}

/** The container of the live stream: WAV everywhere, CAF for ffplay (see `liveCafHeader`). */
export type Container = "wav" | "caf"

/**
 * A CAF header for a stream of unknown length (data chunk size -1: "to the end of the file"), 16-bit little-endian linear PCM.
 * ffplay, the player the desktop uses for a URL on Linux, reads at least 5 s of a WAV, AU or AIFF before it starts to sound
 * (its stream probe waits for 5 s of audio), so a slow provider starts the sound 5 s of audio late. A CAF stream starts in a
 * fraction of a second (measured with ffplay 7.1: 0.7 s against 2.7 s at twice real time, 0.7 s against 4.8 s at real time).
 */
export function liveCafHeader(fmt: Fmt): Uint8Array {
  const out = new Uint8Array(68)
  const view = new DataView(out.buffer)
  const ascii = (at: number, text: string): void => {
    for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i)
  }
  ascii(0, "caff")
  view.setUint16(4, 1)
  ascii(8, "desc")
  view.setBigInt64(12, 32n)
  view.setFloat64(20, fmt.rate)
  ascii(28, "lpcm")
  view.setUint32(32, 2) // little endian
  view.setUint32(36, fmt.channels * 2)
  view.setUint32(40, 1)
  view.setUint32(44, fmt.channels)
  view.setUint32(48, 16)
  ascii(52, "data")
  view.setBigInt64(56, -1n)
  // edit count (4 bytes of 0), then the samples
  return out
}

/** One speech request's reply as it arrives (core/ui-server.ts `serverStream`). */
export interface Upstream {
  status: number
  type: string
  chunks: AsyncIterable<Uint8Array>
}

/** Why a session stopped before the last part: the old path takes over at `part` (offset: the seconds of it already delivered). */
export interface Broke {
  part: number
  reason: "format" | "mixed" | "http" | "error" | "empty" | "timeout"
  /** `http`: the status, and the first bytes of the body (for a quota or rate limit). */
  status?: number
  body?: Uint8Array
  /** `format`: the whole reply, read to its end, so the old path asks for no second one. */
  clip?: Uint8Array
}

export interface StreamOptions {
  /** Parts of the read, and the one the session starts at. */
  parts: number
  start?: number
  providerID: string
  /** One request for part `index` through the speech route. Null: not reachable. Stops at `signal`. */
  open(index: number, signal: AbortSignal): Promise<Upstream | null>
  /** The read's own stop signal: it ends the session and its requests. */
  signal: AbortSignal
  /** Longest wait for the next chunk of a part. */
  idleMs: number
  /** The part after the current one is asked for when this many seconds (or fewer) of audio are left ahead of the playhead. */
  leadSeconds?: number
  now?: () => number
  onBroke?: (broke: Broke) => void
}

/** Seconds of audio kept behind the playhead (a resume goes back to where the playhead was). */
const KEEP_BEHIND = 20
/** Next part asked for this early when the playhead is starving (the part is made slower than it plays). */
const STARVE_SECONDS = 1.5
/** How long a part must have been arriving before its pace is judged. */
const STARVE_AFTER_MS = 1500
/** A resume goes back this far: the player starts late, and the last word heard again helps (gui/voice-model.ts RESUME_BACK). */
const RESUME_BACK = 0.5
/** Most bytes read of one reply that cannot be streamed (the same cap as core/ui-server.ts). */
const CLIP_MAX = 16 * 1024 * 1024
/** First bytes of an error reply kept (core/wb-voice-rpc.ts PROVIDER_BODY_MAX). */
const BODY_KEEP = 4096
/** Bytes written to the player at a time. */
const WRITE_STEP = 32 * 1024

interface Pipe {
  ctl: AbortController
  fmt?: Fmt
  /** When its first audio arrived. */
  firstAt?: number
  /** Whole frames, waiting to join the timeline. */
  data: Uint8Array[]
  ended: boolean
  fail?: Broke
}

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/** One read's live PCM: its parts joined in order, the playhead, and the bytes for each player that asks. */
export class StreamSession {
  readonly parts: number
  readonly start: number
  fmt: Fmt | undefined
  state: "running" | "done" | "broke" = "running"
  broke: Broke | undefined
  /** Bytes of the timeline so far, and the first one still kept. */
  total = 0
  private kept = 0
  private chunks: { at: number; data: Uint8Array }[] = []
  /** Part index → the byte its sound starts at / ends at (set as the parts arrive). */
  private partAt = new Map<number, number>()
  private partEnd = new Map<number, number>()
  private pipes = new Map<number, Pipe>()
  private current: number
  private waiters = new Set<() => void>()
  private closed = false
  private readonly timer: ReturnType<typeof setInterval>
  private readonly now: () => number
  /** The playhead: moving from `base` since `t0` while a player is fed, else stopped at `frozen`. */
  private playing = false
  private base = 0
  private t0 = 0
  private frozen = 0
  private sent = 0
  /** Some player was handed audio. */
  started = false
  /** A player is connected. */
  connected = false
  /** A player came for the URL (it may still wait for the first sound). */
  contacted = false

  constructor(private readonly opts: StreamOptions) {
    this.parts = opts.parts
    this.start = opts.start ?? 0
    this.current = this.start
    this.now = opts.now ?? Date.now
    opts.signal.addEventListener("abort", () => this.close(), { once: true })
    this.timer = setInterval(() => this.pace(), 250)
    this.timer.unref?.()
    void this.run()
  }

  private get bps(): number {
    return this.fmt ? this.fmt.rate * this.fmt.channels * 2 : 0
  }

  private get align(): number {
    return this.fmt ? this.fmt.channels * 2 : 2
  }

  private wake(): void {
    for (const check of [...this.waiters]) check()
  }

  private until(done: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const check = (): void => {
        if (!done()) return
        this.waiters.delete(check)
        resolve()
      }
      this.waiters.add(check)
      check()
    })
  }

  /** Ends the session: its requests stop, a player's stream ends where it is. */
  close(): void {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    for (const pipe of this.pipes.values()) {
      pipe.ended = true
      pipe.ctl.abort()
    }
    this.chunks = []
    this.wake()
  }

  get isClosed(): boolean {
    return this.closed
  }

  // ---- the parts ----

  /** Part `index`: asks for it and fills its pipe. Never throws. */
  private begin(index: number): Pipe {
    const ctl = new AbortController()
    const pipe: Pipe = { ctl, data: [], ended: false }
    this.pipes.set(index, pipe)
    const stop = (): void => ctl.abort()
    this.opts.signal.addEventListener("abort", stop, { once: true })
    const fail = (broke: Omit<Broke, "part">): void => {
      pipe.fail = { part: index, ...broke }
      pipe.ended = true
      this.wake()
    }
    void (async () => {
      try {
        const up = await this.opts.open(index, ctl.signal).catch(() => null)
        if (!up) return fail({ reason: "error" })
        const it = up.chunks[Symbol.asyncIterator]()
        const next = async (): Promise<IteratorResult<Uint8Array> | "idle" | "error"> => {
          let timer: ReturnType<typeof setTimeout> | undefined
          const idle = new Promise<"idle">((resolve) => {
            timer = setTimeout(() => resolve("idle"), this.opts.idleMs)
          })
          try {
            return await Promise.race([it.next(), idle])
          } catch {
            return "error"
          } finally {
            clearTimeout(timer)
          }
        }
        if (up.status < 200 || up.status >= 300) {
          let body: Uint8Array = new Uint8Array(0)
          for (let r = await next(); typeof r === "object" && !r.done && body.length < BODY_KEEP; r = await next()) body = concat(body, r.value)
          return fail({ reason: "http", status: up.status, body: body.subarray(0, BODY_KEEP) })
        }
        let head: Uint8Array = new Uint8Array(0)
        let sniffed = false
        let carry: Uint8Array = new Uint8Array(0)
        const push = (bytes: Uint8Array): void => {
          // Whole frames only: a cut inside a sample would shift every later byte.
          const all = carry.length > 0 ? concat(carry, bytes) : bytes
          const whole = all.length - (all.length % (pipe.fmt ? pipe.fmt.channels * 2 : 2))
          carry = all.subarray(whole)
          if (whole > 0) {
            pipe.firstAt ??= this.now()
            pipe.data.push(all.subarray(0, whole))
          }
          this.wake()
        }
        const settle = (last: boolean): "format" | "ok" | "more" => {
          const sniff = sniffPcm(head, this.opts.providerID, last)
          if (sniff === "more") return "more"
          if (!sniff) return "format"
          pipe.fmt = sniff.fmt
          sniffed = true
          push(head.subarray(sniff.skip))
          return "ok"
        }
        for (;;) {
          const r = await next()
          if (r === "idle") return fail({ reason: "timeout" })
          if (r === "error") return fail({ reason: "error" })
          if (r.done) break
          if (sniffed) {
            push(r.value)
            continue
          }
          head = concat(head, r.value)
          const seen = settle(false)
          if (seen === "format") {
            // Not PCM: read the reply to its end (it is the part, whole) and give it to the old path.
            let clip = head
            for (let more = await next(); typeof more === "object" && !more.done && clip.length < CLIP_MAX; more = await next()) clip = concat(clip, more.value)
            return fail({ reason: "format", clip })
          }
        }
        if (!sniffed) {
          if (head.length === 0) return fail({ reason: "empty" })
          const seen = settle(true)
          if (seen !== "ok") return fail({ reason: "format", clip: head })
        }
        pipe.ended = true
        this.wake()
      } catch {
        fail({ reason: "error" })
      } finally {
        this.opts.signal.removeEventListener("abort", stop)
        ctl.abort()
      }
    })()
    return pipe
  }

  /** Joins the parts, in order, into the timeline. */
  private async run(): Promise<void> {
    for (let index = this.start; index < this.parts; index++) {
      this.current = index
      // The first part is asked for at once; the others when `pace` says the playhead is close enough.
      if (index === this.start) this.begin(index)
      await this.until(() => this.closed || this.pipes.has(index))
      if (this.closed) return
      const pipe = this.pipes.get(index)!
      for (;;) {
        await this.until(() => this.closed || pipe.data.length > 0 || pipe.ended)
        if (this.closed) return
        if (pipe.fmt && pipe.data.length > 0) {
          if (!this.fmt) this.fmt = pipe.fmt
          else if (this.fmt.rate !== pipe.fmt.rate || this.fmt.channels !== pipe.fmt.channels) return this.giveUp({ part: index, reason: "mixed" })
        }
        for (const data of pipe.data.splice(0)) this.append(index, data)
        if (pipe.fail) return this.giveUp(pipe.fail)
        if (pipe.ended) break
      }
      this.partEnd.set(index, this.total)
      this.wake()
    }
    this.state = "done"
    clearInterval(this.timer)
    this.wake()
  }

  private append(index: number, data: Uint8Array): void {
    if (!this.partAt.has(index)) this.partAt.set(index, this.total)
    this.chunks.push({ at: this.total, data })
    this.total += data.length
    this.wake()
  }

  private giveUp(broke: Broke): void {
    this.broke = broke
    this.state = "broke"
    clearInterval(this.timer)
    // What is already asked for ahead is not used: the old path asks for its own parts.
    for (const [index, pipe] of this.pipes) {
      if (index <= broke.part) continue
      pipe.ended = true
      pipe.ctl.abort()
    }
    this.opts.onBroke?.(broke)
    this.wake()
  }

  /** Asks for the next part when the playhead is close to the end of what is there. Every 250 ms. */
  private pace(): void {
    if (this.closed || this.state !== "running") return
    const index = this.current
    const ahead = this.bps > 0 ? (this.total - this.head()) / this.bps : 0
    const pipe = this.pipes.get(index)
    if (!pipe) {
      // The part before is all in the timeline: its successor is asked for once what is left to hear is short.
      if (ahead <= (this.opts.leadSeconds ?? 8)) this.begin(index)
    } else if (!pipe.ended && this.started && pipe.firstAt !== undefined && this.now() - pipe.firstAt >= STARVE_AFTER_MS && ahead <= STARVE_SECONDS && index + 1 < this.parts && !this.pipes.has(index + 1)) {
      // After a while of sound the playhead is about to catch up with a part that is still being made (it is made no faster than
      // it plays): the next one is asked for now. A part made much faster than it plays is not waited for.
      this.begin(index + 1)
    }
    // Audio far behind the playhead is dropped: a long read stays small.
    const keep = this.head() - KEEP_BEHIND * this.bps
    while (this.chunks.length > 1 && this.chunks[0]!.at + this.chunks[0]!.data.length <= keep) this.chunks.shift()
    this.kept = this.chunks[0]?.at ?? this.total
  }

  // ---- the playhead ----

  /** Bytes of the timeline the player has got to: it moves in real time while it is fed, and never passes what it was sent. */
  head(): number {
    if (!this.playing) return this.frozen
    return Math.min(this.sent, this.base + Math.floor(((this.now() - this.t0) / 1000) * this.bps / this.align) * this.align)
  }

  /** Where the playhead is, as part and seconds into it. */
  where(): { part: number; offset: number } {
    const head = this.head()
    let part = this.start
    for (const [index, at] of this.partAt) if (at <= head && index >= part) part = index
    return { part, offset: this.bps > 0 ? Math.max(0, (head - (this.partAt.get(part) ?? 0)) / this.bps) : 0 }
  }

  /** The share of the playing part that was heard (0 while its end is not known). */
  fraction(): number {
    const { part, offset } = this.where()
    const at = this.partAt.get(part)
    const end = this.partEnd.get(part)
    return at === undefined || end === undefined || end <= at ? 0 : Math.min(1, (offset * this.bps) / (end - at))
  }

  /** The byte a new player starts at after a pause: where the playhead stopped, a little back. Undefined when that is no longer kept. */
  resumeByte(): number | undefined {
    const back = Math.floor((RESUME_BACK * this.bps) / this.align) * this.align
    const at = Math.max(0, this.frozen - back)
    return at >= this.kept ? at : undefined
  }

  /** Where the old path goes on once the player has stopped: `played`, whether it heard everything it was given. */
  resume(played: boolean): { part: number; offset: number } {
    if (played && this.broke) {
      const at = this.partAt.get(this.broke.part)
      return { part: this.broke.part, offset: at === undefined || this.bps === 0 ? 0 : (this.total - at) / this.bps }
    }
    return this.where()
  }

  // ---- a player ----

  /** Streams the timeline from byte `from` to `res` until the session ends or the player goes. */
  async serve(res: ServerResponse, from: number, container: Container = "wav"): Promise<void> {
    await this.until(() => this.closed || this.fmt !== undefined || this.state !== "running")
    const fmt = this.fmt
    if (!fmt || this.closed) {
      res.writeHead(502, { "cache-control": "no-store" })
      res.end()
      return
    }
    let gone = false
    res.on("close", () => {
      gone = true
      this.wake()
    })
    this.connected = true
    this.playing = false
    this.frozen = from
    res.writeHead(200, { "content-type": container === "caf" ? "audio/x-caf" : "audio/wav", "cache-control": "no-store", connection: "close" })
    res.write(container === "caf" ? liveCafHeader(fmt) : liveWavHeader(fmt))
    let cursor = from
    for (;;) {
      if (gone || this.closed) break
      if (cursor < this.total) {
        const data = this.slice(cursor, WRITE_STEP)
        if (!data) break
        const now = this.now()
        // Fed again after running dry: the playhead is where the sent bytes ended, not where the clock says.
        if (!this.playing || this.head() >= cursor) {
          this.base = cursor
          this.t0 = now
          this.playing = true
        }
        cursor += data.length
        this.sent = cursor
        this.started = true
        if (!res.write(data)) {
          await new Promise<void>((resolve) => {
            const done = (): void => (res.off("drain", done), res.off("close", done), resolve())
            res.once("drain", done)
            res.once("close", done)
          })
        }
        continue
      }
      if (this.state !== "running") {
        res.end()
        break
      }
      await this.until(() => gone || this.closed || cursor < this.total || this.state !== "running")
    }
    // The playhead stops where it was.
    this.frozen = this.head()
    this.playing = false
    this.connected = false
    if (!gone) res.end()
    this.wake()
  }

  /** Up to `max` bytes of the timeline from `at`, whole frames; undefined when `at` is no longer kept. */
  private slice(at: number, max: number): Uint8Array | undefined {
    for (const chunk of this.chunks) {
      if (at < chunk.at || at >= chunk.at + chunk.data.length) continue
      const from = at - chunk.at
      return chunk.data.subarray(from, Math.min(chunk.data.length, from + max))
    }
    return undefined
  }
}

// ============================================================================
// The loopback server
// ============================================================================

/** How long a URL waits for its player. */
export const TICKET_MS = 15_000

interface Ticket {
  session: StreamSession
  from: number
  container: Container
  timer: ReturnType<typeof setTimeout>
}

/**
 * One loopback HTTP server for the players. `127.0.0.1` on a random port, a URL per player holding an unguessable token that
 * serves once, no listing, no CORS headers, nothing logged. The server exists only while a URL waits or a player is connected.
 */
export class Relay {
  constructor(private readonly ttlMs = TICKET_MS) {}

  private server: Server | undefined
  private listening: Promise<number> | undefined
  private port = 0
  private readonly tickets = new Map<string, Ticket>()
  private active = 0

  /** The URL a player opens to hear `session` from byte `from`. Earlier URLs of that session stop working. */
  async issue(session: StreamSession, from: number, container: Container = "wav"): Promise<string> {
    for (const [token, ticket] of this.tickets) if (ticket.session === session) this.revoke(token)
    const port = await this.listen()
    const token = randomBytes(18).toString("base64url")
    const timer = setTimeout(() => this.revoke(token), this.ttlMs)
    timer.unref?.()
    this.tickets.set(token, { session, from, container, timer })
    return `http://127.0.0.1:${port}/${token}`
  }

  /** Ends everything of `session`: its waiting URL is void, a player's stream ends. */
  drop(session: StreamSession): void {
    for (const [token, ticket] of this.tickets) if (ticket.session === session) this.revoke(token)
    session.close()
  }

  private revoke(token: string): void {
    const ticket = this.tickets.get(token)
    if (!ticket) return
    clearTimeout(ticket.timer)
    this.tickets.delete(token)
    this.idle()
  }

  private idle(): void {
    if (this.tickets.size > 0 || this.active > 0 || !this.server) return
    const server = this.server
    this.server = undefined
    this.listening = undefined
    server.close()
  }

  private listen(): Promise<number> {
    if (this.listening) return this.listening
    const server = createServer((req, res) => this.handle(req, res))
    server.on("clientError", (_err, socket) => socket.destroy())
    this.server = server
    this.listening = new Promise<number>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        this.port = (server.address() as { port: number }).port
        server.unref()
        resolve(this.port)
      })
    })
    this.listening.catch(() => {
      this.server = undefined
      this.listening = undefined
    })
    return this.listening
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const nothing = (): void => {
      res.writeHead(404, { "cache-control": "no-store" })
      res.end()
    }
    const address = req.socket.remoteAddress
    const loopback = address === "127.0.0.1" || address === "::ffff:127.0.0.1" || address === "::1"
    // The Host must be the one the URL had: a page that rebinds a name to 127.0.0.1 is refused.
    const token = req.url?.startsWith("/") ? req.url.slice(1) : ""
    const ticket = req.method === "GET" && loopback && req.headers.host === `127.0.0.1:${this.port}` ? this.tickets.get(token) : undefined
    if (!ticket) return nothing()
    // One URL, one read.
    this.active++
    res.on("close", () => {
      this.active--
      this.idle()
    })
    this.revoke(token)
    ticket.session.contacted = true
    void ticket.session.serve(res, ticket.from, ticket.container).catch(() => res.destroy())
  }
}
