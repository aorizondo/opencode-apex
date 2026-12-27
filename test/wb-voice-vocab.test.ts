/**
 * 2.4.42: the vocabulary of a call, by code. Unit checks (caps, no secrets, everyday words, sound score, ties, recency, remembered pairs)
 * and the evaluation of scripts/voice-vocab-eval.ts: thresholds tuned on the development half only, the reserved half measured with them.
 * Run: bun test/wb-voice-vocab.test.ts
 */
import { coldExtraction, milliseconds, notTheTerm, pairs, split, table, tune } from "../scripts/voice-vocab-eval.js"
import { apexConfigSchema } from "../core/config.js"
import { DEFAULT_MAYBE, DEFAULT_SURE, hintLines, hintsFor, isCommon, rankTerms, refreshTerms, safeTerm, soundKey, soundScore, VOCAB_CHARS, VOCAB_MAX } from "../core/voice/vocab.js"
import { coldVocabulary } from "../core/voice-call-vocab.js"
import { knownTerms } from "../core/voice/known-terms.js"
import { isOrdinary, keyOf, words } from "../core/voice/words.js"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) passed++
  else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

console.log("words and known terms")
check("case, accents and punctuation do not count", keyOf("Está aquí, hoy.") === keyOf("esta AQUI hoy") && words("¿Qué tal?").join() === "qué,tal")
check("everyday words, with or without accent", isOrdinary("también") && isOrdinary("the") && !isOrdinary("acmeco"))
{
  const root = mkdtempSync(join(tmpdir(), "apex-known-"))
  const proj = join(root, "my-bifrost-gateway")
  mkdirSync(join(proj, ".git"), { recursive: true })
  writeFileSync(join(proj, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:acme/acmeco-web.git\n')
  writeFileSync(join(proj, "package.json"), JSON.stringify({ dependencies: { "@acme/zodiac": "1", react: "1", the: "1" } }))
  writeFileSync(join(proj, "pyproject.toml"), '[project]\ndependencies = [\n  "fastapi>=0.1",\n  "httpx",\n]\n')
  const known = knownTerms([proj])
  check("folder, remote and dependency names", ["my bifrost gateway", "acmeco web", "zodiac", "react", "fastapi", "httpx"].every((k) => known.has(k)), [...known.keys()])
  check("plain words are left out", !known.has("the"))
  rmSync(root, { recursive: true, force: true })
}

console.log("what may be a term")
check("names and identifiers pass", ["harbor-relay", "tideLimiter", "Parakeet", "n8n", "Docker Compose"].every((t) => safeTerm(t) === t))
check("no secret, token, path, address, email or phone", ["sk-abcdefghijklmnopqrstuvwx", "ghp_abcdefghijklmnop12345", "/home/me/projects/x", "C:\\Users\\me", "https://example.com/x", "www.example.com", "me@example.com", "+34 600 123 456", "6001234567", "eyJhbGciOiJIUzI1NiJ9abcdef", "a".repeat(41), "ab", "x=1", "<b>"].every((t) => safeTerm(t) === undefined) && safeTerm("line\nbreak") === "line break")
check("the redaction engine has the last word: a term it would change is dropped", safeTerm("Parakeet", () => "[X]") === undefined && safeTerm("Parakeet", (t) => t) === "Parakeet" && safeTerm("Parakeet", () => undefined) === undefined)
check("everyday words are never terms", ["llama", "nivel", "level", "revisa", "casa", "build"].every((w) => isCommon(w)) && rankTerms([{ term: "nivel", near: 3 }, { term: "casa", near: 3 }]).length === 0)
{
  const many = Array.from({ length: 80 }, (_, i) => ({ term: `Term${"abcdefghij"[i % 10]}${i}Zeta`, near: 1 }))
  const ranked = rankTerms(many)
  check(`at most ${VOCAB_MAX} terms and ${VOCAB_CHARS} characters`, ranked.length === VOCAB_MAX && ranked.join(", ").length <= VOCAB_CHARS)
  check("closer first, then rarer", rankTerms([{ term: "tideLimiter", near: 1 }, { term: "quayRouter", near: 3 }, { term: "buoy_cache", near: 3 }]).slice(0, 2).sort().join() === "buoy_cache,quayRouter")
}
check("the live list moves what was said to the front, adds, cuts, and is the same when nothing changed", refreshTerms(["a1b2c", "Parakeet", "Qwen3x"], ["Parakeet"], []).join() === "Parakeet,a1b2c,Qwen3x" && refreshTerms(["Parakeet"], [], ["Qwen3x"]).join() === "Parakeet,Qwen3x" && refreshTerms(["Parakeet", "Qwen3x"], ["Parakeet"], []).join() === "Parakeet,Qwen3x")

console.log("by sound")
check("a silent h, b and v, k c qu, ee and i sound alike", soundKey("hotfix") === soundKey("otfix") && soundKey("belgate") === soundKey("velgate") && soundKey("parakeet") === soundKey("parakit"))
check("the score is 1 for the same word and low for others", soundScore("parakeet", "parakeet") === 1 && soundScore("nivel", "delegate") < 0.5)
const TERMS = ["Velgate", "Parakeet", "Apex", "pull request", "qwen"]
check("a mangled term is a correction when it sounds alike enough", hintsFor("abre el proyecto belgate", TERMS)[0]?.term === "Velgate" && hintsFor("abre el proyecto belgate", TERMS)[0]?.sure === true)
check("and the line says heard X, probably Y; a doubt says maybe Y?", hintLines(hintsFor("abre belgate", TERMS))[0] === 'heard "belgate", probably "Velgate"' && hintLines([{ heard: "x", term: "Y", sure: false, score: 0.7 }])[0] === 'heard "x", maybe "Y"?')
check("below the thresholds nothing; the thresholds can be moved", hintsFor("el gwen", TERMS).length > 0 && hintsFor("el gwen", TERMS, [], { sure: 0.99, maybe: 0.99 }).length === 0 && hintsFor("hola qué tal", TERMS).length === 0)
check("an everyday word is never corrected, however alike (llama, nivel)", hintsFor("llama", ["Ollama", "llamaa"]).length === 0 && hintsFor("sube el nivel", ["level", "nivelx", "Nivela"]).length === 0)
check("a term already said right needs no help", hintsFor("abre velgate y belgate", ["Velgate"]).length === 0)
check("a heard word that is another term of the list is not corrected to this one", hintsFor("haz el deploy", ["develop", "deploy"]).length === 0)
check("two almost tied candidates are a doubt, not a correction", (() => {
  const h = hintsFor("la pexa", ["Pexo", "Pexa2"], [], { sure: 0.5, maybe: 0.4 })
  return h.length >= 1 && h.every((x) => !x.sure)
})())
check("short terms (4 letters or less) ask for more", hintsFor("abre apez", ["Apex"], [], { sure: 0.8, maybe: 0.7 }).every((h) => !h.sure))
check("a term that came up lately gets a little more trust", (() => {
  const base = hintsFor("el parakit", ["Parakeet"], [], { sure: 0.99, maybe: 0.93 })
  const recent = hintsFor("el parakit", ["Parakeet"], [], { sure: 0.99, maybe: 0.93, recent: ["Parakeet"] })
  return base.length === 0 && recent.length === 1
})())
check("a pair the butler or a session corrected is applied at once as a correction, the next time", (() => {
  const h = hintsFor("reinicia apple", ["Apex"], [{ said: "apple", meant: "Apex" }])
  return h[0]?.sure === true && h[0].heard === "apple" && h[0].term === "Apex" && hintsFor("reinicia apple", ["Apex"]).length === 0
})())
check("the original words are never touched: hints carry what was heard as it came", hintsFor("Abre BELGATE ya", TERMS)[0]?.heard === "belgate")

console.log("the evaluation (scripts/voice-vocab-eval.ts)")
const { dev, held } = split()
check("the halves share no sentence and no term", dev.items.every((i) => !held.items.some((j) => j.id === i.id)) && dev.terms.every((t) => !held.terms.includes(t)), dev.terms.filter((t) => held.terms.includes(t)))
check("the sizes", dev.items.length === 60 && held.items.length === 60 && dev.terms.length === 39 && held.terms.length === 36, [dev.items.length, held.items.length, dev.terms.length, held.terms.length])
const tuned = tune(dev)
check("the defaults are what the development half gives, and the schema agrees", tuned.sure === DEFAULT_SURE && tuned.maybe === DEFAULT_MAYBE && apexConfigSchema.parse({}).voice.call.vocabulary.sure === DEFAULT_SURE && apexConfigSchema.parse({}).voice.call.vocabulary.maybe === DEFAULT_MAYBE, tuned)
check("no real word that is not the term reaches `sure`", notTheTerm().every((n) => n.score < DEFAULT_SURE || isCommon(n.heard)), notTheTerm())
{
  const rows = table(held, tuned)
  const [none, letters, sound, both] = rows as [typeof rows[number], typeof rows[number], typeof rows[number], typeof rows[number]]
  check("reserved half: no wrong correction at all, at most 1 % of the correct sentences spoiled", sound!.badSure === 0 && both!.badSure === 0 && letters!.badSure === 0 && both!.spoiledSentences / both!.correctSentences <= 0.01, rows)
  check("reserved half: the new way is at least as good as letters alone", sound!.rescued >= letters!.rescued && both!.rescued >= none!.rescued)
  // What the numbers say, kept honest here: the gain in corrections is small, which is why the automatic part is off by default.
  check("reserved half, as measured: one term rescued of 19 wrong, 13 useful doubts against 3 useless", both!.terms - both!.alreadyRight === 19 && both!.rescued === 1 && both!.usefulDoubts === 13 && both!.uselessDoubts === 3, both)
  check("the automatic vocabulary is off by default, because the bar (a clear gain in terms) was not met", apexConfigSchema.parse({}).voice.call.vocabulary.auto === false)
}
check("the typical mishearings: what is near is at least a doubt, a mangled common word is nothing", (() => {
  const out = pairs(DEFAULT_SURE, DEFAULT_MAYBE)
  const get = (heard: string) => out.find((p) => p.heard === heard)!.outcome
  return get("belgate") === "sure" && get("parakit") === "sure" && get("bowler") === "maybe" && get("cloud") === "maybe" && get("pero") === "nothing" && get("nivel") === "nothing"
})())
check("speed: well under a frame of work per sentence even with 400 terms", milliseconds(50, 2) < 20 && milliseconds(400, 2) < 120)

console.log("the cold list")
{
  const cold = coldExtraction()
  check("an example project and conversation: the terms that matter come out, little else", cold.found >= 7 && cold.junk.length <= 2 && cold.taken <= VOCAB_MAX, cold)
  check("without a redaction engine nothing is taken", coldVocabulary({ directory: "/", conversation: ["quayRouter"], redact: () => undefined }).length === 0)
  check("a secret in the conversation never becomes a term", coldVocabulary({ conversation: ["the key sk-abcdefghijklmnopqrstuvwx and the path /home/me/x_y and me@example.com and tideLimiter"] }).join() === "tideLimiter")
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
