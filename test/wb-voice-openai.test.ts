/**
 * Read-aloud through an OpenAI-compatible server (core/voice/openai-speech.ts, voice.tts.engine "openai" in
 * core/wb-voice-rpc.ts): URL rules, the request, the per-language voice, the errors and the key. A fake fetch stands
 * in for the server; no network, no real key.
 * Run: bun test/wb-voice-openai.test.ts
 */
import { apexConfigSchema } from "../core/config.js"
import { createVoiceHandlers, type VoiceApprovalAnswer, type VoiceApprovalRequest, type VoiceDeps } from "../core/wb-voice-rpc.js"
import { OPENAI_SPEECH_MAX_BYTES, repairWavSizes, speechTargetOf } from "../core/voice/openai-speech.js"
import { bytesToBase64 } from "../core/voice/engine.js"
import { pcmFmt, wavWith } from "../core/voice/speech.js"
import type { VoiceDaemonPort } from "../core/voice-client.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail)
  }
}

const KEY = "sk-kokoro-SECRET-4242"
const WAV = wavWith(pcmFmt(24000), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))
const ID3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0])
const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 0])
const RETRY_DAILY = JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Quota exceeded per day for this project. Please retry in 1h13m23.4s." } })
const RETRY_MINUTE = JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Too many requests. Please try again in 20s." } })

interface Call {
  url: string
  init: RequestInit
}

interface Harness {
  readonly calls: Call[]
  readonly approvals: VoiceApprovalRequest[]
  readonly warnings: string[]
  readonly handlers: ReturnType<typeof createVoiceHandlers>
}

/** Handlers over a fake fetch. `reply` answers each request; `tts` is the voice.tts block (engine openai by default). */
function harness(opts: {
  tts?: Record<string, unknown>
  reply?: (url: string, init: RequestInit) => Promise<Response>
  keys?: Record<string, string>
  approval?: VoiceApprovalAnswer
  redact?: boolean
  timeoutMs?: number
}): Harness {
  const calls: Call[] = []
  const approvals: VoiceApprovalRequest[] = []
  const warnings: string[] = []
  const keys = opts.keys ?? { "kokoro-cred": KEY }
  const tts = { engine: "openai", openai: { url: "http://localhost:8880", model: "kokoro", credential: "kokoro-cred" }, voices: { es: "ef_dora", en: "af_heart" }, speed: 1.1, ...(opts.tts ?? {}) }
  const config = apexConfigSchema.parse({ voice: { enabled: true, tts } }).voice
  const fetchFake = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    if (opts.reply) return opts.reply(url, init)
    return new Response(WAV, { status: 200 })
  }) as unknown as typeof fetch
  const daemon = {} as VoiceDaemonPort
  const deps: VoiceDeps = {
    config: () => config,
    hasKey: (name) => name in keys,
    readKey: (name) => keys[name],
    approve: async (request) => {
      approvals.push(request)
      return opts.approval ?? "once"
    },
    daemon,
    redactor: () => (opts.redact === false ? null : (text: string) => text),
    speech: () => {
      throw new Error("the OpenCode speech route is not used by this engine")
    },
    speechFetch: fetchFake,
    speechTimeoutMs: opts.timeoutMs ?? 5_000,
    readTtlMs: 60_000,
  }
  return { calls, approvals, warnings, handlers: createVoiceHandlers(deps) }
}

/** Runs `fn` and returns what it printed as warnings, so the key can be looked for in the logs. */
async function captureWarnings<T>(warnings: string[], fn: () => Promise<T>): Promise<T> {
  const original = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "))
  }
  try {
    return await fn()
  } finally {
    console.warn = original
  }
}

const SPEAK = { text: "Hola mundo. Esto es una prueba.", lang: "es", sessionID: "ses_1", directory: "/proj" }

async function readOnce(h: Harness, input: Record<string, unknown> = SPEAK): Promise<Record<string, unknown>> {
  const started = (await captureWarnings(h.warnings, () => h.handlers["voice.speak"]!(input as never))) as Record<string, unknown>
  if (started.engine !== "openai" || typeof started.readID !== "string") return started
  return (await captureWarnings(h.warnings, () => h.handlers["voice.part"]!({ readID: started.readID as string, index: 0 } as never))) as Record<string, unknown>
}

const bodyOf = (call: Call): Record<string, unknown> => JSON.parse(String(call.init.body))
const headersOf = (call: Call): Record<string, string> => call.init.headers as Record<string, string>

console.log("URL normalization")
{
  check("bare origin: /v1/audio/speech appended", (speechTargetOf("https://tts.example.com") as { endpoint: string }).endpoint === "https://tts.example.com/v1/audio/speech")
  check("trailing slash and /v1 are both stripped", (speechTargetOf("https://tts.example.com/v1/") as { endpoint: string }).endpoint === "https://tts.example.com/v1/audio/speech")
  check("a path prefix is kept, /v1 after it stripped", (speechTargetOf("https://host.example/api/v1/") as { endpoint: string }).endpoint === "https://host.example/api/v1/audio/speech")
  check("loopback http allowed, with its port", (speechTargetOf("http://localhost:8880/v1") as { endpoint: string }).endpoint === "http://localhost:8880/v1/audio/speech")
  check("IPv6 loopback http allowed", (speechTargetOf("http://[::1]:8880") as { endpoint: string }).endpoint === "http://[::1]:8880/v1/audio/speech")
  check("127.0.0.1 http allowed", (speechTargetOf("http://127.0.0.1:8880") as { endpoint: string }).endpoint === "http://127.0.0.1:8880/v1/audio/speech")
  check("query and fragment are dropped", (speechTargetOf("https://host.example/?k=1#x") as { endpoint: string }).endpoint === "https://host.example/v1/audio/speech")
  check("the origin never carries a path", (speechTargetOf("https://host.example/secret/") as { origin: string }).origin === "https://host.example")
  check("remote http refused", speechTargetOf("http://tts.example.com") === "insecure")
  check("unset url", speechTargetOf(undefined) === "unset" && speechTargetOf("  ") === "unset")
  check("not a URL, and other schemes", speechTargetOf("not a url") === "invalid" && speechTargetOf("ftp://host.example") === "invalid")
}

console.log("request shape")
{
  const h = harness({})
  const out = await readOnce(h)
  const call = h.calls[0]!
  check("one POST to the speech endpoint", h.calls.length === 1 && call.url === "http://localhost:8880/v1/audio/speech" && call.init.method === "POST", call.url)
  check("redirect is an error: the key is never sent to a redirect target", call.init.redirect === "error")
  check("json content type", headersOf(call)["content-type"] === "application/json")
  check("Bearer key sent when a credential is set", headersOf(call).authorization === `Bearer ${KEY}`)
  const sent = bodyOf(call)
  check("body: model, input, voice for es, mp3 by default, speed, stream false", sent.model === "kokoro" && sent.input === SPEAK.text && sent.voice === "ef_dora" && sent.response_format === "mp3" && sent.speed === 1.1 && sent.stream === false && Object.keys(sent).length === 6, sent)
  check("reply: wav passes through as it is when asked for mp3 and sent as wav", out.mime === "audio/wav" && out.audio === bytesToBase64(WAV), out)
}

console.log("no credential, no speed")
{
  const h = harness({ tts: { openai: { url: "http://localhost:8880" }, speed: undefined, voices: undefined, voice: "alloy" } })
  await readOnce(h)
  const call = h.calls[0]!
  check("no Authorization header without a credential", headersOf(call).authorization === undefined)
  check("no speed in the body unless voice.tts.speed is set", !("speed" in bodyOf(call)))
  check("voice falls back to voice.tts.voice when no language entry", bodyOf(call).voice === "alloy", bodyOf(call))
  check("model defaults to tts-1 when the config leaves it out", bodyOf(call).model === "tts-1", bodyOf(call))
}

console.log("voice per language")
{
  const h = harness({})
  await readOnce(h, { ...SPEAK, lang: "en", text: "Hello there. This is a test." })
  check("en → voices.en", bodyOf(h.calls[0]!).voice === "af_heart", bodyOf(h.calls[0]!))
  const named = harness({})
  await readOnce(named, { ...SPEAK, voice: "bf_emma" })
  check("an explicit voice from the call wins over voices[lang]", bodyOf(named.calls[0]!).voice === "bf_emma")
}

console.log("https enforced")
{
  const h = harness({ tts: { openai: { url: "http://tts.example.com", model: "kokoro" } } })
  const r = await h.handlers["voice.speak"]!(SPEAK as never) as Record<string, unknown>
  check("remote http: bad-url, no request", r.code === "bad-url" && h.calls.length === 0, r)
  check("remote http notice names the rule", String(r.error).includes("must be https"))
  const none = harness({ tts: { openai: { model: "kokoro" } } })
  const u = await none.handlers["voice.speak"]!(SPEAK as never) as Record<string, unknown>
  check("unset url: bad-url notice", u.code === "bad-url" && String(u.error).includes("not set"), u)
}

console.log("credential not stored")
{
  const h = harness({ keys: {} })
  const r = await h.handlers["voice.speak"]!(SPEAK as never) as Record<string, unknown>
  check("missing key: no-key before any consent or request", r.code === "no-key" && h.approvals.length === 0 && h.calls.length === 0, r)
}

console.log("consent and redaction")
{
  const h = harness({})
  await readOnce(h)
  await readOnce(h)
  check("asked once per session and server", h.approvals.length === 1, h.approvals.length)
  check("the approval names the origin, not the path", h.approvals[0]!.server === "http://localhost:8880" && h.approvals[0]!.engine === "speech-openai")
  const other = harness({})
  await readOnce(other, { ...SPEAK, sessionID: "ses_2" })
  check("a new session asks again", other.approvals.length === 1)
  const denied = harness({ approval: "denied" })
  const d = await denied.handlers["voice.speak"]!(SPEAK as never) as Record<string, unknown>
  check("denied consent: no request", d.code === "denied" && denied.calls.length === 0, d)
  const noRedact = harness({ redact: false })
  const n = await noRedact.handlers["voice.speak"]!(SPEAK as never) as Record<string, unknown>
  check("no redaction: refused before consent", n.code === "no-redaction" && noRedact.approvals.length === 0 && noRedact.calls.length === 0, n)
}

console.log("errors")
{
  const unauthorized = harness({ reply: async () => new Response("denied: token sk-kokoro-SECRET-4242", { status: 401 }) })
  const a = await readOnce(unauthorized)
  check("401: denied with the fixed notice", a.code === "denied" && a.error === "The speech server refused the key (voice.tts.openai.credential).", a)

  const daily = harness({ reply: async () => new Response(RETRY_DAILY, { status: 429 }) })
  const q = await readOnce(daily)
  check("429 per day: quota with the retry time", q.code === "quota" && String(q.error).includes("Try again in 1 h 13 min"), q)

  const minute = harness({ reply: async () => new Response(RETRY_MINUTE, { status: 429 }) })
  const m = await readOnce(minute)
  check("429 per minute: rate-limit with the retry time", m.code === "rate-limit" && String(m.error).includes("Try again in 20 s"), m)

  const down = harness({ reply: async () => { throw new TypeError("connect ECONNREFUSED 127.0.0.1:8880") } })
  const x = await readOnce(down)
  check("network failure: not reachable", x.code === "provider" && x.error === "The speech server is not reachable.", x)

  const empty = harness({ reply: async () => new Response(new Uint8Array(0), { status: 200 }) })
  const e = await readOnce(empty)
  check("empty body: the no-audio notice", e.code === "provider" && e.error === "The speech model returned no audio.", e)

  const server = harness({ reply: async () => new Response("internal sk-kokoro-SECRET-4242", { status: 500 }) })
  const s = await readOnce(server)
  check("other status: the generic notice, body not echoed", s.code === "provider" && s.error === "The speech server did not read the text.", s)

  const huge = harness({ reply: async () => new Response(new Uint8Array(OPENAI_SPEECH_MAX_BYTES + 1), { status: 200 }) })
  const h2 = await readOnce(huge)
  check("reply above the cap: generic notice", h2.code === "provider" && h2.error === "The speech server did not read the text.", h2)

  const slow = harness({
    timeoutMs: 30,
    reply: (_url, init) => new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
  })
  const t = await readOnce(slow)
  check("no answer in time: timeout notice", t.code === "provider" && t.error === "The speech server did not answer in time.", t)
}

console.log("audio kinds: HTML is refused, not wrapped as PCM")
{
  const html = harness({ reply: async () => new Response("<!doctype html><html>login</html>", { status: 200 }) })
  const r = await readOnce(html)
  check("HTML 200: not audio notice, no audio field", r.code === "provider" && r.error === "The speech server did not return audio." && r.audio === undefined, r)
  const json = harness({ reply: async () => new Response('{"ok":true}', { status: 200 }) })
  const j = await readOnce(json)
  check("JSON 200: refused the same way", j.error === "The speech server did not return audio.", j)
  const mp3 = harness({ reply: async () => new Response(new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]), { status: 200 }) })
  const m = await readOnce(mp3)
  check("MP3 200: passes through as audio/mpeg", m.mime === "audio/mpeg" && typeof m.audio === "string", m)
}

console.log("stop logs nothing")
{
  const h = harness({ reply: (_url, init) => new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")))) })
  const started = (await h.handlers["voice.speak"]!(SPEAK as never)) as Record<string, unknown>
  const readID = started.readID as string
  const reply = await captureWarnings(h.warnings, async () => {
    const pending = h.handlers["voice.part"]!({ readID, index: 0 } as never)
    await h.handlers["voice.stop"]!({ readID } as never)
    return pending
  }) as Record<string, unknown>
  check("stopped read: no warning logged, and no notice of unreachable", h.warnings.length === 0 && reply.error !== "The speech server is not reachable.", { warnings: h.warnings, reply })
}

console.log("placeholder WAV sizes are repaired")
{
  const data = new Uint8Array([9, 8, 7, 6, 5, 4])
  const good = wavWith(pcmFmt(24000), data)
  const bad = good.slice()
  const view = new DataView(bad.buffer)
  view.setUint32(4, 0xffffffff, true)
  view.setUint32(40, 0, true)
  check("repairWavSizes: streamed placeholders become the real sizes", JSON.stringify(Array.from(repairWavSizes(bad))) === JSON.stringify(Array.from(good)))
  const big = good.slice()
  new DataView(big.buffer).setUint32(40, 0xffffffff, true)
  check("repairWavSizes: a data size above the bytes received is fixed", JSON.stringify(Array.from(repairWavSizes(big))) === JSON.stringify(Array.from(good)))
  check("repairWavSizes: a correct WAV is returned unchanged", repairWavSizes(good) === good)
  const h = harness({ tts: { openai: { url: "http://localhost:8880", model: "kokoro", format: "wav" } }, reply: async () => new Response(bad, { status: 200 }) })
  const r = await readOnce(h)
  check("speak: the WAV reply is served with correct sizes", r.audio === bytesToBase64(good) && r.mime === "audio/wav", r)
  check("speak: format wav is asked as response_format wav", bodyOf(h.calls[0]!).response_format === "wav", bodyOf(h.calls[0]!))
  const kept = harness({ reply: async () => new Response(bad, { status: 200 }) })
  const k = await readOnce(kept)
  check("the WAV repair runs only for format wav: an mp3 format keeps the bytes as they came", k.audio === bytesToBase64(bad), k)
}

console.log("response format per config")
{
  const mp3 = harness({ tts: { openai: { url: "http://localhost:8880", model: "kokoro", format: "mp3" } }, reply: async () => new Response(ID3, { status: 200 }) })
  const m = await readOnce(mp3)
  check("format mp3: response_format mp3", bodyOf(mp3.calls[0]!).response_format === "mp3", bodyOf(mp3.calls[0]!))
  check("format mp3: reply passes through as audio/mpeg", m.mime === "audio/mpeg" && m.audio === bytesToBase64(ID3), m)
  const opus = harness({ tts: { openai: { url: "http://localhost:8880", model: "kokoro", format: "opus" } }, reply: async () => new Response(OGG, { status: 200 }) })
  const o = await readOnce(opus)
  check("format opus: response_format opus", bodyOf(opus.calls[0]!).response_format === "opus", bodyOf(opus.calls[0]!))
  check("format opus: an Ogg reply is audio/ogg by its bytes", o.mime === "audio/ogg" && o.audio === bytesToBase64(OGG), o)
  const junk = harness({ tts: { openai: { url: "http://localhost:8880", model: "kokoro", format: "mp3" } }, reply: async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }) })
  const j = await readOnce(junk)
  check("an unrecognised reply is refused, not played", j.code === "provider" && j.audio === undefined, j)
}

console.log("speed per language")
{
  const en = harness({ tts: { speeds: { en: 0.8, es: 1.3 } } })
  await readOnce(en, { ...SPEAK, lang: "en", text: "Hello there. This is a test." })
  check("an en part sends speeds.en", bodyOf(en.calls[0]!).speed === 0.8, bodyOf(en.calls[0]!))
  const es = harness({ tts: { speeds: { en: 0.8, es: 1.3 } } })
  await readOnce(es)
  check("an es part sends speeds.es", bodyOf(es.calls[0]!).speed === 1.3, bodyOf(es.calls[0]!))
  const fallback = harness({ tts: { speeds: { en: 0.8 } } })
  await readOnce(fallback)
  check("an es part without speeds.es sends the global speed", bodyOf(fallback.calls[0]!).speed === 1.1, bodyOf(fallback.calls[0]!))
  const none = harness({ tts: { speeds: undefined, speed: undefined } })
  await readOnce(none)
  check("nothing set: no speed in the body", !("speed" in bodyOf(none.calls[0]!)))
}

console.log("the key never leaks")
{
  const h = harness({ reply: async () => new Response("bad sk-kokoro-SECRET-4242 " + RETRY_DAILY, { status: 401 }) })
  const replies = [await readOnce(h), await readOnce(harness({ reply: async () => { throw new Error("x " + KEY) } }))]
  check("no notice carries the key", replies.every((r) => !JSON.stringify(r).includes(KEY)), replies)
  check("no log line carries the key", h.warnings.every((line) => !line.includes(KEY)), h.warnings)
  const withUserinfo = harness({ tts: { openai: { url: "https://user:pw@tts.example.com" } } })
  const u = await withUserinfo.handlers["voice.speak"]!(SPEAK as never) as Record<string, unknown>
  check("URL with userinfo: refused with the credentials notice, no request", u.code === "bad-url" && u.error === "voice.tts.openai.url must not carry credentials; use voice.tts.openai.credential." && withUserinfo.calls.length === 0, u)
  check("userinfo: the URL is rejected as a reason, not silently cut", speechTargetOf("https://user@tts.example.com") === "credentials" && speechTargetOf("http://:pw@localhost:8880") === "credentials")
  check("userinfo never reaches a notice or log", !JSON.stringify(u).includes("pw") && withUserinfo.warnings.every((line) => !line.includes("pw")))
}

console.log("one retry of a failed part")
{
  let n = 0
  const drop = harness({ reply: async () => { if (n++ === 0) throw new Error("reset"); return new Response(WAV, { status: 200 }) } })
  const d = await readOnce(drop)
  check("a dropped connection is tried once more and the part plays", d.error === undefined && typeof d.audio === "string" && drop.calls.length === 2, [d, drop.calls.length])
  const down = harness({ reply: async () => new Response("bad gateway", { status: 502 }) })
  const w = await readOnce(down)
  check("a server that stays down: two requests, then the notice", w.code === "provider" && down.calls.length === 2, [w, down.calls.length])
  const quota = harness({ reply: async () => new Response(RETRY_DAILY, { status: 503 }) })
  const q = await readOnce(quota)
  check("a quota reply is not retried", q.code === "quota" && quota.calls.length === 1, [q, quota.calls.length])
  const refused = harness({ reply: async () => new Response("no", { status: 401 }) })
  await readOnce(refused)
  check("a refused key is not retried", refused.calls.length === 1, refused.calls.length)
  let stopRead: () => Promise<unknown> = async () => undefined
  const halted = harness({ reply: async () => { void stopRead(); throw new Error("reset") } })
  const started = await halted.handlers["voice.speak"]!(SPEAK as never) as Record<string, unknown>
  stopRead = async () => halted.handlers["voice.stop"]!({ readID: started.readID } as never)
  await halted.handlers["voice.part"]!({ readID: started.readID, index: 0 } as never)
  check("a stopped read is not retried", halted.calls.length === 1, halted.calls.length)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
