/**
 * voice.tts.spanglish "respell" (core/voice/respell.ts): English terms of a Spanish read are spelled as a Spanish
 * speaker says them, for voices that only know Spanish. The rules, the custom spellings, and what reaches each engine.
 * Run: bun test/wb-voice-respell.test.ts
 */
import { apexConfigSchema } from "../core/config.js"
import ENGLISH_IPA from "../core/voice/english-ipa.json"
import { respellingOf, respellSpanish } from "../core/voice/respell.js"
import { pcmFmt, wavWith } from "../core/voice/speech.js"
import type { PiperSpeakRequest, VoiceDaemonPort } from "../core/voice-client.js"
import { createVoiceHandlers, type VoiceDeps } from "../core/wb-voice-rpc.js"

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

console.log("the rules")
{
  const want: Record<string, string> = {
    commit: "comít", branch: "bránch", "pull request": "púl recuést", deploy: "deplói", backend: "báquend", docker: "dóquer", timeout: "táimaut",
    script: "escrípt", token: "tóquen", server: "sérber", login: "lóguin", webhook: "uébjuc", dashboard: "dáshbord", redis: "rédis", mysql: "máiescuél",
  }
  for (const [term, said] of Object.entries(want)) check(`${term} → ${said}`, respellingOf(term) === said, respellingOf(term))
  check("case and spacing do not matter", respellingOf("  Pull   Request ") === "púl recuést")
  check("an unknown word has none", respellingOf("zzyzx") === undefined && respellingOf("constructor") === respellingOf("Constructor"))
  const bad = Object.keys(ENGLISH_IPA).filter((term) => !/^[a-záéíóúñ ]+$/.test(respellingOf(term) ?? ""))
  check("every listed term gives only Spanish letters", bad.length === 0, bad)
}

console.log("a sentence")
{
  const say = (text: string, custom?: Record<string, string>) => respellSpanish(text, custom)
  check("terms change, the rest and the punctuation stay", say("Haz el commit, limpia la cache: hay un bug.") === "Haz el comít, limpia la cásh: hay un bág.", say("Haz el commit, limpia la cache: hay un bug."))
  check("words that are also Spanish stay", say("El error del plan es normal.") === "El error del plan es normal.", say("El error del plan es normal."))
  check("several terms in a row", say("un docker commit nuevo") === "un dóquer comít nuevo", say("un docker commit nuevo"))
  check("a custom spelling wins, and makes a term of any word", say("commit en Fectum", { Commit: "cómit", fectum: "féctum" }) === "cómit en féctum", say("commit en Fectum", { Commit: "cómit", fectum: "féctum" }))
  check("a custom phrase", say("abre el pull request", { "pull request": "pe erre" }) === "abre el pe erre")
  check("an unknown English-looking word is left as it is", say("usa BlorkWizz hoy") === "usa BlorkWizz hoy", say("usa BlorkWizz hoy"))
  check("text with no term is unchanged", say("Hola, ¿qué tal? Bien.") === "Hola, ¿qué tal? Bien." && say("") === "")
  const t = performance.now()
  say("commit push deploy ".repeat(5000))
  check("a long text takes well under two seconds", performance.now() - t < 2000, performance.now() - t)
}

const WAV = wavWith(pcmFmt(24000), new Uint8Array([1, 2, 3, 4]))
function read(tts: Record<string, unknown>) {
  const config = apexConfigSchema.parse({ voice: { enabled: true, tts } }).voice
  const piper: PiperSpeakRequest[] = []
  const posts: { url: string; body: Record<string, unknown> }[] = []
  const deps: VoiceDeps = {
    config: () => config,
    hasKey: () => true,
    readKey: () => "k",
    approve: async () => "once",
    daemon: { piperSpeak: async (call: PiperSpeakRequest) => (piper.push(call), { audio: "AAE=", mime: "audio/wav", ms: 1 }) } as unknown as VoiceDaemonPort,
    redactor: () => (text: string) => text,
    speech: () => ({ speak: async () => null, models: async () => ({}) }),
    speechFetch: (async (url: string, init: RequestInit) => (posts.push({ url, body: JSON.parse(String(init.body)) }), new Response(WAV, { status: 200 }))) as unknown as typeof fetch,
  }
  const handlers = createVoiceHandlers(deps)
  return {
    piper,
    posts,
    async all(text: string, lang = "es"): Promise<void> {
      const start = (await handlers["voice.speak"]!({ text, lang, sessionID: "s" } as never)) as { readID: string; parts: number }
      for (let index = 0; index < start.parts; index++) await handlers["voice.part"]!({ readID: start.readID, index } as never)
    },
  }
}

console.log("what reaches each engine")
{
  const voices = { es: "/m/es.onnx" }
  const off = read({ engine: "piper", piper: { voices } })
  await off.all("Haz el commit ahora.")
  check("off by default: Piper gets the text as written", off.piper[0]?.text === "Haz el commit ahora.", off.piper[0]?.text)
  const piper = read({ engine: "piper", spanglish: "respell", respell: { ahora: "aorita" }, piper: { voices } })
  await piper.all("Haz el commit ahora.")
  check("respell: Piper gets the respelled text, with your spellings", piper.piper[0]?.text === "Haz el comít aorita.", piper.piper[0]?.text)
  const both = read({ engine: "piper", spanglish: "respell", piper: { voices: { es: "/m/es.onnx", en: "/m/en.onnx" } } })
  await both.all("Haz el commit en la rama. The commit is on the branch and it is fine.")
  const en = both.piper.find((call) => call.lang === "en")
  check("an English sentence goes to the English voice, untouched", en?.text === "The commit is on the branch and it is fine.", both.piper.map((c) => [c.lang, c.text]))
  check("and the Spanish one is respelled", both.piper.some((call) => call.lang === "es" && call.text.includes("comít")))
  const url = "http://localhost:8880"
  const openai = read({ engine: "openai", spanglish: "respell", speeds: { es: 1.2 }, voices: { es: "a", en: "b" }, openai: { url, model: "m", mixed: { enabled: true } } })
  await openai.all("Haz el commit ahora.")
  check("openai: one plain speech request, no phoneme route even with mixed on", openai.posts.length === 1 && openai.posts[0]!.url.endsWith("/v1/audio/speech"), openai.posts.map((p) => p.url))
  check("respelled, and the Spanish speed applies", openai.posts[0]?.body.input === "Haz el comít ahora." && openai.posts[0]?.body.speed === 1.2, openai.posts[0]?.body)
  const english = read({ engine: "openai", spanglish: "respell", voices: { es: "a", en: "b" }, openai: { url, model: "m" } })
  await english.all("The commit is on the branch.", "en")
  check("an English read is untouched", english.posts[0]?.body.input === "The commit is on the branch." && english.posts[0]?.body.voice === "b", english.posts[0]?.body)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
