/**
 * The piper engine and the fallback between read-aloud engines (core/wb-voice-rpc.ts): voice.tts.engine "piper" through a
 * fake daemon, and voice.tts.fallback with fake servers for every engine. Checks what is read by whom, that a read
 * continues from the same part, that remote engines still ask consent and redact, and that nothing unlisted is reached.
 * Run: bun test/wb-voice-fallback.test.ts
 */
import { apexConfigSchema } from "../core/config.js"
import { createVoiceHandlers, type VoiceApprovalAnswer, type VoiceApprovalRequest, type VoiceDeps } from "../core/wb-voice-rpc.js"
import type { PiperDaemonReply, PiperSpeakRequest, VoiceDaemonPort } from "../core/voice-client.js"
import type { SpeechBody, SpeechPort } from "../core/voice/speech.js"
import { pcmFmt, wavWith } from "../core/voice/speech.js"
import { bytesToBase64 } from "../core/voice/engine.js"
import { homedir } from "node:os"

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

const WAV = wavWith(pcmFmt(24000), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))
const PIPER_WAV = wavWith(pcmFmt(22050), new Uint8Array([9, 9, 9, 9]))
const PIPER_AUDIO = bytesToBase64(PIPER_WAV)
const QUOTA = JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Quota exceeded per day for this project. Please retry in 1h13m23.4s." } })

/** Several short Spanish sentences: the ramp makes at least three parts. */
const LONG = Array.from({ length: 12 }, (_, i) => `Esta es la frase número ${i + 1} de una respuesta bastante larga.`).join(" ")
const BASE = { text: LONG, lang: "es", sessionID: "ses_1", directory: "/proj" }

interface H {
  handlers: ReturnType<typeof createVoiceHandlers>
  readonly piperCalls: PiperSpeakRequest[]
  readonly fetchCalls: { url: string; body: Record<string, unknown> }[]
  readonly modelCalls: SpeechBody[]
  readonly approvals: VoiceApprovalRequest[]
  readonly warnings: string[]
  clock: { now: number }
  /** Behaviour switches, changed by a test between calls. */
  piper: (call: PiperSpeakRequest, n: number) => PiperDaemonReply | Promise<PiperDaemonReply>
  openai: (url: string, n: number) => Response | Error | Promise<Response | Error>
  model: (body: SpeechBody, n: number) => { status: number; bytes: Uint8Array } | null | Promise<{ status: number; bytes: Uint8Array } | null>
  approval: VoiceApprovalAnswer
  redactor: ((text: string) => string) | null
}

function harness(tts: Record<string, unknown>): H {
  const config = apexConfigSchema.parse({ voice: { enabled: true, tts } }).voice
  const piperCalls: PiperSpeakRequest[] = []
  const fetchCalls: H["fetchCalls"] = []
  const modelCalls: SpeechBody[] = []
  const approvals: VoiceApprovalRequest[] = []
  const warnings: string[] = []
  const h: H = {
    handlers: undefined as never,
    piperCalls,
    fetchCalls,
    modelCalls,
    approvals,
    warnings,
    clock: { now: 1_000_000 },
    piper: () => ({ audio: PIPER_AUDIO, mime: "audio/wav", ms: 5 }),
    openai: () => new Response(WAV, { status: 200 }),
    model: () => ({ status: 200, bytes: WAV }),
    approval: "once",
    redactor: (text) => text,
  }
  const daemon = {
    piperSpeak: async (call: PiperSpeakRequest) => {
      piperCalls.push(call)
      return h.piper(call, piperCalls.length)
    },
  } as unknown as VoiceDaemonPort
  const speech: SpeechPort = {
    speak: async (body) => {
      modelCalls.push(body)
      return h.model(body, modelCalls.length)
    },
    models: async () => ({}),
  }
  const deps: VoiceDeps = {
    config: () => config,
    hasKey: (name) => name === "tts-cred",
    readKey: () => "sk-test-key",
    approve: async (request) => {
      approvals.push(request)
      return h.approval
    },
    daemon,
    redactor: () => h.redactor,
    speech: () => speech,
    speechFetch: (async (url: string, init: RequestInit) => {
      fetchCalls.push({ url, body: JSON.parse(String(init.body)) })
      const out = await h.openai(url, fetchCalls.length)
      if (out instanceof Error) throw out
      return out
    }) as unknown as typeof fetch,
    speechTimeoutMs: 3000,
    readTtlMs: 60_000,
    now: () => h.clock.now,
  }
  h.handlers = createVoiceHandlers(deps)
  const warn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "))
  }
  process.on("exit", () => {
    console.warn = warn
  })
  return h
}

type R = Record<string, unknown>
const speak = async (h: H, input: R = BASE): Promise<R> => (await h.handlers["voice.speak"]!(input as never)) as R
const part = async (h: H, readID: unknown, index: number): Promise<R> => (await h.handlers["voice.part"]!({ readID, index } as never)) as R
const stop = async (h: H, readID: unknown): Promise<R> => (await h.handlers["voice.stop"]!({ readID } as never)) as R

const PIPER = { command: ["python3", "-m", "piper_tts.http_server"], voices: { es: "/m/es.onnx", en: "/m/en.onnx" }, idleMinutes: 7 }
const OPENAI = { url: "http://localhost:8880", model: "kokoro", credential: "tts-cred" }

console.log("engine piper")
{
  const h = harness({ engine: "piper", piper: { ...PIPER, voices: { es: "~/v/es.onnx", en: "/m/en.onnx" } }, speeds: { es: 1.25 }, speed: 1 })
  h.redactor = null
  const start = await speak(h)
  check("start reply: engine piper, a read ID and parts, no notice", start.engine === "piper" && typeof start.readID === "string" && (start.parts as number) >= 3 && !("notice" in start), start)
  check("no consent, no redaction needed, nothing remote touched", h.approvals.length === 0 && h.fetchCalls.length === 0 && h.modelCalls.length === 0)
  const p0 = await part(h, start.readID, 0)
  check("part 0: audio from the daemon, WAV", p0.audio === PIPER_AUDIO && p0.mime === "audio/wav" && !("notice" in p0), p0)
  const call = h.piperCalls[0]!
  check("the call carries the command, voices with ~ expanded, idle minutes, language and speed", JSON.stringify(call.command) === JSON.stringify(PIPER.command) && call.voices.es === `${homedir()}/v/es.onnx` && call.voices.en === "/m/en.onnx" && call.idleMinutes === 7 && call.lang === "es" && call.speed === 1.25, call)
  check("the text of part 0 is what was sent (the first part is short: ramp)", call.text.length > 0 && call.text.length <= 110 && LONG.startsWith(call.text.slice(0, 20)))
  await new Promise((resolve) => setTimeout(resolve, 20))
  check("the next part was prefetched (ramped parts)", h.piperCalls.length >= 2 && h.piperCalls[1]!.text !== call.text, h.piperCalls.length)
  const last = (start.parts as number) - 1
  const before = h.piperCalls.length
  const pLast = await part(h, start.readID, last)
  check("the last part answers and frees the read", pLast.audio === PIPER_AUDIO && (await part(h, start.readID, last)).code === "gone")
  check("a part asked once is generated once (prefetch is shared)", h.piperCalls.filter((c) => c.text === call.text).length === 1 && before >= 2)
}
{
  // Per-sentence language with both voices; one voice for everything otherwise.
  const mixed = "Esto está en español, y se lee con su voz. This sentence is in English and it uses the other voice. Y otra vez en español para terminar bien la frase."
  const both = harness({ engine: "piper", piper: PIPER })
  const s = await speak(both, { ...BASE, text: mixed })
  for (let i = 0; i < (s.parts as number); i++) await part(both, s.readID, i)
  const langs = both.piperCalls.map((c) => c.lang)
  check("both voices set: English sentences go with lang en, Spanish with es", langs.includes("en") && langs.includes("es"), langs)
  check("the English part's text is English only", both.piperCalls.filter((c) => c.lang === "en").every((c) => /English/.test(c.text) && !/español/.test(c.text)))
  const one = harness({ engine: "piper", piper: { ...PIPER, voices: { es: "/m/es.onnx" } } })
  const t = await speak(one, { ...BASE, text: mixed })
  for (let i = 0; i < (t.parts as number); i++) await part(one, t.readID, i)
  check("one voice set: every part is one language (the daemon uses the one voice)", new Set(one.piperCalls.map((c) => c.lang)).size === 1 && one.piperCalls.every((c) => c.voices.es === "/m/es.onnx" && c.voices.en === undefined))
}
{
  const none = harness({ engine: "piper", piper: { ...PIPER, voices: {} } })
  const a = await speak(none)
  check("no voice set: a clear notice at once, nothing started", a.code === "no-voice" && String(a.error).includes("voice.tts.piper.voices") && none.piperCalls.length === 0, a)
  const bad = harness({ engine: "piper", piper: { ...PIPER, voices: { es: "relative/es.onnx" } } })
  check("a relative voice path is refused with a notice", (await speak(bad)).code === "bad-voice")
  const err = harness({ engine: "piper", piper: PIPER })
  err.piper = () => ({ error: "Piper is not installed: its command was not found.", code: "piper-missing" })
  const s = await speak(err)
  const out = await part(err, s.readID, 0)
  check("a daemon failure is the part's error, with its fixed notice and no fallback", out.error === "Piper is not installed: its command was not found." && out.code === "piper-missing" && !("notice" in out), out)
  check("the warning carries the code only, never the text", err.warnings.some((w) => w.includes("piper-missing")) && err.warnings.every((w) => !w.includes("frase")))
}

console.log("no fallback listed: exactly the engine's own behaviour")
{
  const h = harness({ engine: "openai", openai: OPENAI, voices: { es: "ef_dora" } })
  h.openai = () => new Error("down")
  const s = await speak(h)
  const out = await part(h, s.readID, 0)
  check("unreachable: the engine's notice, nothing else, no retryMs", out.error === "The speech server is not reachable." && out.code === "provider" && !("retryMs" in out) && !("notice" in out), out)
  check("piper was never asked", h.piperCalls.length === 0)
  const q = harness({ engine: "openai", openai: OPENAI })
  q.openai = () => new Response(QUOTA, { status: 429 })
  const qs = await speak(q)
  const qo = await part(q, qs.readID, 0)
  check("a quota still ends the read with its notice and no leak of the retry time field", qo.code === "quota" && !("retryMs" in qo) && (await part(q, qs.readID, 1)).code === "gone", qo)
}

console.log("fallback: the read continues from the same part with the next engine")
{
  const h = harness({ engine: "openai", openai: OPENAI, fallback: ["piper", "system"], piper: PIPER })
  let okParts = 0
  h.openai = () => (okParts++ < 1 ? new Response(WAV, { status: 200 }) : new Error("down"))
  const s = await speak(h)
  const total = s.parts as number
  const p0 = await part(h, s.readID, 0)
  check("part 0 by the main engine (openai), no notice", p0.mime !== undefined && p0.audio !== PIPER_AUDIO && !("notice" in p0), p0)
  const p1 = await part(h, s.readID, 1)
  check("part 1: the main engine failed (after its retry), Piper read it, with the notice once", p1.audio === PIPER_AUDIO && typeof p1.notice === "string" && String(p1.notice).includes("Piper") && String(p1.notice).includes("not reachable"), p1)
  const textOf1 = h.piperCalls[0]!.text
  check("Piper got the text of part 1 (same part, nothing skipped, nothing repeated)", textOf1 === (h.fetchCalls[1]!.body.input as string), { piper: textOf1, openai: h.fetchCalls[1]!.body.input })
  const p2 = await part(h, s.readID, 2)
  check("part 2: still Piper, and no second notice", p2.audio === PIPER_AUDIO && !("notice" in p2))
  const openaiBefore = h.fetchCalls.length
  const calls = h.fetchCalls.filter((c) => (c.body.input as string) === textOf1).length
  check("the main engine is not asked again for the rest of the read", calls === 2 /* one try and its retry */ && h.fetchCalls.length === openaiBefore)
  check("the parts of the read are the ones announced: the last index reads, the next does not exist", total >= 3 && (await part(h, s.readID, total - 1)).audio === PIPER_AUDIO && (await part(h, s.readID, total)).code === "gone")
  check("no remote text went to Piper beyond the parts", h.piperCalls.every((c) => LONG.includes(c.text.slice(0, 25))))
}
{
  // Piper fails too: the system voice takes the part, its text stays local.
  const h = harness({ engine: "openai", openai: OPENAI, fallback: ["piper", "system"], piper: PIPER, speeds: { es: 1 } })
  h.openai = () => new Error("down")
  h.piper = () => ({ error: "Piper did not start in time.", code: "piper-timeout" })
  const s = await speak(h)
  const p0 = await part(h, s.readID, 0)
  check("the part comes back as a system part with its own text, lang and rate", p0.audio === null && p0.engine === "system" && typeof p0.text === "string" && p0.lang === "es" && p0.rate === 0.85, p0)
  check("the notice names the system voice and the first reason", String(p0.notice).includes("system voice") && String(p0.notice).includes("not reachable"), p0.notice)
  check("the system part's text is the part's text", (p0.text as string) === (h.fetchCalls[0]!.body.input as string))
  const p1 = await part(h, s.readID, 1)
  check("later parts: system too, no second notice", p1.engine === "system" && !("notice" in p1))
  const asked = h.piperCalls.length
  await part(h, s.readID, 2)
  check("Piper is not retried within that read", h.piperCalls.length === asked)
}
{
  // Everything fails: the first engine's notice plus that the fallback failed.
  const h = harness({ engine: "openai", openai: OPENAI, fallback: ["piper"], piper: PIPER })
  h.openai = () => new Error("down")
  h.piper = () => ({ error: "Piper is not installed: its command was not found.", code: "piper-missing" })
  const s = await speak(h)
  const out = await part(h, s.readID, 0)
  check("all failed: the first engine's notice, and that the fallback failed too", out.error === "The speech server is not reachable. The fallback failed too." && out.code === "provider", out)
  const q = harness({ engine: "openai", openai: OPENAI, fallback: ["piper"], piper: PIPER })
  q.openai = () => new Response(QUOTA, { status: 429 })
  q.piper = () => ({ error: "x", code: "piper-failed" })
  const qs = await speak(q)
  const qo = await part(q, qs.readID, 0)
  check("all failed after a quota: the code stays quota and the read ends", qo.code === "quota" && String(qo.error).endsWith("The fallback failed too.") && (await part(q, qs.readID, 1)).code === "gone", qo)
}
{
  // A stopped read never falls back.
  const h = harness({ engine: "openai", openai: OPENAI, fallback: ["piper"], piper: PIPER })
  // Part 0 and the prefetch of part 1 both hang until released.
  const releases: (() => void)[] = []
  h.openai = () => new Promise((resolve) => releases.push(() => resolve(new Error("aborted"))))
  const s = await speak(h)
  const pending = part(h, s.readID, 0)
  await new Promise((resolve) => setTimeout(resolve, 30))
  await stop(h, s.readID)
  for (const release of releases) release()
  const out = await pending
  check("stopped while the main engine works: the reply is a stop, Piper is not asked", out.code === "stopped" && h.piperCalls.length === 0, out)
}
{
  // A model engine (OpenCode's speech route) can be the one that falls back, and its quota is remembered.
  const h = harness({ engine: "model", model: "google/gemini-tts", fallback: ["piper"], piper: PIPER })
  h.model = () => ({ status: 429, bytes: new TextEncoder().encode(QUOTA) })
  const s = await speak(h)
  const p0 = await part(h, s.readID, 0)
  check("model quota: the read continues with Piper and says why", p0.audio === PIPER_AUDIO && String(p0.notice).includes("quota"), p0)
  check("the consent for the model was asked (it is the main engine)", h.approvals.length === 1 && h.approvals[0]!.engine === "model")
  const asked = h.modelCalls.length
  const next = await speak(h)
  check("the next read does not touch the model before the retry time (about 1 h 13 min)", next.engine === "piper" && String(next.notice).includes("quota") && h.modelCalls.length === asked, next)
  h.clock.now += 80 * 60_000
  h.model = () => ({ status: 200, bytes: WAV })
  const later = await speak(h)
  check("after that time the main engine is tried again", later.engine === "model" && !("notice" in later), later)
  const l0 = await part(h, later.readID, 0)
  check("and it reads", l0.audio !== undefined && l0.audio !== PIPER_AUDIO && h.modelCalls.length === asked + 1)
}
{
  // A short rate limit with no retry time is not remembered.
  const h = harness({ engine: "openai", openai: OPENAI, fallback: ["piper"], piper: PIPER })
  h.openai = () => new Response("slow down", { status: 429 })
  const s = await speak(h)
  await part(h, s.readID, 0)
  const again = await speak(h)
  check("a limit without a retry time: the next read tries the main engine again", again.engine === "openai", again)
}

console.log("remote engines in the list keep their rules")
{
  const h = harness({ engine: "piper", piper: PIPER, fallback: ["openai", "system"], openai: OPENAI })
  h.piper = () => ({ error: "Piper did not start in time.", code: "piper-timeout" })
  const s = await speak(h)
  check("the piper start needs no consent", h.approvals.length === 0)
  const p0 = await part(h, s.readID, 0)
  check("the remote engine in the list is asked for its consent, once, naming its server", h.approvals.length === 1 && h.approvals[0]!.engine === "speech-openai" && h.approvals[0]!.server === "http://localhost:8880" && h.approvals[0]!.purpose === "read-aloud", h.approvals)
  check("allowed: it reads the same part, with the notice", p0.mime !== undefined && p0.audio !== PIPER_AUDIO && String(p0.notice).includes("speech server") && h.fetchCalls.length >= 1, p0)
  check("its request is the normal one, with the part text", h.fetchCalls[0]!.body.input === h.piperCalls[0]!.text)
  await part(h, s.readID, 1)
  check("the consent is not asked again for the rest of the read or session", h.approvals.length === 1)
}
{
  const denied = harness({ engine: "piper", piper: PIPER, fallback: ["openai", "system"], openai: OPENAI })
  denied.piper = () => ({ error: "Piper did not start in time.", code: "piper-timeout" })
  denied.approval = "denied"
  const s = await speak(denied)
  const p0 = await part(denied, s.readID, 0)
  check("consent denied: the remote engine is skipped, the next one (system) reads", denied.fetchCalls.length === 0 && p0.engine === "system", p0)
  const noUi = harness({ engine: "piper", piper: PIPER, fallback: ["openai"], openai: OPENAI })
  noUi.piper = () => ({ error: "Piper did not start in time.", code: "piper-timeout" })
  noUi.approval = "no-ui"
  const n = await speak(noUi)
  const out = await part(noUi, n.readID, 0)
  check("nobody to ask and nothing left: the first notice plus that the fallback failed", noUi.fetchCalls.length === 0 && out.error === "Piper did not start in time. The fallback failed too.", out)
}
{
  const noRedactor = harness({ engine: "piper", piper: PIPER, fallback: ["openai", "system"], openai: OPENAI })
  noRedactor.piper = () => ({ error: "Piper did not start in time.", code: "piper-timeout" })
  noRedactor.redactor = null
  const s = await speak(noRedactor)
  const p0 = await part(noRedactor, s.readID, 0)
  check("redaction off: the remote engine is not used, the system voice is", noRedactor.fetchCalls.length === 0 && noRedactor.approvals.length === 0 && p0.engine === "system", p0)
}
{
  // A secret in the text: Piper's parts are not redacted, so a remote fallback must not take them.
  const secret = harness({ engine: "piper", piper: PIPER, fallback: ["openai", "system"], openai: OPENAI })
  secret.redactor = (text) => text.replace("frase número 3", "[SECRET:abc]")
  secret.piper = () => ({ error: "Piper did not start in time.", code: "piper-timeout" })
  const s = await speak(secret)
  const p0 = await part(secret, s.readID, 0)
  check("text that redaction would change is never sent by fallback (system reads it)", secret.fetchCalls.length === 0 && secret.approvals.length === 0 && p0.engine === "system", p0)
  const clean = harness({ engine: "piper", piper: PIPER, fallback: ["openai"], openai: OPENAI })
  clean.piper = () => ({ error: "Piper did not start in time.", code: "piper-timeout" })
  const c = await speak(clean)
  const c0 = await part(clean, c.readID, 0)
  check("text redaction leaves alone: the remote fallback may take it", clean.fetchCalls.length >= 1 && c0.audio !== undefined, c0)
}
{
  // Remote parts are redacted when a remote engine is the main one; a local fallback then reads the redacted text.
  const h = harness({ engine: "openai", openai: OPENAI, fallback: ["piper"], piper: PIPER })
  h.redactor = (text) => text.replace("frase número 3", "frase secretoredactado")
  h.openai = () => new Error("down")
  const s = await speak(h)
  for (let i = 0; i < (s.parts as number); i++) await part(h, s.readID, i)
  check("a remote main engine: its parts are redacted, so the fallback reads redacted text too", h.piperCalls.length > 0 && h.piperCalls.every((c) => !c.text.includes("número 3")) && h.piperCalls.some((c) => c.text.includes("secretoredactado")))
}
{
  // An engine that is not listed is never reached.
  const h = harness({ engine: "piper", piper: PIPER, fallback: ["system"], openai: OPENAI, model: "google/gemini-tts" })
  h.piper = () => ({ error: "Piper did not start in time.", code: "piper-timeout" })
  const s = await speak(h)
  const p0 = await part(h, s.readID, 0)
  check("openai and model are configured but not listed: never asked, no consent", p0.engine === "system" && h.fetchCalls.length === 0 && h.modelCalls.length === 0 && h.approvals.length === 0, p0)
  const same = harness({ engine: "piper", piper: PIPER, fallback: ["piper", "piper", "system"] })
  same.piper = () => ({ error: "x", code: "piper-failed" })
  const t = await speak(same)
  const q0 = await part(same, t.readID, 0)
  check("the main engine repeated in the list is not tried twice", q0.engine === "system" && same.piperCalls.filter((c) => c.text === q0.text).length === 1, q0)
}

console.log("starting with another engine when the main one cannot start")
{
  const noKey = harness({ engine: "openai", openai: { ...OPENAI, credential: "missing-cred" }, fallback: ["piper"], piper: PIPER })
  const s = await speak(noKey)
  check("main engine without its key: the read starts on Piper, and the start reply says why", s.engine === "piper" && String(s.notice).includes("Piper") && String(s.notice).includes("key"), s)
  const p0 = await part(noKey, s.readID, 0)
  check("the start notice is not repeated with the part", p0.audio === PIPER_AUDIO && !("notice" in p0))
  check("nothing was sent to the speech server", noKey.fetchCalls.length === 0 && noKey.approvals.length === 0)
  const denied = harness({ engine: "openai", openai: OPENAI, fallback: ["system"] })
  denied.approval = "denied"
  const d = await speak(denied)
  check("the person refuses the main remote engine: the system voice reads, locally", d.engine === "system" && typeof d.text === "string" && String(d.notice).includes("system voice") && denied.fetchCalls.length === 0, d)
  const none = harness({ engine: "openai", openai: { ...OPENAI, credential: "missing-cred" }, fallback: ["piper"], piper: { ...PIPER, voices: {} } })
  const f = await speak(none)
  check("nothing can start: the first engine's notice and that the fallback failed", f.error === "The speech server key is not in apex (voice.tts.openai.credential). The fallback failed too.", f)
  const alone = harness({ engine: "openai", openai: { ...OPENAI, credential: "missing-cred" } })
  const a = await speak(alone)
  check("no fallback: the same failure, exactly as before", a.error === "The speech server key is not in apex (voice.tts.openai.credential)." && a.code === "no-key", a)
}
{
  const sys = harness({ engine: "system", fallback: ["piper"], piper: PIPER })
  const s = await speak(sys)
  check("the system voice as the main engine: unchanged, the GUI speaks, Piper is not involved", s.engine === "system" && typeof s.text === "string" && sys.piperCalls.length === 0, s)
}

console.log("two parts failing together switch once")
{
  const h = harness({ engine: "piper", piper: PIPER, fallback: ["openai"], openai: OPENAI })
  h.piper = () => ({ error: "Piper did not start in time.", code: "piper-timeout" })
  const s = await speak(h)
  const [a, b] = await Promise.all([part(h, s.readID, 0), part(h, s.readID, 1)])
  check("parts 0 and 1 at once: one consent form, both read by the remote engine", h.approvals.length === 1 && a.audio !== undefined && b.audio !== undefined, { approvals: h.approvals.length, calls: h.piperCalls.length })
  check("only the part delivered first carries the notice", [a, b].filter((x) => "notice" in x).length === 1)
}

console.log("status stays available")
{
  const h = harness({ engine: "piper", piper: PIPER, fallback: ["openai"] })
  const status = (await h.handlers["voice.status"]!({} as never)) as R
  check("voice.status: enabled, tts piper (the strip shows read-aloud)", status.enabled === true && status.tts === "piper")
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
