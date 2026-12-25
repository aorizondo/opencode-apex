/**
 * Streaming read-aloud, core half (core/voice/stream.ts): what the first bytes of a reply are, a session joining the parts into
 * one live PCM timeline, and the loopback relay that hands it to a player (one-time URL, loopback only, nothing else served).
 * A fake provider that makes audio slowly, real HTTP clients over loopback. No OpenCode, no player, no sound.
 *
 * Run: bun test/wb-voice-stream.test.ts
 */

import { request } from "node:http"
import { pcmFmt, wavWith } from "../core/voice/speech.js"
import { Relay, StreamSession, liveWavHeader, sniffPcm, type Broke, type Upstream } from "../core/voice/stream.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail !== "" ? ` — ${String(detail)}` : ""}`)
  }
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const RATE = 24000
/** `seconds` of a recognisable 16-bit mono signal: sample i of part `seed` is a function of both, so a join out of order or with a gap differs. */
const pcm = (seconds: number, seed: number): Uint8Array => {
  const n = Math.round(seconds * RATE)
  const out = new Uint8Array(n * 2)
  const view = new DataView(out.buffer)
  for (let i = 0; i < n; i++) view.setInt16(i * 2, ((i * 31 + seed * 4001) % 30000) - 15000, true)
  return out
}
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let at = 0
  for (const p of parts) (out.set(p, at), (at += p.length))
  return out
}
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i])

/** A reply that makes `data` in `step`-byte chunks, one every `everyMs` after `firstMs`; `fail` throws after that many bytes. */
function slow(data: Uint8Array, opts: { firstMs?: number; everyMs?: number; step?: number; signal?: AbortSignal; failAfter?: number; status?: number; type?: string } = {}): Upstream {
  const { firstMs = 0, everyMs = 0, step = 2000, signal, failAfter, status = 200, type = "audio/pcm" } = opts
  return {
    status,
    type,
    chunks: (async function* () {
      for (let waited = 0; waited < firstMs && !signal?.aborted; waited += 25) await sleep(25)
      for (let at = 0; at < data.length; at += step) {
        if (signal?.aborted) return
        if (failAfter !== undefined && at >= failAfter) throw new Error("provider cut")
        yield data.subarray(at, Math.min(data.length, at + step))
        if (everyMs > 0) await sleep(everyMs)
      }
    })(),
  }
}

interface Rig {
  session: StreamSession
  relay: Relay
  ctl: AbortController
  /** When each part was asked for (ms from the start), in call order, with its index. */
  asked: { index: number; at: number }[]
  /** Parts whose request was stopped by the read's signal. */
  aborted: Set<number>
  broke: Broke[]
  t0: number
}

function rig(parts: number, make: (index: number, signal: AbortSignal) => Upstream | null, extra: Partial<ConstructorParameters<typeof StreamSession>[0]> = {}, ttl?: number): Rig {
  const ctl = new AbortController()
  const asked: Rig["asked"] = []
  const aborted = new Set<number>()
  const broke: Broke[] = []
  const t0 = Date.now()
  const session = new StreamSession({
    parts,
    providerID: "opencode",
    signal: ctl.signal,
    idleMs: 3000,
    leadSeconds: 1,
    open: async (index, signal) => {
      asked.push({ index, at: Date.now() - t0 })
      signal.addEventListener("abort", () => aborted.add(index), { once: true })
      return make(index, signal)
    },
    onBroke: (b) => broke.push(b),
    ...extra,
  })
  return { session, relay: new Relay(ttl), ctl, asked, aborted, broke, t0 }
}

/** GET `url` with node's http (so the Host and method can be chosen). The body is read to its end unless `stopAfter` bytes come first. */
function get(url: string, opts: { method?: string; host?: string; stopAfter?: number; stopAfterMs?: number; onFirst?: () => void } = {}): Promise<{ status: number; headers: Record<string, unknown>; body: Uint8Array; firstAt: number; endedAt: number }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const t0 = Date.now()
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: opts.method ?? "GET", headers: opts.host ? { host: opts.host } : {} }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      let firstAt = 0
      const done = (): void => resolve({ status: res.statusCode ?? 0, headers: res.headers as Record<string, unknown>, body: new Uint8Array(Buffer.concat(chunks)), firstAt, endedAt: Date.now() - t0 })
      res.on("data", (d: Buffer) => {
        if (firstAt === 0) {
          firstAt = Date.now() - t0
          opts.onFirst?.()
        }
        chunks.push(d)
        size += d.length
        if (opts.stopAfter !== undefined && size >= opts.stopAfter) {
          req.destroy()
          done()
        }
      })
      res.on("end", done)
      res.on("error", () => done())
      res.on("close", done)
    })
    req.on("error", reject)
    if (opts.stopAfterMs !== undefined) setTimeout(() => req.destroy(), opts.stopAfterMs)
    req.end()
  })
}

const refused = (url: string): Promise<boolean> => get(url).then(() => false, () => true)
const dataOf = (wav: Uint8Array): Uint8Array => wav.subarray(44)

// ===========================================================================
console.log("\n## What the first bytes are (sniffPcm)")
{
  const raw = sniffPcm(new Uint8Array([1, 0, 2, 0, 3, 0]), "opencode", false)
  check("raw PCM: 24 kHz mono, nothing to skip", typeof raw === "object" && raw.skip === 0 && raw.fmt.rate === 24000 && raw.fmt.channels === 1)
  check("fewer than 4 bytes: ask for more, and undefined once there is no more", sniffPcm(new Uint8Array([1, 2]), "opencode", false) === "more" && sniffPcm(new Uint8Array([1, 2]), "opencode", true) === undefined)
  const wav = wavWith(pcmFmt(22050, 1), pcm(0.1, 1))
  const w = sniffPcm(wav, "opencode", false)
  check("WAV: its own rate, samples start after the data header", typeof w === "object" && w.fmt.rate === 22050 && w.skip === 44, JSON.stringify(w))
  const stereo = sniffPcm(wavWith(pcmFmt(16000, 2), pcm(0.1, 1)), "opencode", false)
  check("WAV stereo is read too", typeof stereo === "object" && stereo.fmt.channels === 2)
  check("WAV cut inside its header: more; the header alone, at the end: undefined", sniffPcm(wav.subarray(0, 30), "opencode", false) === "more" && sniffPcm(wav.subarray(0, 30), "opencode", true) === undefined)
  check("WAV 8-bit is not joined", sniffPcm(wavWith(pcmFmt(16000, 1, 8), new Uint8Array(100)), "opencode", false) === undefined)
  check("MP3 (ID3 or frame sync) and Ogg are not streamed", sniffPcm(new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0]), "opencode", false) === undefined && sniffPcm(new Uint8Array([0xff, 0xfb, 0x90, 0x64]), "opencode", false) === undefined && sniffPcm(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0]), "opencode", false) === undefined)
  check("Google's raw PCM that looks like an MPEG sync is still PCM", typeof sniffPcm(new Uint8Array([0xff, 0xfb, 0x90, 0x64]), "google", false) === "object")
  const header = liveWavHeader({ rate: 24000, channels: 1 })
  const info = sniffPcm(cat(header, new Uint8Array(4)), "opencode", false)
  check("the live header is a WAV that says PCM 16-bit, with the sizes at the maximum", header.length === 44 && typeof info === "object" && info.fmt.rate === 24000 && info.skip === 44 && new DataView(header.buffer).getUint32(40, true) === 0xffffffff)
}

// ===========================================================================
console.log("\n## First bytes are relayed before the clip ends; the parts join without a gap, in order")
{
  const parts = [pcm(2, 1), pcm(1.5, 2), pcm(1, 3)]
  // 2000-byte chunks (not frame sized: 1001 and 3 odd sizes below too), made at about real time, after a 300 ms start.
  const r = rig(3, (index, signal) => slow(parts[index]!, { firstMs: 300, everyMs: 20, step: 4800, signal }))
  const url = await r.relay.issue(r.session, 0)
  const got = await get(url)
  const want = cat(...parts)
  check("the answer is a WAV of unknown length", got.status === 200 && got.headers["content-type"] === "audio/wav" && !("content-length" in got.headers) && new DataView(got.body.buffer, got.body.byteOffset).getUint32(40, true) === 0xffffffff)
  check("the samples are the three parts back to back: no gap, no repeat, in order", same(dataOf(got.body), want), `${dataOf(got.body).length} vs ${want.length}`)
  check("the first byte reached the player long before the clip was complete", got.firstAt < 800 && got.endedAt > 1500, `first ${got.firstAt} ms, end ${got.endedAt} ms`)
  check("the parts were asked for in order, each once", JSON.stringify(r.asked.map((a) => a.index)) === "[0,1,2]", JSON.stringify(r.asked))
  check("the session is done, nothing broke", r.session.state === "done" && r.broke.length === 0)
  check("the URL had no CORS headers and was not cacheable", !Object.keys(got.headers).some((k) => k.startsWith("access-control")) && got.headers["cache-control"] === "no-store")
  r.ctl.abort()
}
{
  // Chunks of odd sizes, a WAV part (header stripped), and a part ending in half a sample: still one exact timeline.
  const a = pcm(0.5, 4)
  const b = pcm(0.5, 5)
  const wav = wavWith(pcmFmt(24000, 1), b)
  const c = pcm(0.25, 6)
  const make = (index: number): Upstream => {
    if (index === 0) return slow(a, { step: 1001 })
    if (index === 1) return slow(wav, { step: 777 })
    return slow(cat(c, new Uint8Array([9])), { step: 1333 })
  }
  const r = rig(3, make)
  const got = await get(await r.relay.issue(r.session, 0))
  check("odd chunk sizes, a WAV part and a trailing half sample: exact", same(dataOf(got.body), cat(a, b, c)), `${dataOf(got.body).length} vs ${a.length + b.length + c.length}`)
  r.ctl.abort()
}

console.log("\n## The next part is asked for before the playhead gets to the end of the current one")
{
  // Parts are made at once (a fast provider), so what decides is the playhead: 4 parts of 1 s, lead 1 s.
  const parts = [pcm(1, 1), pcm(1, 2), pcm(1, 3), pcm(1, 4)]
  const r = rig(4, (index) => slow(parts[index]!), { leadSeconds: 1 })
  const got = await get(await r.relay.issue(r.session, 0))
  const at = r.asked.map((a) => a.at)
  check("all four parts, exact", same(dataOf(got.body), cat(...parts)))
  // Part 1 is asked for once the first part is done and ≤ 1 s is left ahead: about 0 s in. Part 3 only about 2 s in, not at the start.
  check("each part is asked for ahead of the sound, not all at once at the start", at[0]! < 200 && at[3]! >= 1500 && at[3]! < 3300, JSON.stringify(at))
  check("and before the previous part has been heard to its end", at[2]! < 2300 && at[2]! > at[1]!, JSON.stringify(at))
  r.ctl.abort()
}
{
  // A part made no faster than it plays (here 4 s of sound in 4 s): once the playhead is about to catch up with it, after 1.5 s of
  // sound, the next one is asked for while this one is still being made. One made much faster than it plays is not waited for.
  const parts = [pcm(4, 1), pcm(1, 2)]
  const r = rig(2, (index, signal) => slow(parts[index]!, { everyMs: 100, step: 4800, signal }), { leadSeconds: 0.2 })
  const got = await get(await r.relay.issue(r.session, 0))
  check("a part made as slowly as it plays: the next request starts about 1.5 s in, well before it is complete (4 s)", r.asked[1]!.at >= 1400 && r.asked[1]!.at < 2600 && same(dataOf(got.body), cat(...parts)), JSON.stringify(r.asked))
  r.ctl.abort()
}

// ===========================================================================
console.log("\n## Stop cancels the request to the provider")
{
  const r = rig(3, (index, signal) => slow(pcm(10, index), { everyMs: 30, step: 4800, signal }))
  const url = await r.relay.issue(r.session, 0)
  const reading = get(url)
  await sleep(500)
  check("a request is in flight", r.asked.length >= 1 && !r.aborted.has(0))
  r.ctl.abort()
  const got = await reading
  await sleep(50)
  check("stop: the request to the provider is aborted", r.aborted.has(0))
  check("stop: the player's stream ends, with what it had", got.body.length > 44 && got.body.length < 10 * 48000)
  check("stop: no part after the current one was asked for", r.asked.every((a) => a.index === 0))
  check("stop: the server's door is closed, nothing listens any more", await refused(url))
}
{
  const r = rig(2, (index, signal) => slow(pcm(5, index), { everyMs: 20, step: 4800, signal }))
  const url = await r.relay.issue(r.session, 0)
  const got = await get(url, { stopAfter: 20_000 })
  await sleep(30)
  check("the player hanging up keeps the read (a pause): requests go on, nothing is aborted", got.body.length >= 20_000 && !r.aborted.has(0) && !r.session.isClosed)
  r.relay.drop(r.session)
  await sleep(30)
  check("dropping the session aborts what it asked for", r.aborted.has(0) && r.session.isClosed)
}

// ===========================================================================
console.log("\n## The URL: one read, the right token, a short life, loopback only")
{
  const r = rig(1, () => slow(pcm(1, 1)))
  const url = await r.relay.issue(r.session, 0)
  const u = new URL(url)
  check("it points at 127.0.0.1 with a port and an unguessable token of its own", u.hostname === "127.0.0.1" && Number(u.port) > 0 && /^\/[\w-]{24}$/.test(u.pathname), url.replace(/\/[^/]+$/, "/<token>"))
  const wrong = await get(`${u.origin}/${"x".repeat(24)}`)
  check("a wrong token: 404 with no body", wrong.status === 404 && wrong.body.length === 0)
  const listing = await get(`${u.origin}/`)
  check("no listing: the root is a 404", listing.status === 404 && listing.body.length === 0)
  const head = await get(url, { method: "HEAD" })
  check("only GET: HEAD and POST are 404 and do not use the token", head.status === 404 && (await get(url, { method: "POST" })).status === 404)
  const rebound = await get(url, { host: `evil.example:${u.port}` })
  check("another Host (a rebound name) is refused and does not use the token", rebound.status === 404)
  const first = await get(url)
  check("the token serves once: the first read gets the audio", first.status === 200 && dataOf(first.body).length === 48000)
  const second = await get(url).catch(() => undefined)
  check("a second read of the same URL gets nothing (404, or the door is already shut)", second === undefined || second.status === 404)
  r.ctl.abort()
}
{
  const r = rig(1, () => slow(pcm(1, 1)), {}, 80)
  const url = await r.relay.issue(r.session, 0)
  await sleep(150)
  const late = await get(url).catch(() => undefined)
  check("a URL nobody used dies after its short life", late === undefined || late.status === 404)
  check("and the server closes with it: nothing listens", await refused(url))
  r.ctl.abort()
}
{
  const r = rig(1, () => slow(pcm(1, 1)))
  const first = await r.relay.issue(r.session, 0)
  const second = await r.relay.issue(r.session, 0)
  const old = await get(first).catch(() => undefined)
  check("a new URL for the same read voids the earlier one", (old === undefined || old.status === 404) && (await get(second)).status === 200)
  r.ctl.abort()
}
{
  const a = rig(1, () => slow(pcm(1, 1)))
  const b = rig(1, () => slow(pcm(1, 2)))
  const shared = new Relay()
  const urlA = await shared.issue(a.session, 0)
  const urlB = await shared.issue(b.session, 0)
  check("one server, one port, serves several reads by their own token", new URL(urlA).port === new URL(urlB).port && new URL(urlA).pathname !== new URL(urlB).pathname)
  const gotB = await get(urlB)
  check("each token serves its own read", same(dataOf(gotB.body), pcm(1, 2)))
  shared.drop(a.session)
  a.ctl.abort()
  b.ctl.abort()
}
{
  const r = rig(1, () => slow(pcm(1, 1)))
  const url = await r.relay.issue(r.session, 0)
  const port = Number(new URL(url).port)
  const net = await import("node:net")
  const { networkInterfaces } = await import("node:os")
  const reach = (host: string) =>
    new Promise<boolean>((resolve) => {
      const s = net.connect({ host, port }, () => (resolve(true), s.destroy()))
      s.on("error", () => resolve(false))
    })
  const other = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)
  check("the server is reachable on 127.0.0.1", await reach("127.0.0.1"))
  check(other ? "and on no other address of this machine" : "and on no other address (this machine has none to try)", !other || !(await reach(other.address)))
  r.ctl.abort()
}

// ===========================================================================
console.log("\n## Pause and resume: a new URL goes on where the playhead stopped")
{
  const parts = [pcm(3, 1), pcm(2, 2)]
  const r = rig(2, (index) => slow(parts[index]!), { leadSeconds: 1 })
  const url = await r.relay.issue(r.session, 0)
  // The player hears 1.2 s (it reads fast, but the playhead moves in real time) and is stopped, like Audio.Stop on pause.
  await get(url, { stopAfterMs: 1200 })
  await sleep(60)
  const heardUntil = r.session.where()
  check("the playhead stopped at the real time heard, inside the first part", heardUntil.part === 0 && heardUntil.offset > 0.5 && heardUntil.offset < 2.4, JSON.stringify(heardUntil))
  const at = r.session.resumeByte()
  check("a resume point is kept, a little before where it stopped", at !== undefined && at % 2 === 0 && at < r.session.head() + 1, `${at} vs ${r.session.head()}`)
  await sleep(300)
  const stillThere = r.session.where()
  check("while nobody is connected the playhead does not move", stillThere.offset === heardUntil.offset, JSON.stringify([heardUntil, stillThere]))
  const again = await get(await r.relay.issue(r.session, at!))
  const all = cat(...parts)
  check("the new URL continues from there: its samples are the timeline from the resume point on", same(dataOf(again.body), all.subarray(at!)), `${dataOf(again.body).length} vs ${all.length - at!}`)
  r.ctl.abort()
}

// ===========================================================================
console.log("\n## When streaming cannot work, the part-by-part path takes over without losing or repeating text")
{
  const mp3 = new Uint8Array(3000)
  mp3.set([0x49, 0x44, 0x33, 4, 0, 0])
  const r = rig(2, () => slow(mp3, { step: 700, type: "audio/mpeg" }))
  const res = await get(await r.relay.issue(r.session, 0))
  await sleep(20)
  check("a format that cannot be joined (MP3): the player gets a 502 and nothing", res.status === 502 && res.body.length === 0)
  const b = r.broke[0]
  check("nothing sounded: the old path starts at part 0, second 0", r.session.state === "broke" && b?.reason === "format" && r.session.resume(false).part === 0 && r.session.resume(false).offset === 0)
  check("the whole reply was read to its end and kept for the old path (no second request for that part)", b?.clip?.length === 3000 && r.asked.length === 1, `${b?.clip?.length} / ${r.asked.length}`)
  r.ctl.abort()
}
for (const [name, make, reason] of [
  ["provider answers 500", (): Upstream => ({ status: 500, type: "application/json", chunks: slow(new TextEncoder().encode('{"error":"x"}')).chunks }), "http"],
  ["route unreachable", (): null => null, "error"],
  ["reply with no body", (): Upstream => slow(new Uint8Array(0)), "empty"],
  ["provider never sends a byte", (): Upstream => slow(pcm(1, 1), { firstMs: 5000 }), "timeout"],
  ["provider fails before the first byte", (): Upstream => slow(pcm(1, 1), { failAfter: 0 }), "error"],
] as const) {
  const r = rig(2, make, { idleMs: 300 })
  const res = await get(await r.relay.issue(r.session, 0))
  check(`${name}: an error before the first sound → 502 for the player, old path at the start of the text`, res.status === 502 && r.broke[0]?.reason === reason && r.session.resume(false).part === 0 && r.session.resume(false).offset === 0, JSON.stringify([res.status, r.broke[0]?.reason]))
  r.ctl.abort()
}
{
  const r = rig(3, (index) => (index === 1 ? slow(wavWith(pcmFmt(16000, 1), pcm(1, 2)), { step: 3000 }) : slow(pcm(1, index), { step: 3000 })))
  const res = await get(await r.relay.issue(r.session, 0))
  check("parts that cannot be joined (another rate): the stream ends at the end of the part before, cleanly", res.status === 200 && same(dataOf(res.body), pcm(1, 0)) && r.broke[0]?.reason === "mixed")
  const next = r.session.resume(true)
  check("and the old path goes on at the next part, from its start", next.part === 1 && next.offset === 0, JSON.stringify(next))
  r.ctl.abort()
}
{
  // Part 1 dies after 1 s of its 2 s: what was heard is part 0 and 1 s of part 1; the old path continues inside part 1 at that second.
  const p1 = pcm(2, 2)
  const r = rig(3, (index) => (index === 1 ? slow(p1, { step: 4800, failAfter: 48000, everyMs: 5 }) : slow(pcm(1, index), { step: 4800 })))
  const res = await get(await r.relay.issue(r.session, 0))
  check("a part that fails in the middle: the player hears everything before it and half a second of it", res.status === 200 && same(dataOf(res.body), cat(pcm(1, 0), p1.subarray(0, 48000))), `${dataOf(res.body).length}`)
  const next = r.session.resume(true)
  check("the old path goes on in that part at the second the stream got to (nothing repeated, nothing lost)", next.part === 1 && Math.abs(next.offset - 1) < 0.001, JSON.stringify(next))
  r.ctl.abort()
}
{
  // The player dies by itself (not paused): the old path goes on where the playhead was.
  const r = rig(2, (index) => slow(pcm(4, index), { everyMs: 10, step: 4800 }))
  await get(await r.relay.issue(r.session, 0), { stopAfterMs: 1000 })
  await sleep(60)
  const next = r.session.resume(false)
  check("the player's own failure: resume from the playhead, inside the first part", next.part === 0 && next.offset > 0.6 && next.offset < 1.4, JSON.stringify(next))
  r.ctl.abort()
}

// ===========================================================================
console.log("\n## A long text: many parts, one stream, memory stays small")
{
  const parts = Array.from({ length: 60 }, (_, i) => pcm(0.2, i))
  const r = rig(60, (index) => slow(parts[index]!, { step: 3000 }), { leadSeconds: 1000 })
  const got = await get(await r.relay.issue(r.session, 0))
  check("60 parts: exact and in order", same(dataOf(got.body), cat(...parts)))
  check("each asked for once, in order", r.asked.length === 60 && r.asked.every((a, i) => a.index === i))
  r.ctl.abort()
}
{
  // The playhead clock is injected: once the sound is 40 s in, what is more than 20 s behind it is no longer kept.
  let now = 1_000_000
  const parts = Array.from({ length: 6 }, (_, i) => pcm(10, i))
  // Five parts at once and a sixth that never finishes in time, so the session is still running when the clock moves.
  const r = rig(6, (index, signal) => (index === 5 ? slow(parts[5]!, { step: 4800, everyMs: 100, signal }) : slow(parts[index]!, { step: 480000 })), { now: () => now, leadSeconds: 1000 })
  const reading = get(await r.relay.issue(r.session, 0))
  await sleep(700)
  now += 40_000
  await sleep(600)
  const kept = (r.session as unknown as { kept: number }).kept
  const bps = RATE * 2
  check("far behind the playhead nothing is kept: a long read stays small", kept > 0 && kept <= r.session.head() - 19.9 * bps, `kept from ${kept / bps} s, playhead ${r.session.head() / bps} s`)
  check("and a pause that far back is refused, never wrong", r.session.resumeByte() === undefined || r.session.resumeByte()! >= kept)
  r.ctl.abort()
  await reading
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
