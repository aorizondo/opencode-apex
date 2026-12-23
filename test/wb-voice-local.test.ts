/**
 * Local speech (`local-whisper`): consent gating, replies that never wait for an install, the single-flight
 * background install, a transcription once ready, engine selection, and the read-aloud language heuristic.
 * A fake runtime stands in for the model runtime: no download, no npm install, no network.
 *
 * Run: sh /tmp/opencode/build/t.sh test/wb-voice-local.test.ts
 */

import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLocalSpeech, createVoiceRoute, defaultLocalDeps, type LocalSpeechDeps } from "../daemon/voice.js"
import { installRuntime } from "../daemon/model-runtime.js"
import { createVoiceHandlers, type VoiceDeps } from "../core/wb-voice-rpc.js"
import { VoiceError, bytesToBase64 } from "../core/voice/engine.js"
import { LOCAL_STT_MODEL, isRemoteStt, sttEngineIdOf } from "../core/voice/select.js"
import { guessSpeechLang, speechLangOf } from "../core/voice/speakable.js"
import type { SpeechPort } from "../core/voice/speech.js"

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

const ONE_SECOND = new Uint8Array(32000).fill(3)
const ONE_SECOND_B64 = bytesToBase64(ONE_SECOND)
/** Lets pending promise callbacks (install completion) run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
/** Resolves after `ms` with "late": a request that waited for something slow shows up as "late". */
const lateAfter = (ms: number) => new Promise<"late">((resolve) => setTimeout(() => resolve("late"), ms))

interface FakeOptions {
  ready?: boolean
  bytes?: number
  /** Replaces the default install. `markReady` flips the fake runtime to ready. */
  install?: (markReady: () => void) => Promise<void>
  transcribe?: LocalSpeechDeps["transcribe"]
}

function fakeLocal(opts: FakeOptions = {}) {
  const state = { ready: opts.ready ?? false, bytes: opts.bytes ?? 0, installs: 0, transcribes: 0 }
  const markReady = () => {
    state.ready = true
  }
  const deps: LocalSpeechDeps = {
    ready: () => state.ready,
    bytes: () => state.bytes,
    install: () => {
      state.installs++
      return (opts.install ?? (async (mark) => mark()))(markReady)
    },
    transcribe: async (pcm16, rate, lang) => {
      state.transcribes++
      return opts.transcribe ? opts.transcribe(pcm16, rate, lang) : { text: "hola", lang: "es", ms: 1 }
    },
  }
  return { local: createLocalSpeech(deps), state }
}

// ===========================================================================
console.log("\n## Consent gating")

{
  const f = fakeLocal()
  const r = await f.local.transcribe(ONE_SECOND, 16000, "auto", false)
  check("no consent, nothing installed → runtime-missing", r.code === "runtime-missing")
  check("no consent → no install started", f.state.installs === 0)
  check("no consent → status not-installed", f.local.status().state === "not-installed")
}

// ===========================================================================
console.log("\n## Replies never wait for an install")

{
  let release!: () => void
  const f = fakeLocal({
    bytes: 5 * 1024 * 1024,
    install: (markReady) =>
      new Promise<void>((resolve) => {
        release = () => {
          markReady()
          resolve()
        }
      }),
  })
  const r = await Promise.race([f.local.transcribe(ONE_SECOND, 16000, "auto", true), lateAfter(2000)])
  check("consent, not installed → preparing at once", typeof r === "object" && r.code === "preparing", JSON.stringify(r))
  check("the install starts once, in the background", f.state.installs === 1)
  check("installing: status carries the bytes on disk", f.local.status().state === "installing" && f.local.status().bytes === 5 * 1024 * 1024)
  check("installing: the reply text names the progress", typeof r === "object" && String(r.error).includes("installing"))

  await f.local.transcribe(ONE_SECOND, 16000, "auto", true)
  await f.local.transcribe(ONE_SECOND, 16000, "auto", false)
  check("single flight: repeated requests start no second install", f.state.installs === 1)

  release()
  await settle()
  check("install finished → ready", f.local.status().state === "ready")
  const ok = await f.local.transcribe(ONE_SECOND, 16000, "auto", true)
  check("once ready, the clip is transcribed", ok.text === "hola" && ok.engine === "local-whisper" && ok.lang === "es" && f.state.transcribes === 1, JSON.stringify(ok))
  check("once ready, no further install", f.state.installs === 1)
}

// ===========================================================================
console.log("\n## Failed install is retried only with consent")

{
  let attempts = 0
  const f = fakeLocal({
    install: async (markReady) => {
      attempts++
      if (attempts === 1) throw new Error("disk full at /home/someone/.local")
      markReady()
    },
  })
  await f.local.transcribe(ONE_SECOND, 16000, "auto", true)
  await settle()
  check("failed install → status failed, fixed text (no path)", f.local.status().state === "failed" && !f.local.status().message.includes("disk"))
  const noConsent = await f.local.transcribe(ONE_SECOND, 16000, "auto", false)
  check("failed, no consent → runtime-missing, no new install", noConsent.code === "runtime-missing" && f.state.installs === 1)
  const retry = await f.local.transcribe(ONE_SECOND, 16000, "auto", true)
  check("failed, consent → preparing and a new install", retry.code === "preparing" && f.state.installs === 2)
  await settle()
  check("retry succeeded → ready", f.local.status().state === "ready")
}

// ===========================================================================
console.log("\n## Engine errors once ready")

{
  const f = fakeLocal({ ready: true, transcribe: async () => { throw new VoiceError("too-long", "clip is too long") } })
  const r = await f.local.transcribe(ONE_SECOND, 16000, "auto", false)
  check("ready, engine VoiceError → its code, no install", r.code === "too-long" && f.state.installs === 0)
  const g = fakeLocal({ ready: true, transcribe: async () => { throw new Error("secret stack trace") } })
  const s = await g.local.transcribe(ONE_SECOND, 16000, "auto", false)
  check("ready, unknown failure → provider with fixed text", s.code === "provider" && s.error === "transcription failed")
}

// ===========================================================================
console.log("\n## Daemon route for local speech")

{
  const f = fakeLocal({ bytes: 1024 })
  const route = createVoiceRoute({ local: f.local })
  const status = await route("POST", "/workbench/voice/local-status", {})
  check("local-status route: state and bytes", (status?.body as Record<string, unknown>)?.state === "not-installed" && (status?.body as Record<string, unknown>)?.bytes === 1024)
  const get = await route("GET", "/workbench/voice/local-status", {})
  check("local-status route: only POST", get === null)
  const missing = await route("POST", "/workbench/voice/transcribe", { engine: "local-whisper", audio: ONE_SECOND_B64, rate: 16000 })
  check("transcribe route, local, no consent → runtime-missing", (missing?.body as Record<string, unknown>)?.code === "runtime-missing")
  const ready = fakeLocal({ ready: true })
  const done = await createVoiceRoute({ local: ready.local })("POST", "/workbench/voice/transcribe", { engine: "local-whisper", consent: true, audio: ONE_SECOND_B64, rate: 16000, lang: "es" })
  check("transcribe route, local, ready → text and engine local-whisper", (done?.body as Record<string, unknown>)?.text === "hola" && (done?.body as Record<string, unknown>)?.engine === "local-whisper")
}

// ===========================================================================
console.log("\n## Engine selection")

check("select: local-whisper → local-whisper", sttEngineIdOf("local-whisper") === "local-whisper")
check("select: local-whisper is not a remote engine", isRemoteStt("local-whisper") === false)
check("select: deepgram and openai-realtime stay remote", isRemoteStt("deepgram") && isRemoteStt("openai-realtime"))
check("select: none → no engine, not remote", sttEngineIdOf("none") === undefined && isRemoteStt("none") === false)
check("select: local model is whisper-base (tiny repeats on Spanish)", LOCAL_STT_MODEL === "whisper-base")

// ===========================================================================
console.log("\n## Language heuristic")

check("lang: Spanish sentence → es", guessSpeechLang("Hola, ¿cómo estás? Hoy vamos a revisar el informe de la semana.") === "es")
check("lang: English sentence → en", guessSpeechLang("The build is done and the tests are passing for this branch.") === "en")
check("lang: a tie keeps the given language", guessSpeechLang("Listo.", "es") === "es" && guessSpeechLang("Listo.") === "en")
check("lang: accented letters alone → es", guessSpeechLang("Mañana revisamos el año") === "es")
check("lang: mixed, English-heavy → en", guessSpeechLang("The deploy is ready, el log dice ok, the rollback is in place.") === "en")
check("lang: code-heavy English → en", guessSpeechLang("const total = items.map(x => x.price).reduce((a, b) => a + b, 0) // the total is the sum of this list") === "en")
check("lang: code-heavy Spanish prose → es", guessSpeechLang("Primero abre el archivo config.ts y cambia la clave de la función. Después ejecuta el test con npm run build.") === "es")
check("lang: no signal (code only) → en", guessSpeechLang("npm run build") === "en")
check("lang: explicit es-ES wins over the text", speechLangOf("es-ES", "hello there") === "es")
check("lang: explicit en wins over the text", speechLangOf("en", "hola amigo") === "en")
check("lang: auto asks the text (Spanish)", speechLangOf("auto", "¿Qué tal?") === "es")
check("lang: unset asks the text (English)", speechLangOf(undefined, "the cat is here") === "en")

// ===========================================================================
console.log("\n## Read-aloud: the language the speech model gets")

/** A model read asked for its first part: that part's request is the one whose body is recorded. */
async function readFirstPart(f: ReturnType<typeof speakFakes>, input: { text: string; lang?: string }) {
  const r = (await f.handlers["voice.speak"]!(input)) as Record<string, unknown>
  return f.handlers["voice.part"]!({ readID: r.readID, index: 0 })
}

/** Read-aloud through a fake speech port: the bodies it was sent are recorded (the model picks the language, not apex). */
function speakFakes(tts: Record<string, unknown>) {
  const bodies: Array<Record<string, unknown>> = []
  const port: SpeechPort = {
    async speak(body) {
      bodies.push(body as unknown as Record<string, unknown>)
      return { status: 200, bytes: new Uint8Array([1, 0]) }
    },
    async models() {
      return null
    },
  }
  const cfg = { enabled: true, stt: { engine: "none", lang: "auto" }, tts, maxSeconds: 60 }
  const deps: VoiceDeps = {
    config: () => cfg as unknown as ReturnType<VoiceDeps["config"]>,
    hasKey: () => true,
    readKey: () => "unused",
    approve: async () => "once",
    daemon: {
      transcribe: async () => ({ error: "unused", code: "unsupported" }),
      localStatus: async () => ({ state: "unknown", bytes: 0, totalBytes: 0, message: "" }),
      piperSpeak: async () => ({ error: "unused", code: "unsupported" }),
    },
    redactor: () => (text: string) => text,
    speech: () => port,
  }
  return { handlers: createVoiceHandlers(deps), bodies }
}

{
  const f = speakFakes({ engine: "model", model: "opencode/kokoro-82m" })
  await readFirstPart(f, { text: "Hola, ¿cómo estás? Hoy revisamos el informe." })
  check("model auto, Spanish text → no language sent (the model detects it)", f.bodies[0]?.language === undefined && f.bodies[0]?.format === "wav", JSON.stringify(f.bodies[0]))
}
{
  const f = speakFakes({ engine: "model", model: "opencode/kokoro-82m" })
  await readFirstPart(f, { text: "The build is done and the tests are passing." })
  check("model auto, English text → no language sent either", f.bodies[0]?.language === undefined, JSON.stringify(f.bodies[0]))
}
{
  const f = speakFakes({ engine: "model", model: "opencode/kokoro-82m" })
  await readFirstPart(f, { text: "Hola, ¿cómo estás?", lang: "en" })
  check("model explicit en → language en even for Spanish text", f.bodies[0]?.language === "en", JSON.stringify(f.bodies[0]))
}
{
  const f = speakFakes({ engine: "system" })
  const r = await f.handlers["voice.speak"]!({ text: "The build is done and the tests are passing." })
  check("system auto, English text → reply lang en", r.engine === "system" && r.lang === "en", JSON.stringify(r))
}

console.log("local speech and embeddings: one npm run, one model download")
{
  const root = mkdtempSync(join(tmpdir(), "wb-voice-install-"))
  const spawns = { n: 0 }
  const spawnFake = ((_cmd: string, _args: string[], _opts: unknown) => {
    spawns.n++
    const child = new EventEmitter() as EventEmitter & { kill: () => void }
    child.kill = () => {}
    setTimeout(() => child.emit("exit", 0), 5)
    return child
  }) as never
  // The model answer is refused (wrong bytes), so the install ends as failed; the count is what matters.
  const fetches = { n: 0 }
  const badFetch = (async () => {
    fetches.n++
    return new Response(new Uint8Array(10).fill(1))
  }) as unknown as typeof fetch
  const io = { spawn: spawnFake, fetch: badFetch }
  const deps = defaultLocalDeps(root, io)
  const outcomes = await Promise.allSettled([installRuntime(true, root, io), deps.install(), deps.install()])
  check("install: embeddings and local speech share one npm run", spawns.n === 1, `${spawns.n} runs`)
  check("install: the local speech install reports the refused model as failed", outcomes[1]!.status === "rejected" && outcomes[2]!.status === "rejected")
  check("install: the whisper file is fetched once for concurrent installs", fetches.n === 1, `${fetches.n} requests`)
  rmSync(root, { recursive: true, force: true })
}

// ===========================================================================
console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
