/**
 * Voice wiring: the `voice.*` handlers (core/wb-voice-rpc.ts), the daemon route (daemon/voice.ts, daemon/routes.ts)
 * and the engine selection, with fakes for the daemon, the key store, the approval and fetch. No network, no
 * real keys, no real microphone.
 *
 * Run: bun test/wb-voice-wiring.test.ts
 */

import { createVoiceHandlers, type VoiceApprovalAnswer, type VoiceDeps, type VoiceTranscribeInput } from "../core/wb-voice-rpc.js"
import type { VoiceDaemonPort, VoiceDaemonReply, VoiceTranscribeRequest } from "../core/voice-client.js"
import { bytesToBase64 } from "../core/voice/engine.js"
import { sttEngineIdOf } from "../core/voice/select.js"
import { createVoiceRoute, voiceRoute } from "../daemon/voice.js"
import { workbenchRoute } from "../daemon/routes.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

// Test-only fakes. They are not real credentials.
const DG_KEY = "dg-test-key-123"
const OA_KEY = "sk-test-key-456"
const TRANSCRIPT = "TRANSCRIPT-SECRET"
const SECRETS = [DG_KEY, OA_KEY, TRANSCRIPT]

const ONE_SECOND_B64 = bytesToBase64(new Uint8Array(32000).fill(7))
const clipB64 = (seconds: number, rate = 16000): string => bytesToBase64(new Uint8Array(seconds * rate * 2).fill(3))

/** Captures every console line while `run` executes. */
async function captureLogs<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = []
  const methods = ["log", "info", "warn", "error", "debug"] as const
  const saved = methods.map((m) => console[m])
  for (const m of methods) console[m] = (...args: unknown[]) => void lines.push(args.map(String).join(" "))
  try {
    return { result: await run(), lines }
  } finally {
    methods.forEach((m, i) => (console[m] = saved[i]!))
  }
}

const sawSecret = (text: string): boolean => SECRETS.some((s) => text.includes(s))

interface Fakes {
  deps: VoiceDeps
  daemonCalls: VoiceTranscribeRequest[]
  approvals: number
  keyReads: number
}

function fakes(opts: {
  config?: Record<string, unknown> | null
  keys?: Record<string, string>
  approval?: VoiceApprovalAnswer
  daemonReply?: VoiceDaemonReply
}): Fakes {
  const keys = opts.keys ?? { "dg-cred": DG_KEY, "oa-cred": OA_KEY }
  const daemonCalls: VoiceTranscribeRequest[] = []
  const state = { approvals: 0, keyReads: 0 }
  const daemon: VoiceDaemonPort = {
    async transcribe(request) {
      daemonCalls.push(request)
      return opts.daemonReply ?? { text: TRANSCRIPT, lang: "es", ms: 5, engine: request.engine }
    },
  }
  const config = opts.config === undefined ? voiceConfig() : opts.config
  const deps: VoiceDeps = {
    config: () => config as ReturnType<VoiceDeps["config"]>,
    hasKey: (name) => name in keys,
    readKey: (name) => {
      state.keyReads++
      return keys[name]
    },
    approve: async () => {
      state.approvals++
      return opts.approval ?? "once"
    },
    daemon,
  }
  return {
    deps,
    daemonCalls,
    get approvals() {
      return state.approvals
    },
    get keyReads() {
      return state.keyReads
    },
  }
}

function voiceConfig(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    stt: { engine: "deepgram", lang: "auto", credential: "dg-cred" },
    tts: { engine: "system" },
    maxSeconds: 60,
    ...over,
  }
}

const transcribeOf = (f: Fakes, input: Partial<VoiceTranscribeInput> = {}) =>
  createVoiceHandlers(f.deps)["voice.transcribe"]!({ audio: ONE_SECOND_B64, rate: 16000, lang: "auto", sessionID: "ses_1", directory: "/p", ...input }) as Promise<Record<string, unknown>>

// ===========================================================================
console.log("\n## Engine selection from config")

check("select: deepgram → deepgram", sttEngineIdOf("deepgram") === "deepgram")
check("select: openai-realtime → openai (batch engine)", sttEngineIdOf("openai-realtime") === "openai")
check("select: none and local-whisper → no remote engine", sttEngineIdOf("none") === undefined && sttEngineIdOf("local-whisper") === undefined)

{
  const f = fakes({ config: voiceConfig({ stt: { engine: "openai-realtime", lang: "auto", credential: "oa-cred" } }) })
  await transcribeOf(f)
  check("selection: openai-realtime sends engine openai to the daemon", f.daemonCalls[0]?.engine === "openai")
}
{
  const f = fakes({ config: voiceConfig({ stt: { engine: "none", lang: "auto" } }) })
  const r = await transcribeOf(f)
  check("selection: none → unsupported, no daemon call", r.code === "unsupported" && f.daemonCalls.length === 0)
}
{
  const f = fakes({ config: voiceConfig({ stt: { engine: "local-whisper", lang: "auto" } }) })
  const r = await transcribeOf(f)
  check("selection: local-whisper → unsupported in this lane", r.code === "unsupported" && f.daemonCalls.length === 0)
}

// ===========================================================================
console.log("\n## voice.status shape")

{
  const f = fakes({ config: { enabled: false, stt: { engine: "deepgram", lang: "auto", credential: "dg-cred" }, tts: { engine: "system" }, maxSeconds: 60 } })
  const s = await createVoiceHandlers(f.deps)["voice.status"]!({})
  check(
    "status disabled: exact shape",
    JSON.stringify(s) === JSON.stringify({ enabled: false, stt: "none", tts: "none", ready: false, maxSeconds: 0, lang: "auto" }),
    JSON.stringify(s),
  )
}
{
  const f = fakes({ config: voiceConfig({ maxSeconds: 60 }) })
  const s = await createVoiceHandlers(f.deps)["voice.status"]!({})
  check("status enabled: keys and values", s.enabled === true && s.stt === "deepgram" && s.tts === "system" && s.lang === "auto", JSON.stringify(s))
  check("status enabled: ready when the key is stored", s.ready === true)
  check("status enabled: maxSeconds clamped to the daemon path (24)", s.maxSeconds === 24)
  check("status enabled: maxSeconds below the clamp kept", (await createVoiceHandlers(fakes({ config: voiceConfig({ maxSeconds: 10 }) }).deps)["voice.status"]!({})).maxSeconds === 10)
  check("status enabled: never returns a key", !sawSecret(JSON.stringify(s)))
}
{
  const f = fakes({ keys: {} })
  const s = await createVoiceHandlers(f.deps)["voice.status"]!({})
  check("status enabled, no key stored: ready false", s.ready === false && s.enabled === true)
}

// ===========================================================================
console.log("\n## voice.transcribe gates")

{
  const f = fakes({ config: voiceConfig({ enabled: false }) })
  const r = await transcribeOf(f)
  check("transcribe disabled → code disabled, no daemon call", r.code === "disabled" && f.daemonCalls.length === 0)
}
{
  const f = fakes({})
  const big = "A".repeat(1_100_000)
  const r = await transcribeOf(f, { audio: big })
  check("size cap: 1.1 M base64 chars → too-long, no approval, no daemon", r.code === "too-long" && f.approvals === 0 && f.daemonCalls.length === 0)
}
{
  const f = fakes({})
  const r = await transcribeOf(f, { audio: clipB64(25, 8000), rate: 8000 })
  check("cap: 25 s clip → too-long (daemon path carries 24 s)", r.code === "too-long" && f.daemonCalls.length === 0)
}
{
  const f = fakes({})
  const r = await transcribeOf(f, { audio: "not base64!" })
  check("bad base64 → unsupported", r.code === "unsupported" && f.daemonCalls.length === 0)
}
{
  const f = fakes({ keys: {} })
  const r = await transcribeOf(f)
  check("no key stored → no-key, no approval, no daemon", r.code === "no-key" && f.approvals === 0 && f.daemonCalls.length === 0)
}
{
  const f = fakes({ config: voiceConfig({ stt: { engine: "deepgram", lang: "auto" } }) })
  const r = await transcribeOf(f)
  check("no credential name in config → no-key", r.code === "no-key" && f.daemonCalls.length === 0)
}
{
  const f = fakes({ approval: "denied" })
  const r = await transcribeOf(f)
  check("approval denied → denied, key not read, no daemon", r.code === "denied" && f.keyReads === 0 && f.daemonCalls.length === 0)
}
{
  const f = fakes({ approval: "no-ui" })
  const r = await transcribeOf(f)
  check("no approval UI → no-ui, no daemon", r.code === "no-ui" && f.daemonCalls.length === 0)
}

// ===========================================================================
console.log("\n## voice.transcribe happy path, secrets and logs")

{
  const f = fakes({})
  const { result: r, lines } = await captureLogs(() => transcribeOf(f))
  check("happy: text returned from the daemon", r.text === TRANSCRIPT && r.engine === "deepgram" && r.lang === "es")
  check("happy: exactly one approval and one key read", f.approvals === 1 && f.keyReads === 1)
  check("happy: daemon gets the engine, clip and key", f.daemonCalls[0]?.engine === "deepgram" && f.daemonCalls[0]?.key === DG_KEY && f.daemonCalls[0]?.audio === ONE_SECOND_B64)
  check("happy: reply has no key", !sawSecret(JSON.stringify(r).replace(TRANSCRIPT, "")))
  check("happy: nothing logged with key or transcript", lines.every((line) => !sawSecret(line)), lines.join(" | "))
}
{
  const f = fakes({ daemonReply: { error: "Deepgram rejected the API key", code: "no-key" } })
  const { result: r, lines } = await captureLogs(() => transcribeOf(f))
  check("daemon error passes through as error + code", r.code === "no-key" && r.error === "Deepgram rejected the API key")
  check("daemon error path: nothing logged with key", lines.every((line) => !sawSecret(line)))
}
{
  const f = fakes({})
  const broken: VoiceDeps = { ...f.deps, daemon: { transcribe: async () => { throw new Error(`boom ${DG_KEY} ${TRANSCRIPT}`) } } }
  const { result: r, lines } = await captureLogs(() => createVoiceHandlers(broken)["voice.transcribe"]!({ audio: ONE_SECOND_B64, rate: 16000 }) as Promise<Record<string, unknown>>)
  check("thrown daemon call → fixed provider text, no key or transcript", r.code === "provider" && !sawSecret(JSON.stringify(r)) && lines.every((l) => !sawSecret(l)))
}

// ===========================================================================
console.log("\n## voice.speak")

{
  const f = fakes({})
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "hola" })
  check("speak system voice: {audio:null, engine:system}", JSON.stringify(r) === JSON.stringify({ audio: null, engine: "system" }), JSON.stringify(r))
}
{
  const f = fakes({ config: voiceConfig({ tts: { engine: "none" } }) })
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "hola" })
  check("speak tts none: {audio:null, engine:none}", JSON.stringify(r) === JSON.stringify({ audio: null, engine: "none" }))
}
{
  const f = fakes({})
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "   " })
  check("speak empty text → unsupported", r.code === "unsupported")
}
{
  const f = fakes({ config: voiceConfig({ enabled: false }) })
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "hola" })
  check("speak disabled → disabled", r.code === "disabled")
}

// ===========================================================================
console.log("\n## Daemon route")

{
  const r = await voiceRoute("POST", "/workbench/voice/nope", {})
  check("route: unknown voice path → null", r === null)
  check("route: GET on transcribe → null", (await voiceRoute("GET", "/workbench/voice/transcribe", {})) === null)
  const viaWb = await workbenchRoute("POST", "/workbench/voice/transcribe", {})
  check("route: workbenchRoute sends /workbench/voice/ to the voice lane", viaWb !== null && viaWb.status === 200)
  check("route: other workbench lanes keep their own paths", (await workbenchRoute("POST", "/workbench/embed/x", {})) === null)
}
{
  const r = await voiceRoute("POST", "/workbench/voice/transcribe", { engine: "deepgram", audio: ONE_SECOND_B64, rate: 16000 })
  check("route: missing key → no-key reply, status 200", r?.status === 200 && (r.body as Record<string, unknown>).code === "no-key")
}
{
  const r = await voiceRoute("POST", "/workbench/voice/transcribe", { engine: "local-whisper", key: DG_KEY, audio: ONE_SECOND_B64, rate: 16000 })
  check("route: unknown engine → unsupported", (r?.body as Record<string, unknown>)?.code === "unsupported")
}
{
  const r = await voiceRoute("POST", "/workbench/voice/transcribe", { engine: "deepgram", key: DG_KEY, audio: "A".repeat(1_100_000), rate: 16000 })
  check("route: oversize body → too-long", (r?.body as Record<string, unknown>)?.code === "too-long")
}
{
  const seen: Array<{ url: string; headers: Headers }> = []
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) })
    return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: TRANSCRIPT, languages: ["es"] }] }] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as unknown as typeof fetch
  const route = createVoiceRoute({ fetch: fetchFake })
  const { result: r, lines } = await captureLogs(() =>
    route("POST", "/workbench/voice/transcribe", { engine: "deepgram", key: DG_KEY, audio: ONE_SECOND_B64, rate: 16000, lang: "es" }),
  )
  const body = r?.body as Record<string, unknown>
  check("route deepgram: transcript returned", body.text === TRANSCRIPT && body.engine === "deepgram" && body.lang === "es")
  check("route deepgram: key sent as Token header to the provider", seen[0]?.headers.get("Authorization") === `Token ${DG_KEY}`)
  check("route deepgram: language hint sent", seen[0]?.url.includes("language=es") === true)
  check("route deepgram: reply and logs carry no key", !sawSecret(JSON.stringify(body).replace(TRANSCRIPT, "")) && lines.every((l) => !sawSecret(l)))
}
{
  const seen: Array<{ url: string; headers: Headers }> = []
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) })
    return new Response(JSON.stringify({ text: TRANSCRIPT }), { status: 200, headers: { "content-type": "application/json" } })
  }) as unknown as typeof fetch
  const r = await createVoiceRoute({ fetch: fetchFake })("POST", "/workbench/voice/transcribe", {
    engine: "openai",
    key: OA_KEY,
    audio: ONE_SECOND_B64,
    rate: 16000,
    lang: "auto",
  })
  check("route openai: Bearer key to the transcriptions endpoint", seen[0]?.url === "https://api.openai.com/v1/audio/transcriptions" && seen[0]?.headers.get("Authorization") === `Bearer ${OA_KEY}`)
  check("route openai: text returned", (r?.body as Record<string, unknown>).text === TRANSCRIPT)
}
{
  const fetchFake = (async () => {
    throw new TypeError(`connect failed with ${DG_KEY}`)
  }) as unknown as typeof fetch
  const { result: r, lines } = await captureLogs(() =>
    createVoiceRoute({ fetch: fetchFake })("POST", "/workbench/voice/transcribe", { engine: "deepgram", key: DG_KEY, audio: ONE_SECOND_B64, rate: 16000 }),
  )
  const body = r?.body as Record<string, unknown>
  check("route: transport failure → network, key not echoed", body.code === "network" && !sawSecret(JSON.stringify(body)) && lines.every((l) => !sawSecret(l)))
}

// ===========================================================================
console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
