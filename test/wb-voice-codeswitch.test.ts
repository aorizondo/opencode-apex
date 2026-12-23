/**
 * Mixed Spanish and English read-aloud (voice.tts.openai.mixed): the detector and the IPA helpers
 * (core/voice/code-switch.ts), the phoneme helpers (core/voice/openai-speech.ts), the parts with their language
 * (core/voice/speech.ts) and the requests of a read (core/wb-voice-rpc.ts). A fake fetch stands in for a Kokoro-FastAPI
 * server: its phonemizer returns each run with its spaces as "_", its generate_from_phonemes route answers a streamed
 * WAV (RIFF and data sizes 0xFFFFFFFF), and its speech route answers an MP3. No network, no key.
 * Run: bun test/wb-voice-codeswitch.test.ts
 */
import { apexConfigSchema } from "../core/config.js"
import { createVoiceHandlers, type VoiceApprovalRequest, type VoiceDeps } from "../core/wb-voice-rpc.js"
import { chunkIpa, englishIpaOf, englishRuns, ipaClean, IpaCache, kokoroIpa, needsPhonemes, seseoIpa, speakableSlashes, spokenRun, splitPhonemeReply, type SpeechRun } from "../core/voice/code-switch.js"
import { devEndpointOf, phonemesOf, repairWavSizes } from "../core/voice/openai-speech.js"
import { guessSpeechLang } from "../core/voice/speakable.js"
import { bytesToBase64 } from "../core/voice/engine.js"
import { pcmFmt, SPEECH_MODEL_PART_OPTIONS, SPEECH_PART_MAX, splitSpeechLangParts, splitSpeechParts, wavWith } from "../core/voice/speech.js"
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

const KEY = "sk-kokoro-SECRET-5150"
const BASE = "http://localhost:8880"
const SPEECH = `${BASE}/v1/audio/speech`
const PHONEMIZE = `${BASE}/dev/phonemize`
const GENERATE = `${BASE}/dev/generate_from_phonemes`
const SENTENCE_EN = "Haz el commit en la branch feature y lanza el pull request en GitHub."
const SENTENCE_ES = "El deploy falló porque el build de Docker no encontró el lockfile; revisa el pipeline de CI antes del merge."
const PLAIN_ES = "Mañana revisamos el informe con calma, si te gusta bien."
/** An MP3 frame stand-in (ID3 header): the speech route's default format. */
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1, 2, 3])
const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0, 9, 9, 9])

/** A WAV as Kokoro streams it: RIFF and data sizes 0xFFFFFFFF, 480 bytes of samples. */
function streamedWav(): Uint8Array {
  const wav = wavWith(pcmFmt(24000), new Uint8Array(480).fill(7))
  const view = new DataView(wav.buffer)
  view.setUint32(4, 0xffffffff, true)
  view.setUint32(40, 0xffffffff, true)
  return wav
}

interface Call {
  url: string
  init: RequestInit
}

type Hang = "phonemize" | "generate" | "speech"

/** The fake server. The phonemizer returns each run with spaces as "_", unless it is given its own reply. */
function fakeServer(opts: {
  phonemizeStatus?: number
  phonemizeReply?: (text: string, language: string) => string
  generateStatus?: number
  generateReply?: (phonemes: string) => Response
  speechStatus?: (input: string) => number
  hang?: Hang
}) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    if ((opts.hang === "phonemize" && url === PHONEMIZE) || (opts.hang === "generate" && url === GENERATE) || (opts.hang === "speech" && url === SPEECH)) {
      await new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
    }
    if (url === PHONEMIZE) {
      if (opts.phonemizeStatus) return new Response(JSON.stringify({ error: { code: "server_error", message: "boom" } }), { status: opts.phonemizeStatus })
      const body = JSON.parse(String(init.body)) as { text: string; language: string }
      const phonemes = opts.phonemizeReply ? opts.phonemizeReply(body.text, body.language) : body.text.split(" — ").map((run) => run.replace(/ /g, "_")).join(" — ")
      return new Response(JSON.stringify({ phonemes, tokens: [] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url === GENERATE) {
      if (opts.generateStatus) return new Response(JSON.stringify({ error: { code: "server_error", message: "boom" } }), { status: opts.generateStatus })
      const body = JSON.parse(String(init.body)) as { phonemes: string }
      if (opts.generateReply) return opts.generateReply(body.phonemes)
      return new Response(streamedWav(), { status: 200, headers: { "content-type": "audio/wav" } })
    }
    const input = String((JSON.parse(String(init.body)) as { input: string }).input)
    const status = opts.speechStatus?.(input) ?? 200
    if (status !== 200) return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "slow down" } }), { status })
    return new Response(MP3, { status: 200, headers: { "content-type": "audio/mpeg" } })
  }
}

interface Harness {
  readonly calls: Call[]
  readonly warnings: string[]
  readonly handlers: ReturnType<typeof createVoiceHandlers>
}

function harness(opts: { mixed?: Record<string, unknown>; server?: ReturnType<typeof fakeServer>; tts?: Record<string, unknown>; timeoutMs?: number; format?: string }): Harness {
  const calls: Call[] = []
  const warnings: string[] = []
  const server = opts.server ?? fakeServer({})
  const keys: Record<string, string> = { "kokoro-cred": KEY }
  const tts = {
    engine: "openai",
    openai: { url: BASE, model: "kokoro", credential: "kokoro-cred", ...(opts.format ? { format: opts.format } : {}), mixed: { enabled: true, accent: "es-419", ...(opts.mixed ?? {}) } },
    voices: { es: "ef_dora", en: "af_heart" },
    ...(opts.tts ?? {}),
  }
  const config = apexConfigSchema.parse({ voice: { enabled: true, tts } }).voice
  const fetchFake = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return server(url, init)
  }) as unknown as typeof fetch
  const deps: VoiceDeps = {
    config: () => config,
    hasKey: (name) => name in keys,
    readKey: (name) => keys[name],
    approve: async (_request: VoiceApprovalRequest) => "once",
    daemon: {} as VoiceDaemonPort,
    redactor: () => (text: string) => text,
    speech: () => {
      throw new Error("the OpenCode speech route is not used by this engine")
    },
    speechFetch: fetchFake,
    speechTimeoutMs: opts.timeoutMs ?? 5_000,
    readTtlMs: 60_000,
  }
  return { calls, warnings, handlers: createVoiceHandlers(deps) }
}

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

/** The speak call of a text, then part 0. */
async function speakAndPart(h: Harness, text: string, lang = "es"): Promise<{ started: Record<string, unknown>; first: Record<string, unknown> }> {
  const input = { text, lang, sessionID: "ses_1", directory: "/proj" }
  const started = (await captureWarnings(h.warnings, () => h.handlers["voice.speak"]!(input as never))) as Record<string, unknown>
  const first = (await captureWarnings(h.warnings, () => h.handlers["voice.part"]!({ readID: started.readID as string, index: 0 } as never))) as Record<string, unknown>
  return { started, first }
}

/** One part of a text: its reply. */
async function readFirst(h: Harness, text: string, lang = "es"): Promise<Record<string, unknown>> {
  return (await speakAndPart(h, text, lang)).first
}

const bodyOf = (call: Call): Record<string, unknown> => JSON.parse(String(call.init.body))
const urlsOf = (h: Harness): string[] => h.calls.map((call) => call.url)
const speechBodies = (h: Harness): Record<string, unknown>[] => h.calls.filter((call) => call.url === SPEECH).map(bodyOf)
const phonemizeBodies = (h: Harness): Record<string, unknown>[] => h.calls.filter((call) => call.url === PHONEMIZE).map(bodyOf)
const texts = (runs: SpeechRun[]): string[] => runs.map((run) => `${run.lang}:${run.text}`)
const rejoins = (runs: SpeechRun[], text: string): boolean => runs.map((run) => run.text).join("") === text

console.log("detector")
{
  const runs = englishRuns(SENTENCE_EN)
  check("sentence 1: runs as expected", JSON.stringify(texts(runs)) === JSON.stringify([
    "es:Haz el ", "en:commit", "es: en la ", "en:branch feature", "es: y lanza el ", "en:pull request", "es: en ", "en:GitHub", "es:.",
  ]), texts(runs))
  check("sentence 1 rejoins exactly", rejoins(runs, SENTENCE_EN))
  const runs2 = englishRuns(SENTENCE_ES)
  check("sentence 2 rejoins exactly", rejoins(runs2, SENTENCE_ES))
  const spanishWords = ["lanza", "revisa", "antes", "falló", "porque", "encontró", "el", "la", "de", "en", "y", "del"]
  const flaggedSpanish = spanishWords.filter((word) => englishRuns(word).some((run) => run.lang === "en"))
  check("Spanish words stay Spanish", flaggedSpanish.length === 0, flaggedSpanish)
  check("a plain Spanish sentence is one Spanish run", JSON.stringify(texts(englishRuns(PLAIN_ES))) === JSON.stringify([`es:${PLAIN_ES}`]))
  check("empty text gives no runs", englishRuns("").length === 0)
  const userRuns = englishRuns("Revisa el Calma y el Panel de hoy", ["calma", "panel"])
  check("user terms are honoured, in any case", texts(userRuns).includes("en:Calma") && texts(userRuns).includes("en:Panel"), texts(userRuns))
  check("CamelCase is English", texts(englishRuns("abre OpenCode ya")).includes("en:OpenCode"))
  check("accented and ñ words are never English", englishRuns("niño año canción").every((run) => run.lang === "es"))
}

console.log("units and IPA helpers")
{
  check("kokoroIpa: no / [ ] ( ), spaces collapsed, punctuation kept", kokoroIpa("ˈaθ/ (x)[y].  z,  w;") === "ˈaθ x y . z, w;", kokoroIpa("ˈaθ/ (x)[y].  z,  w;"))
  check("ipaClean: no / [ ] ( ) and no trailing punctuation", ipaClean("ˈaθ/ (x)[y].") === "ˈaθ xy", ipaClean("ˈaθ/ (x)[y]."))
  check("seseo: θ to s, ʎ to ʝ, English untouched", seseoIpa("ˈaθ ˈel ʎ kəmˈɪt") === "ˈas ˈel ʝ kəmˈɪt")
  check("split: the dash count must match the words", JSON.stringify(splitPhonemeReply("ˈaθ ˈel — en lˈa — i", 3)) === JSON.stringify(["ˈaθ ˈel", "en lˈa", "i"]))
  check("split: a count mismatch is undefined", splitPhonemeReply("ˈaθ ˈel — en", 3) === undefined && splitPhonemeReply("x", 2) === undefined)
  check("table: a listed word has its IPA, unknown ones none", englishIpaOf("qqqzzz") === undefined && typeof englishIpaOf("build") === "string")
  check("table: main and redeploy are listed, rollout is left to the phonemizer", englishIpaOf("main") === "mˈAn" && englishIpaOf("redeploy") === "ɹidəplˈY" && englishIpaOf("rollout") === undefined)
  check("glossary: main, redeploy, redeploys, rollout and hotfixes are English", ["main", "redeploy", "redeploys", "rollout", "hotfixes"].every((word) => englishRuns(`usa ${word} hoy`).some((run) => run.lang === "en")))
  const lru = new IpaCache(2)
  lru.set("a", "1")
  lru.set("b", "2")
  lru.get("a")
  lru.set("c", "3")
  check("cache: the least recently used entry goes first", lru.get("b") === undefined && lru.get("a") === "1" && lru.get("c") === "3")
  check("devEndpointOf: the phoneme routes from the speech URL", devEndpointOf(SPEECH, "phonemize") === PHONEMIZE && devEndpointOf(SPEECH, "generate_from_phonemes") === GENERATE)
  check("phonemesOf reads the reply, and nothing else", phonemesOf(new TextEncoder().encode('{"phonemes":"ab","tokens":[]}')) === "ab" && phonemesOf(new TextEncoder().encode("[]")) === undefined)
  const wav = wavWith(pcmFmt(24000), new Uint8Array(4))
  check("repairWavSizes leaves a good WAV as it is", repairWavSizes(wav).byteLength === wav.byteLength)
  check("repairWavSizes fixes a streamed WAV", (() => { const fixed = repairWavSizes(streamedWav()); const view = new DataView(fixed.buffer, fixed.byteOffset, fixed.byteLength); return view.getUint32(4, true) === fixed.byteLength - 8 && view.getUint32(40, true) === 480 })())
  check("spokenRun: letters and digits, not punctuation", spokenRun("falla,") && spokenRun("24") && !spokenRun(" , ."))
  check("chunkIpa: short IPA is one piece, long IPA cut after a sentence end, no piece over the max", JSON.stringify(chunkIpa("ab cd", 10)) === JSON.stringify(["ab cd"]) && chunkIpa("aaa. bbb cc. dd", 8).every((piece) => piece.length <= 8) && chunkIpa("aaa. bbb cc. dd", 8).join(" ") === "aaa. bbb cc. dd" && chunkIpa("aaa. bbb cc. dd", 8)[0] === "aaa.", JSON.stringify(chunkIpa("aaa. bbb cc. dd", 8)))
  check("chunkIpa: with no sentence end, cut after the last space in reach; with no space, at the max", JSON.stringify(chunkIpa("aaaa bbbb cccc", 9)) === JSON.stringify(["aaaa", "bbbb cccc"]) && chunkIpa("aaaaaaaaaaaa", 5).every((piece) => piece.length <= 5), JSON.stringify(chunkIpa("aaaa bbbb cccc", 9)))
  check("needsPhonemes: an English term, or es-419 seseo sounds; plain Spanish no", needsPhonemes("Hoy el build", "es-419") && needsPhonemes("Cerveza fría", "es-419") && !needsPhonemes("Cerveza fría", "es-ES") && !needsPhonemes(PLAIN_ES, "es-419"))
}

console.log("mixed part: phoneme route")
{
  const h = harness({})
  const out = await readFirst(h, "Si el build falla, hacemos rebase.")
  const gen = h.calls.filter((call) => call.url === GENERATE).map(bodyOf)
  const B = englishIpaOf("build") ?? "build"
  const R = englishIpaOf("rebase") ?? "rebase"
  check("one phonemize e call, no a call (the table lists both words), one generate call: two requests", phonemizeBodies(h).length === 1 && phonemizeBodies(h)[0]?.language === "e" && gen.length === 1 && h.calls.length === 2, urlsOf(h))
  check("the Spanish words go in one e call, joined with the em dash", phonemizeBodies(h)[0]?.text === "Si el — falla, hacemos", phonemizeBodies(h))
  check("the phonemes: Spanish IPA and English IPA in order, punctuation kept, no markup characters", gen[0]?.phonemes === `Si_el ${B} falla,_hacemos ${R}.`, gen[0]?.phonemes)
  check("generate body: phonemes, voice, response_format and nothing else", JSON.stringify(Object.keys(gen[0] ?? {}).sort()) === JSON.stringify(["phonemes", "response_format", "voice"]) && gen[0]?.voice === "ef_dora" && gen[0]?.response_format === "mp3", gen[0])
  check("no lang_code, no model, no speed, no stream in the generate body", gen.every((body) => !("lang_code" in body) && !("model" in body) && !("speed" in body) && !("stream" in body)), gen)
  check("every request carries the Bearer key and no redirect", h.calls.every((call) => (call.init.headers as Record<string, string>).authorization === `Bearer ${KEY}` && call.init.redirect === "error"))
  check("the key never reaches a body", !JSON.stringify(gen).includes(KEY))
  check("a streamed WAV reply is repaired and returned as WAV", out.mime === "audio/wav" && typeof out.audio === "string" && (() => { const bytes = Buffer.from(String(out.audio), "base64"); const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); return view.getUint32(4, true) === bytes.byteLength - 8 && view.getUint32(40, true) === 480 })(), out)
  check("the Spanish voice of the phoneme route is voices.es", gen[0]?.voice === "ef_dora")
}

console.log("mixed part: the phonemes never carry markup characters")
{
  const h = harness({ server: fakeServer({ phonemizeReply: (text) => text.split(" — ").map((run) => run.replace(/ /g, "_") + " /x/ [y] (z)").join(" — ") }) })
  await readFirst(h, "Usa /plan para ver el build y el log.")
  const gen = h.calls.filter((call) => call.url === GENERATE).map(bodyOf)
  check("no / [ ] ( ) in the phonemes, even when the phonemizer returns them", gen.length === 1 && !/[\[\]()\/]/.test(String(gen[0]?.phonemes)), gen)
  check("the slash is read as slash: its IPA, no slash character", String(gen[0]?.phonemes).includes("slˈæʃ"), gen[0]?.phonemes)
}

console.log("mixed part: table and cache")
{
  const h = harness({})
  await readFirst(h, "Si el build falla, hacemos rebase.")
  check("no a call for words the table lists", phonemizeBodies(h).every((body) => body.language !== "a"), phonemizeBodies(h))
  const cached = harness({})
  check("the cache word is not in the table", englishIpaOf("zkubexq") === undefined && englishRuns("Ahora ejecuta el zkubexq en la terminal.").some((run) => run.lang === "en"))
  await readFirst(cached, "Ahora ejecuta el zkubexq en la terminal.")
  const firstA = phonemizeBodies(cached).filter((body) => body.language === "a").length
  await readFirst(cached, "Ahora ejecuta el zkubexq en la terminal.")
  const secondA = phonemizeBodies(cached).filter((body) => body.language === "a").length
  check("the cache: a word asked once is not asked again", firstA === 1 && secondA === 1, { firstA, secondA })
}

console.log("mixed part: seseo and accent")
{
  const theta = (text: string): string => text.replace(/z/g, "θ").replace(/ /g, "_")
  const es419 = harness({ server: fakeServer({ phonemizeReply: (text) => theta(text) }), mixed: { accent: "es-419" } })
  await readFirst(es419, "Cerveza fría con el build.")
  const gen419 = String(es419.calls.filter((call) => call.url === GENERATE).map(bodyOf)[0]?.phonemes)
  check("es-419: θ becomes s in the phonemes", gen419.includes("Cervesa") && !gen419.includes("θ"), gen419)
  const esES = harness({ server: fakeServer({ phonemizeReply: (text) => theta(text) }), mixed: { accent: "es-ES" } })
  await readFirst(esES, "Cerveza fría con el build.")
  const genES = String(esES.calls.filter((call) => call.url === GENERATE).map(bodyOf)[0]?.phonemes)
  check("es-ES: θ stays", genES.includes("θ"), genES)
  const seseoOnly = harness({ server: fakeServer({ phonemizeReply: (text) => theta(text) }) })
  await readFirst(seseoOnly, "Cerveza fría.")
  check("es-419 with no English term: a z still goes through the phoneme route", urlsOf(seseoOnly).includes(GENERATE) && !urlsOf(seseoOnly).includes(SPEECH), urlsOf(seseoOnly))
  const plain = harness({})
  const pr = await readFirst(plain, PLAIN_ES)
  check("Spanish with no English term and no seseo sound: the plain speech route, voices.es, no phonemes", urlsOf(plain).every((url) => url === SPEECH) && speechBodies(plain)[0]?.voice === "ef_dora" && pr.mime === "audio/mpeg", urlsOf(plain))
}

console.log("mixed part: fallbacks")
{
  const split = harness({ server: fakeServer({ phonemizeReply: () => "x" }) })
  const out = await readFirst(split, SENTENCE_EN)
  check("a count mismatch: the speech route reads the plain text", urlsOf(split).at(-1) === SPEECH && speechBodies(split).at(-1)?.input === SENTENCE_EN && out.mime === "audio/mpeg", speechBodies(split).at(-1))
  check("a count mismatch: the fallback has no lang_code, and the voice of its language", !("lang_code" in (speechBodies(split).at(-1) ?? {})) && speechBodies(split).at(-1)?.voice === "ef_dora", speechBodies(split).at(-1))
  check("a count mismatch logs a fixed line with no text", split.warnings.some((line) => line.includes("does not match")) && split.warnings.every((line) => !line.includes("commit")), split.warnings)
  const broken = harness({ server: fakeServer({ phonemizeStatus: 500 }) })
  await readFirst(broken, SENTENCE_ES)
  check("a 500 from the phoneme route: the speech route with the plain text", urlsOf(broken)[0] === PHONEMIZE && speechBodies(broken).length > 0 && speechBodies(broken).every((body) => SENTENCE_ES.includes(String(body.input))), urlsOf(broken))
  const slowPhonemize = harness({ server: fakeServer({ hang: "phonemize" }), timeoutMs: 100 })
  const sp = await readFirst(slowPhonemize, SENTENCE_ES)
  check("phonemize timeout: falls back to the speech route", urlsOf(slowPhonemize).at(-1) === SPEECH && sp.mime === "audio/mpeg", urlsOf(slowPhonemize))
  const slowGenerate = harness({ server: fakeServer({ hang: "generate" }), timeoutMs: 100 })
  const sg = await readFirst(slowGenerate, "Si el build falla, hacemos rebase.")
  check("generate timeout: the timeout notice, no fallback to the speech route", sg.code === "provider" && String(sg.error).includes("did not answer in time") && !urlsOf(slowGenerate).includes(SPEECH), { sg, urls: urlsOf(slowGenerate) })
  const slowSpeech = harness({ server: fakeServer({ hang: "speech" }), timeoutMs: 100 })
  const ss = await readFirst(slowSpeech, PLAIN_ES)
  check("speech timeout on the plain route: the timeout notice, no fallback", ss.code === "provider" && !urlsOf(slowSpeech).slice(0, -1).includes(SPEECH), { ss, urls: urlsOf(slowSpeech) })
  const missing = harness({ server: fakeServer({ phonemizeStatus: 404 }) })
  const long = "Haz el commit en la branch feature y lanza el pull request en GitHub. ".repeat(4).trim()
  const { started, first } = await speakAndPart(missing, long)
  const before = missing.calls.length
  const second = (await captureWarnings(missing.warnings, () => missing.handlers["voice.part"]!({ readID: started.readID as string, index: 1 } as never))) as Record<string, unknown>
  check("the read has at least two parts", (started.parts as number) >= 2, started.parts)
  check("404 on the first part: the speech route with the plain text", urlsOf(missing).slice(0, before).at(-1) === SPEECH && first.mime === "audio/mpeg", urlsOf(missing))
  check("the next part skips the phoneme route", missing.calls.slice(before).every((call) => call.url === SPEECH) && second.mime === "audio/mpeg", missing.calls.slice(before).map((call) => call.url))
  const gone = harness({ server: fakeServer({ generateStatus: 404 }) })
  const gf = await readFirst(gone, "Si el build falla, hacemos rebase.")
  check("404 from generate_from_phonemes: the speech route with the plain text, and the rest of the read skips the phoneme route", urlsOf(gone).at(-1) === SPEECH && speechBodies(gone).at(-1)?.input === "Si el build falla, hacemos rebase." && gf.mime === "audio/mpeg", urlsOf(gone))
  const html = harness({ server: fakeServer({ generateReply: () => new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } }) }) })
  const hr = await readFirst(html, "Si el build falla, hacemos rebase.")
  check("a 200 with no audio from generate: the not-audio notice, no fallback", hr.code === "provider" && urlsOf(html).length === 2 && !urlsOf(html).includes(SPEECH), hr)
}

console.log("mixed part: formats and chunks")
{
  const ogg = harness({ server: fakeServer({ generateReply: () => new Response(OGG, { status: 200, headers: { "content-type": "audio/ogg" } }) }) })
  const og = await readFirst(ogg, "Si el build falla, hacemos rebase.")
  check("an Ogg reply from the phoneme route passes through unchanged", og.mime === "audio/ogg" && Buffer.from(String(og.audio), "base64").equals(Buffer.from(OGG)), og)
  const mp3 = harness({ server: fakeServer({ generateReply: () => new Response(MP3, { status: 200, headers: { "content-type": "audio/mpeg" } }) }) })
  const m3 = await readFirst(mp3, "Si el build falla, hacemos rebase.")
  check("an MP3 reply from the phoneme route passes through unchanged", m3.mime === "audio/mpeg" && Buffer.from(String(m3.audio), "base64").equals(Buffer.from(MP3)), m3)
  const long = harness({ format: "wav", server: fakeServer({ phonemizeReply: (text) => text.split(" — ").map((run) => (run + " ").repeat(20).trim().replace(/ /g, "_")).join(" — ") }) })
  const lr = await readFirst(long, "Revisa el build del servidor de licencias ahora mismo, y confirma que la cola está vacía.")
  const parts = long.calls.filter((call) => call.url === GENERATE).map(bodyOf)
  check("a long IPA is cut into chunks of at most 500 phonemes, sent in parallel", parts.length >= 2 && parts.every((body) => String(body.phonemes).length <= 500), parts.map((body) => String(body.phonemes).length))
  check("the chunks are joined into one WAV: data is the sum of the chunks, sizes repaired", lr.mime === "audio/wav" && (() => { const bytes = Buffer.from(String(lr.audio), "base64"); const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); const data = view.getUint32(40, true); return data >= 960 && data % 480 === 0 && view.getUint32(4, true) === bytes.byteLength - 8 })(), lr)
  const mixedFormat = harness({ format: "wav", server: fakeServer({ phonemizeReply: (text) => text.split(" — ").map((run) => (run + " ").repeat(20).trim().replace(/ /g, "_")).join(" — "), generateReply: (phonemes) => new Response(phonemes.length > 300 ? OGG : streamedWav(), { status: 200 }) }) })
  const mf = await readFirst(mixedFormat, "Revisa el build del servidor de licencias ahora mismo, y confirma que la cola está vacía.")
  check("chunks with a compressed reply cannot be joined: the plain speech route", urlsOf(mixedFormat).at(-1) === SPEECH && mf.mime === "audio/mpeg", urlsOf(mixedFormat))
  // A compressed format means an encoding server (kokoro-gateway) that cuts long phoneme strings itself.
  const whole = harness({ format: "opus", server: fakeServer({ phonemizeReply: (text) => text.split(" — ").map((run) => (run + " ").repeat(20).trim().replace(/ /g, "_")).join(" — "), generateReply: () => new Response(OGG, { status: 200, headers: { "content-type": "audio/ogg" } }) }) })
  const wr = await readFirst(whole, "Revisa el build del servidor de licencias ahora mismo, y confirma que la cola está vacía.")
  const wholeBodies = whole.calls.filter((call) => call.url === GENERATE).map(bodyOf)
  check("format opus: a long IPA goes in one generate call per part (the first part and its prefetch), with response_format opus, and the Ogg passes through", wholeBodies.length <= 2 && wholeBodies.some((body) => String(body.phonemes).length > 500) && wholeBodies.every((body) => body.response_format === "opus") && wr.mime === "audio/ogg", wholeBodies.map((body) => String(body.phonemes).length))
}

console.log("per-sentence language")
{
  const mixedText = "Hoy revisamos el servidor de licencias. The deploy finished without errors. Please check the dashboard and confirm that the cache was cleared."
  const h = harness({})
  const { started } = await speakAndPart(h, mixedText)
  for (let index = 1; index < (started.parts as number); index++) {
    await captureWarnings(h.warnings, () => h.handlers["voice.part"]!({ readID: started.readID as string, index } as never))
  }
  const english = speechBodies(h).filter((body) => body.voice === "af_heart")
  const genBodies = h.calls.filter((call) => call.url === GENERATE).map(bodyOf)
  check("English parts use voices.en on the plain route, unmarked, no lang_code", english.length >= 1 && english.every((body) => !("lang_code" in body) && !String(body.input).includes("](/")), english)
  check("Spanish parts with a term or a seseo sound go through the phoneme route with voices.es", genBodies.length >= 1 && genBodies.every((body) => body.voice === "ef_dora"), genBodies)
  const sep = splitSpeechLangParts(mixedText, guessSpeechLang)
  check("parts never mix languages", sep.length >= 2 && sep.some((part) => part.lang === "en") && sep.some((part) => part.lang === "es"), sep)
  check("the parts rejoin to the text", sep.map((part) => part.text).join(" ") === mixedText)
  const off = harness({ mixed: { enabled: false } })
  await readFirst(off, SENTENCE_EN)
  check("mixed off: the speech route, one language, no lang_code, no phoneme route", urlsOf(off).every((url) => url === SPEECH) && !("lang_code" in (speechBodies(off)[0] ?? {})), speechBodies(off))
  check("mixed off: the split is as before (no language split)", JSON.stringify(splitSpeechParts(mixedText)) === JSON.stringify(splitSpeechLangParts(mixedText, () => "es").map((part) => part.text)))
}

console.log("prefetch")
{
  const text = "Primera frase con algo de texto para la parte uno. Segunda frase, también con texto suficiente para otra parte. Tercera frase final del reparto de voz para la prueba."
  const h = harness({ mixed: { enabled: false }, tts: { speed: undefined } })
  const started = (await captureWarnings(h.warnings, () => h.handlers["voice.speak"]!({ text: `${text} ${text}`, lang: "es", sessionID: "ses_p", directory: "/proj" } as never))) as Record<string, unknown>
  const readID = started.readID as string
  const pending = h.handlers["voice.part"]!({ readID, index: 0 } as never) as Promise<Record<string, unknown>>
  check("asking part 0 starts part 1 at once", h.calls.length === 2, urlsOf(h))
  await pending
  const before = h.calls.length
  await h.handlers["voice.part"]!({ readID, index: 1 } as never)
  check("part 1 is not generated again when it is asked for: only part 2 starts", h.calls.length === before + 1, urlsOf(h))
  const phonemePrefetch = harness({ tts: { speed: undefined } })
  const ps = (await captureWarnings(phonemePrefetch.warnings, () => phonemePrefetch.handlers["voice.speak"]!({ text: `${text} Revisa el build. ${text}`, lang: "es", sessionID: "ses_q", directory: "/proj" } as never))) as Record<string, unknown>
  await captureWarnings(phonemePrefetch.warnings, () => phonemePrefetch.handlers["voice.part"]!({ readID: ps.readID as string, index: 0 } as never))
  await new Promise((resolve) => setTimeout(resolve, 50))
  check("prefetch on the phoneme route: part 1 is started by asking part 0", phonemePrefetch.calls.length >= 2, urlsOf(phonemePrefetch))
  const stopper = harness({ mixed: { enabled: false } })
  const s = (await captureWarnings(stopper.warnings, () => stopper.handlers["voice.speak"]!({ text: `${text} ${text}`, lang: "es", sessionID: "ses_s", directory: "/proj" } as never))) as Record<string, unknown>
  void stopper.handlers["voice.part"]!({ readID: s.readID as string, index: 0 } as never)
  await stopper.handlers["voice.stop"]!({ readID: s.readID as string } as never)
  check("stop aborts the prefetch", stopper.calls.length === 2 && (stopper.calls[1]!.init.signal as AbortSignal).aborted === true, urlsOf(stopper))
}

console.log("speed on the mixed path")
{
  const h = harness({ tts: { speeds: { es: 1.3 } } })
  await readFirst(h, "Si el build falla, hacemos rebase.")
  const gen = h.calls.filter((call) => call.url === GENERATE).map(bodyOf)
  check("the phoneme route ignores voice.tts.speed and speeds", gen.length === 1 && !("speed" in (gen[0] ?? {})), gen[0])
  const fallback = harness({ tts: { speeds: { es: 1.3 } }, server: fakeServer({ phonemizeStatus: 500 }) })
  await readFirst(fallback, "Si el build falla, hacemos rebase.")
  check("the plain fallback of a Spanish part sends speeds.es", speechBodies(fallback)[0]?.speed === 1.3 && !("lang_code" in (speechBodies(fallback)[0] ?? {})), speechBodies(fallback)[0])
  const global = harness({ tts: { speed: 1.1, speeds: { en: 0.8 } }, server: fakeServer({ phonemizeStatus: 500 }) })
  await readFirst(global, "Si el build falla, hacemos rebase.")
  check("the plain fallback without speeds.es sends the global speed", speechBodies(global)[0]?.speed === 1.1, speechBodies(global)[0])
}

console.log("the key never leaks")
{
  const h = harness({ server: fakeServer({ phonemizeStatus: 500 }) })
  const r = await readFirst(h, SENTENCE_EN)
  check("no notice or log carries the key", !JSON.stringify(r).includes(KEY) && h.warnings.every((line) => !line.includes(KEY)), h.warnings)
  check("no log carries the text", h.warnings.every((line) => !line.includes("commit")), h.warnings)
}

console.log("slash and apex")
{
  const plan = speakableSlashes("Usa /plan para ver el plan")
  const planRuns = englishRuns(plan)
  check("a command slash is the English run \"slash\"", texts(planRuns).includes("en:slash") && rejoins(planRuns, plan), texts(planRuns))
  check("providerID/modelID reads as providerID slash modelID", speakableSlashes("providerID/modelID") === "providerID slash modelID", speakableSlashes("providerID/modelID"))
  check("a path reads its slashes as slash", speakableSlashes("core/voice/speech.ts") === "core slash voice slash speech.ts", speakableSlashes("core/voice/speech.ts"))
  check("digits on both sides of a slash are unchanged", speakableSlashes("23/12/2026 y 1/2") === "23/12/2026 y 1/2", speakableSlashes("23/12/2026 y 1/2"))
  check("a URL is unchanged", speakableSlashes("mira https://example.com/a/b ya") === "mira https://example.com/a/b ya", speakableSlashes("mira https://example.com/a/b ya"))
  check("// and a slash between spaces are unchanged", speakableSlashes("a // b / c") === "a // b / c", speakableSlashes("a // b / c"))
  check("a single letter on each side stays: y/o, a/b, I/O", ["y/o", "a/b", "I/O"].every((s) => speakableSlashes(s) === s), ["y/o", "a/b", "I/O"].map((s) => speakableSlashes(s)))
  check("and/or stays", speakableSlashes("uno and/or otro") === "uno and/or otro", speakableSlashes("uno and/or otro"))
  const fallbackSlash = harness({ server: fakeServer({ phonemizeStatus: 500 }) })
  await readFirst(fallbackSlash, "Usa providerID/modelID hoy.")
  check("the plain fallback of a mixed read has the slash rule too", speechBodies(fallbackSlash).length > 0 && speechBodies(fallbackSlash).every((body) => String(body.input).includes("providerID slash modelID")), speechBodies(fallbackSlash))
  check("apex is an English term, with its IPA", texts(englishRuns("usa apex hoy")).includes("en:apex") && englishIpaOf("apex") === "ˈApˌɛks", texts(englishRuns("usa apex hoy")))
  check("Apex and APEX are English too", texts(englishRuns("Apex y APEX")).filter((t) => t.startsWith("en:")).length === 2, texts(englishRuns("Apex y APEX")))
  const slashed = harness({})
  await readFirst(slashed, "Usa /plan para ver el plan.")
  const slashGen = String(slashed.calls.filter((call) => call.url === GENERATE).map(bodyOf)[0]?.phonemes)
  check("the phonemes of /plan: the slash is read as slash", slashGen.includes("slˈæʃ") && !slashGen.includes("/"), slashGen)
}

console.log("prefetch quota: a prefetch never ends the read")
{
  const text = "Primera frase con algo de texto para la parte uno. Segunda frase, también con texto suficiente para otra parte. Tercera frase final del reparto de voz para la prueba."
  let n = 0
  const quota = harness({
    mixed: { enabled: false },
    server: async () => {
      n++
      if (n === 1) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        return new Response(MP3, { status: 200, headers: { "content-type": "audio/mpeg" } })
      }
      return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Too many requests. Please try again in 20s." } }), { status: 429 })
    },
  })
  const started = (await captureWarnings(quota.warnings, () => quota.handlers["voice.speak"]!({ text: text + " " + text, lang: "es", sessionID: "ses_quota", directory: "/proj" } as never))) as Record<string, unknown>
  const readID = started.readID as string
  const first = (await captureWarnings(quota.warnings, () => quota.handlers["voice.part"]!({ readID, index: 0 } as never))) as Record<string, unknown>
  check("a prefetch 429 does not abort the part in flight: it still returns its audio", typeof first.audio === "string" && first.error === undefined, first)
  check("the 429 came from the prefetch of part 1 (second request)", quota.calls.length === 2, urlsOf(quota))
  const second = (await captureWarnings(quota.warnings, () => quota.handlers["voice.part"]!({ readID, index: 1 } as never))) as Record<string, unknown>
  check("part 1 returns the rate-limit notice with its retry time", second.code === "rate-limit" && String(second.error).includes("Try again in 20 s"), second)
  const after = (await quota.handlers["voice.part"]!({ readID, index: 2 } as never)) as Record<string, unknown>
  check("the read has ended after the notice: no audio for part 2", after.audio === undefined && (after.code === "gone" || after.code === "unsupported"), after)
}

console.log("model engine: 2.4.x packing, no ramp, no prefetch")
{
  const TEXT = Array.from({ length: 14 }, (_, i) => "Frase " + i + " del texto de prueba, con algo de largo para el lector de voz.").join(" ")
  const requests: unknown[] = []
  const port = {
    speak: async (body: unknown) => {
      requests.push(body)
      return { status: 200, bytes: MP3 }
    },
    models: async () => null,
  }
  const cfg = apexConfigSchema.parse({ voice: { enabled: true, tts: { engine: "model", model: "google/gemini-tts" } } }).voice
  const deps = {
    config: () => cfg,
    hasKey: () => true,
    readKey: () => undefined,
    approve: async () => "once",
    daemon: {} as VoiceDaemonPort,
    redactor: () => (text: string) => text,
    speech: () => port,
  } as unknown as VoiceDeps
  const model = createVoiceHandlers(deps)
  const started = (await model["voice.speak"]!({ text: TEXT, lang: "en", sessionID: "ses_m", directory: "/proj" } as never)) as Record<string, unknown>
  const expected = splitSpeechParts(TEXT, SPEECH_PART_MAX, SPEECH_MODEL_PART_OPTIONS)
  check("model: the text is cut into 250 to 400 character parts (all but the last)", expected.length >= 2 && expected.slice(0, -1).every((p) => p.length >= 250 && p.length <= 400) && expected.every((p) => p.length <= 400), expected.map((p) => p.length))
  check("model: the read reports the same number of parts", started.parts === expected.length, { parts: started.parts, expected: expected.length })
  check("model: no request before a part is asked for", requests.length === 0, requests.length)
  const first = (await model["voice.part"]!({ readID: started.readID as string, index: 0 } as never)) as Record<string, unknown>
  await new Promise((resolve) => setTimeout(resolve, 50))
  check("model: asking part 0 sends only part 0 (no server prefetch)", requests.length === 1 && JSON.stringify(requests[0]).includes(expected[0]!) && typeof first.audio === "string", requests.length)
  const ramp = harness({ mixed: { enabled: false } })
  const rampStart = (await captureWarnings(ramp.warnings, () => ramp.handlers["voice.speak"]!({ text: TEXT, lang: "en", sessionID: "ses_r", directory: "/proj" } as never))) as Record<string, unknown>
  await captureWarnings(ramp.warnings, () => ramp.handlers["voice.part"]!({ readID: rampStart.readID as string, index: 0 } as never))
  check("openai still ramps: its first part is at most 110 characters", String(bodyOf(ramp.calls[0]!).input).length <= 110, bodyOf(ramp.calls[0]!).input)
}

console.log("phoneme route refusals and the plain route")
{
  const denied = harness({ server: fakeServer({ phonemizeStatus: 401 }) })
  const d = await readFirst(denied, SENTENCE_EN)
  check("a 401 from the phoneme route: the speech route reads the plain text", urlsOf(denied).at(-1) === SPEECH && d.mime === "audio/mpeg", urlsOf(denied))
  const before = denied.calls.length
  await readFirst(denied, SENTENCE_EN)
  check("a 401 marks the server: the next read skips the phoneme route", before > 0 && denied.calls.slice(before).every((call) => call.url === SPEECH), urlsOf(denied))
  const gen = harness({ server: fakeServer({ generateStatus: 403 }) })
  const g = await readFirst(gen, "Si el build falla, hacemos rebase.")
  check("a 403 from generate_from_phonemes: the speech route reads the plain text", urlsOf(gen).at(-1) === SPEECH && g.mime === "audio/mpeg", urlsOf(gen))
  const bad = harness({ server: fakeServer({ speechStatus: () => 401 }) })
  const b = await readFirst(bad, PLAIN_ES)
  check("a 401 on the plain route still stops with the key notice", b.code === "denied" && String(b.error).includes("refused the key"), b)
  const missing = harness({ server: fakeServer({ phonemizeStatus: 404 }) })
  await readFirst(missing, SENTENCE_EN)
  const mBefore = missing.calls.length
  await readFirst(missing, SENTENCE_EN)
  check("a 404 marks the server: the second read skips the phoneme route", mBefore > 0 && missing.calls.slice(mBefore).every((call) => call.url === SPEECH), urlsOf(missing))
}
console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
