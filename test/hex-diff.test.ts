/** Pure parts of the Hex tuner: comparison, broken references, pairs, refusals, planning, folders, power, quota text. Run: bun test/hex-diff.test.ts */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as D from "../core/hex-diff.js"
import { knownTerms } from "../core/hex-known.js"
import { onBattery } from "../core/hex-power.js"
import { limitOf, retryAfterMs, secondTranscriber } from "../core/hex-second.js"
import { readSamples } from "../core/hex-samples.js"
import { hexDirectory, parseHistory, parseStatus } from "../core/hex-source.js"
import { simulate } from "../core/hex-trial.js"
import { weekOf } from "../core/hex-report.js"

let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const root = mkdtempSync(join(tmpdir(), "apex-hexdiff-"))
try {
  console.log("\n## Comparison")
  check("accents and case do not count", D.same("Está aquí, hoy.", "esta AQUI hoy"))
  check("errors counts changed words", D.errors("abre el panel ahora", "abre el pana ahora") === 1)
  check("whole words only", D.contains("la nave Solverius entra", "solverius") && !D.contains("solveriusx", "solverius"))
  check("spelling replacement is by whole word", D.replaceSpellings("the center of the centers", [{ from: "center", to: "Synter" }]) === "the Synter of the centers")

  console.log("\n## Broken references")
  check("cut at an accent", D.brokenReference("me expres su inter en darse baja", "me expresó su interés en darse baja") === "cut at an accent")
  check("a good one passes", D.brokenReference("me expresó su interés en darse baja.", "me expreso su interes en darse baja") === undefined)
  check("loop", D.brokenReference("tienen que tener que tener que tener que tener que tener", "tienen que tener") === "loop")
  check("invented text", D.brokenReference("one two three four five six seven eight nine ten eleven twelve thirteen fourteen", "one two three") === "invented")
  check("empty", D.brokenReference("   ", "hola") === "empty")
  check("run-on without accents in a Spanish speaker's text", D.brokenReference("a ver tenemos varias personas en este mes voy a proceder a la baja de la compa", "a ver tenemos varias personas en trámite este mes voy a proceder a la baja de la compañera") !== undefined)

  console.log("\n## Pairs, refusals")
  const known = new Map([["solverius", "Solverius"], ["open code", "Open Code"], ["no", "No"]])
  const clips = [1, 2, 3].map((i) => ({ id: `c${i}`, hex: `abre solverious ahora ${i}`, reference: `abre Solverius ahora ${i}` }))
  const pairs = D.pairsOf(clips, known)
  check("a known term that failed in 3 recordings", pairs.length === 1 && pairs[0]!.clips.length === 3 && pairs[0]!.heard === "solverious")
  const input = (over: Partial<Parameters<typeof D.refusal>[1]> = {}) => ({ known, minFailures: 3, references: [] as string[], ...over })
  check("accepted", D.refusal(pairs[0]!, input()) === undefined)
  check("too few recordings", D.refusal(pairs[0]!, input({ minFailures: 4 })) === "too few recordings")
  check("unknown term", D.refusal({ term: "Zorg", heard: "sorg", clips: ["a", "b", "c"] }, input()) === "unknown term")
  check("negation", D.refusal({ term: "No", heard: "nou", clips: ["a", "b", "c"] }, input()) === "negation")
  check("ordinary word as the mistake", D.refusal({ term: "Solverius", heard: "ahora", clips: ["a", "b", "c"] }, input())?.startsWith("ordinary") === true)
  check("really said elsewhere", D.refusal(pairs[0]!, input({ references: ["dijo solverious claro"] })) === "really said elsewhere")
  check("a possible/impossible pair is a negation", D.negatesPair("posible", "imposible") && !D.negatesPair("casa", "caso"))
  check("a heard phrase longer than 4 words is refused", D.refusal({ term: "Solverius", heard: "uno dos tres cuatro cinco", clips: ["a", "b", "c"] }, input()) === "too short")
  check("heard that joins into the term is fine (open code → OpenCode)", D.refusal({ term: "Open Code", heard: "opencode", clips: ["a", "b", "c"] }, input()) === undefined)

  console.log("\n## Planning the list")
  const list = Array.from({ length: 130 }, (_, i) => ({ term: `T${i}`, soundsLike: [] as string[] }))
  const room = D.planChange(list.slice(0, 10), { term: "Solverius", heard: "solverious" }, { owned: new Set(), usage: () => 0 })
  check("room: appended at the end", room.kind === "add" && room.after.length === 11 && room.after[10]!.term === "Solverius")
  const used = (t: string) => (t === "T127" ? 5 : 0)
  const full = D.planChange(list, { term: "Solverius", heard: "solverious" }, { owned: new Set(), usage: used })
  check("full: the least used of the first 128 goes (last of the ties), the new term takes the last place of the window", full.kind === "replace" && full.victim === "T126" && full.after.length === 130 && full.after[127]!.term === "Solverius" && full.after[128]!.term === "T128", full.kind === "replace" ? full.victim : "")
  check("a term the person added is flagged as theirs", full.kind === "replace" && full.theirs)
  check("one apex added is not", (() => { const p = D.planChange(list, { term: "Solverius", heard: "solverious" }, { owned: new Set(["t126"]), usage: used }); return p.kind === "replace" && !p.theirs })())
  check("terms past 128 are never the victim", full.kind === "replace" && !["T128", "T129"].includes(full.victim))
  check("a forced victim is kept", (() => { const p = D.planChange(list, { term: "Solverius", heard: "solverious" }, { owned: new Set(), usage: used, victim: "T5" }); return p.kind === "replace" && p.victim === "T5" })())
  const spelled = D.planChange([{ term: "Solverius", soundsLike: Array.from({ length: 16 }, (_, i) => `s${i}`) }], { term: "Solverius", heard: "solverious" }, { owned: new Set(), usage: () => 0 })
  check("16 spellings is the limit", spelled.kind === "refused")
  check("commonPrefix", D.commonPrefix(list, [...list.slice(0, 5), { term: "x", soundsLike: [] }]) === 5)

  console.log("\n## The agent's answer")
  check("fences and reasoning are ignored", D.parseProposals('<think>hm</think>```json\n{"proposals":[{"term":"A","heard":["b","c"],"why":"x"}]}\n```')?.length === 2)
  check("not JSON: undefined", D.parseProposals("add Solverius please") === undefined)

  console.log("\n## Offline check")
  check("fixes one, breaks none", simulate([{ hex: "abre solverious", ref: "abre Solverius" }, { hex: "hola mundo", ref: "hola mundo" }], { from: "solverious", to: "Solverius" }).ok)
  check("breaks a real use", !simulate([{ hex: "abre solverious", ref: "abre Solverius" }, { hex: "ve solverious", ref: "ve solverious" }], { from: "solverious", to: "Solverius" }).ok)

  console.log("\n## Known terms from folders")
  const proj = join(root, "my-bifrost-gateway")
  mkdirSync(join(proj, ".git"), { recursive: true })
  writeFileSync(join(proj, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:acme/solverius-web.git\n')
  writeFileSync(join(proj, "package.json"), JSON.stringify({ dependencies: { "@acme/zodiac": "1", react: "1", the: "1" } }))
  writeFileSync(join(proj, "pyproject.toml"), '[project]\ndependencies = [\n  "fastapi>=0.1",\n  "httpx",\n]\n')
  const kt = knownTerms([proj])
  check("folder, remote and dependency names", ["my bifrost gateway", "solverius web", "zodiac", "react", "fastapi", "httpx"].every((k) => kt.has(k)), [...kt.keys()].join())
  check("plain words are left out", !kt.has("the"))

  console.log("\n## Hex's files and status")
  check("Linux folder", hexDirectory({ XDG_DATA_HOME: "/x" }, "linux", "/h") === "/x/hex" && hexDirectory({}, "linux", "/h") === "/h/.local/share/hex")
  check("macOS folder", hexDirectory({}, "darwin", "/Users/a") === "/Users/a/Library/Application Support/hex")
  check("Windows folder", hexDirectory({ APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "win32", "C:\\Users\\a").endsWith("hex") && hexDirectory({ APPDATA: "C:\\R" }, "win32", "").includes("C:\\R"))
  check("override", hexDirectory({ HEX_APPLICATION_SUPPORT_DIR: "/data" }, "linux", "/h") === "/data")
  const history = JSON.stringify({ version: 1, next_id: 4, entries: [{ id: 1, timestamp_ms: 5, kind: "dictation", raw_text: "a", final_text: "A", audio_ms: 2000 }, { id: 2, timestamp_ms: 6, kind: "meeting", raw_text: "x", audio_ms: 1 }, { id: 3, timestamp_ms: 7, kind: "dictation", raw_text: "c", audio_ms: 2000 }] })
  const h = parseHistory(history, "/d", (p) => p.endsWith("/1.wav"))
  check("history: dictations with a recording only", h.all === 2 && h.withAudio.length === 1 && h.withAudio[0]!.wav === "/d/history-audio/1.wav" && h.withAudio[0]!.raw === "a")
  check("status idle and busy", parseStatus('{"listener":{"running":true},"capture":{"state":"idle","pending_jobs":0},"meeting":{"state":"idle"},"model":{"id":"p"}}').idle && !parseStatus('{"listener":{"running":true},"capture":{"state":"recording"},"meeting":{"state":"idle"}}').idle && !parseStatus('{"listener":{"running":true},"capture":{"state":"idle","pending_jobs":2},"meeting":{"state":"idle"}}').idle && !parseStatus('{"listener":{"running":true},"capture":{"state":"idle"},"meeting":{"state":"recording"}}').idle)

  console.log("\n## Battery (Linux /sys/class/power_supply)")
  const ps = join(root, "ps")
  const supply = (name: string, type: string, extra: Record<string, string>) => {
    mkdirSync(join(ps, name), { recursive: true })
    writeFileSync(join(ps, name, "type"), type)
    for (const [k, v] of Object.entries(extra)) writeFileSync(join(ps, name, k), v)
  }
  supply("BAT0", "Battery", { status: "Discharging" })
  supply("AC", "Mains", { online: "0" })
  check("discharging, charger out: on battery", onBattery("linux", ps))
  supply("AC", "Mains", { online: "1" })
  check("charger in: not", !onBattery("linux", ps))
  check("other systems: cannot tell, so not", !onBattery("darwin", ps) && !onBattery("linux", join(root, "nope")))

  console.log("\n## Quota text")
  check("retryAfterMs in the error", retryAfterMs({ error: { retryAfterMs: 4000 } }) === 4000)
  check("seconds", retryAfterMs({ retryAfter: 7 }) === 7000)
  check("Groq message", retryAfterMs({ error: { message: "Rate limit reached ... Please try again in 4m26s." } }) === 266_000)
  check("a 429 is a limit, even with no time", JSON.stringify(limitOf(429, {})) === "{}")
  check("quota words in a 400 are a limit", limitOf(400, { error: { message: "You exceeded your current quota" } }) !== undefined)
  check("a 500 is not", limitOf(500, { error: "boom" }) === undefined)
  const calls: unknown[] = []
  const second = secondTranscriber({ model: "groq/whisper-large-v3", read: () => Buffer.from("wav"), call: async (_m, path, body) => (calls.push({ path, body }), { status: 200, body: { data: { text: " hola mundo " } } }) })
  const r = await second("/x.wav")
  const body = (calls[0] as { path: string; body: Record<string, unknown> }).body
  check("the transcription route, no prompt and no language", r.kind === "text" && r.text === "hola mundo" && (calls[0] as { path: string }).path === "/api/experimental/generate/transcription" && body.prompt === undefined && body.language === undefined)
  check("429 becomes a pause", (await secondTranscriber({ model: "groq/m", read: () => Buffer.from("w"), call: async () => ({ status: 429, body: { retryAfterMs: 9000 } }) })("/x")).kind === "limit")
  check("unreachable server is an error", (await secondTranscriber({ model: "groq/m", read: () => Buffer.from("w"), call: async () => null })("/x")).kind === "error")

  console.log("\n## Extra samples and weeks")
  const folder = join(root, "calls")
  mkdirSync(folder)
  writeFileSync(join(folder, "a.wav"), "x")
  writeFileSync(join(folder, "calls.jsonl"), `${JSON.stringify({ t: 1000.5, file: "a.wav", dur_s: 3.2, text: "hola" })}\nnot json\n${JSON.stringify({ t: 2, file: "gone.wav", dur_s: 1, text: "x" })}\n`)
  const samples = readSamples(folder)
  check("jsonl next to wav", samples.length === 1 && samples[0]!.audioMs === 3200 && samples[0]!.id === "extra:a.wav")
  check("empty or relative folder: none", readSamples("").length === 0 && readSamples("calls").length === 0)
  check("weeks start on Monday", weekOf("2026-12-25") === "2026-12-21" && weekOf("2026-12-21") === "2026-12-21")
} finally {
  rmSync(root, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")
