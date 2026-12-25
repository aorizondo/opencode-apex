/**
 * A fake `hex` command for the Hex tuner tests (invented sentences only). `fakeRun(stateFile)` is what core/hex-source.ts runs in
 * place of the binary; run as a script (`bun test/hex-fake.ts <args>`, state in $FAKE_HEX_STATE) it is the command itself.
 *
 * State file: { vocab: [{term, sounds_like?}], capture: "idle", model: "m1", calls: [..mutations..] }.
 * Fake recordings are JSON files named .wav: { say: "what was said", hear: { "Solverius": "solverious" } }: Hex "hears" the
 * wrong spelling unless the term is in the vocabulary, and the "sounds like" spellings replace whole words in the output, as Hex's do.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"

export interface Fake {
  vocab: { term: string; sounds_like?: string[] }[]
  capture: string
  model: string
  calls: string[]
  /** Mutating commands left before the fake dies (a crash in the middle). */
  dieAfter?: number
}

const load = (file: string): Fake => JSON.parse(readFileSync(file, "utf8")) as Fake
const save = (file: string, f: Fake): void => writeFileSync(file, JSON.stringify(f))
const bare = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()

export function fakeHear(f: Fake, wav: string): string {
  const clip = JSON.parse(readFileSync(wav, "utf8")) as { say: string; hear?: Record<string, string>; stubborn?: string[] }
  let text = clip.say
  for (const [truth, wrong] of Object.entries(clip.hear ?? {})) {
    const biased = !(clip.stubborn ?? []).includes(truth) && f.vocab.some((e) => bare(e.term) === bare(truth))
    if (!biased) text = text.split(truth).join(wrong)
  }
  const rules = f.vocab.flatMap((e) => (e.sounds_like ?? []).map((s) => ({ from: s, to: e.term }))).sort((a, b) => b.from.split(" ").length - a.from.split(" ").length)
  let out = ` ${text} `
  for (const r of rules) out = out.split(new RegExp(`(?<![\\p{L}\\p{N}])${r.from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "giu")).join(r.to)
  return out.trim()
}

export function fakeRun(file: string): (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }> {
  return async (args) => {
    const f = load(file)
    const done = (code: number, stdout = ""): { code: number; stdout: string; stderr: string } => ({ code, stdout, stderr: "" })
    const [a, b] = args
    if (a === "--version") return done(0, "hex 0.0.0\n")
    if (a === "status") {
      if (f.capture === "down") return done(3)
      return done(0, JSON.stringify({ listener: { running: true }, capture: { state: f.capture, pending_jobs: 0 }, meeting: { state: "idle" }, model: { id: f.model } }))
    }
    if (a === "transcribe") return done(0, `${fakeHear(f, args[1]!)}\n`)
    if (a === "vocabulary" && b === "list") return done(0, JSON.stringify({ status: "vocabulary", entries: f.vocab }))
    if (a === "vocabulary" && (b === "add" || b === "remove")) {
      if (f.dieAfter !== undefined) {
        if (f.dieAfter <= 0) {
          save(file, f)
          return done(1)
        }
        f.dieAfter--
      }
      const dash = args.indexOf("--")
      const term = args[dash + 1]!
      const at = f.vocab.findIndex((e) => bare(e.term) === bare(term))
      if (b === "remove") {
        if (at >= 0) f.vocab.splice(at, 1)
      } else {
        const i = args.indexOf("--sounds-like")
        const spellings = i >= 0 ? args[i + 1]!.split(",") : []
        if (at >= 0) f.vocab[at] = { term: f.vocab[at]!.term, sounds_like: [...new Set([...(f.vocab[at]!.sounds_like ?? []), ...spellings])] }
        else f.vocab.push(spellings.length ? { term, sounds_like: spellings } : { term })
      }
      f.calls.push(`${b} ${term}`)
      save(file, f)
      return done(0, "{}")
    }
    return done(2)
  }
}

export function initFake(file: string, vocab: Fake["vocab"] = [], extra: Partial<Fake> = {}): void {
  if (!existsSync(file) || true) save(file, { vocab, capture: "idle", model: "m1", calls: [], ...extra })
}
export const readFake = load
export const writeFake = save

if (import.meta.main) {
  const r = await fakeRun(process.env.FAKE_HEX_STATE!)(process.argv.slice(2))
  process.stdout.write(r.stdout)
  process.exit(r.code)
}
