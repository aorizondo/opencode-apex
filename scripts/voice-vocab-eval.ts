/**
 * Evaluation of the call vocabulary (2.4.42): does it help, and what does it spoil? Reproducible, no network, no models.
 *
 *   bun scripts/voice-vocab-eval.ts            # tune on the development half, print its table
 *   bun scripts/voice-vocab-eval.ts --held     # measure the reserved half ONCE with the constants in core/voice/vocab.ts
 *
 * Data: test/fixtures/voice-vocab/data.json: synthetic sentences read by a speech model and transcribed by Parakeet, with their reference
 * and the terms that matter (a subset: sentences with personal names are left out), plus pairs from real calls.
 *
 * The split is made BEFORE any tuning and by term: sentences that share a term go together (connected components), and components
 * alternate between development and reserved, so the reserved half has other sentences AND other terms. The thresholds are chosen on the
 * development half only; `--held` never tunes. The bar for the reserved half: a clear gain in terms right, and at most 1 % of the
 * correct sentences spoiled by a wrong correction.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import data from "../test/fixtures/voice-vocab/data.json" with { type: "json" }
import { keyOf, words } from "../core/voice/words.js"
import { coldVocabulary } from "../core/voice-call-vocab.js"
import { DEFAULT_MAYBE, DEFAULT_SURE, hintsFor, soundScore, type Hint } from "../core/voice/vocab.js"

export interface Item {
  readonly id: number
  readonly variant: string
  readonly ref: string
  readonly keys: readonly string[]
  readonly stt: string
}

export interface Split {
  readonly items: readonly Item[]
  /** The terms the call would have: those of its own sentences and some that appear in none. */
  readonly terms: readonly string[]
}

const ITEMS = data.items as readonly Item[]
const VOCAB = data.vocab as readonly string[]

/** Components of sentences that share a term, alternated dev / held by their smallest id. Sentences with no term alternate by id. */
export function split(): { dev: Split; held: Split } {
  const parent = new Map<string, string>()
  const find = (x: string): string => {
    while ((parent.get(x) ?? x) !== x) x = parent.get(x)!
    return x
  }
  const union = (a: string, b: string): void => void parent.set(find(a), find(b))
  for (const item of ITEMS) {
    const p = `p${item.id}`
    parent.set(find(p), find(p))
    for (const key of item.keys) union(p, `t${key}`)
  }
  const comps = new Map<string, number[]>()
  for (const id of new Set(ITEMS.filter((i) => i.keys.length > 0).map((i) => i.id))) {
    const root = find(`p${id}`)
    comps.set(root, [...(comps.get(root) ?? []), id])
  }
  const ordered = [...comps.values()].map((ids) => ids.sort((a, b) => a - b)).sort((a, b) => a[0]! - b[0]!)
  const side = new Map<number, "dev" | "held">()
  ordered.forEach((ids, n) => ids.forEach((id) => side.set(id, n % 2 === 0 ? "dev" : "held")))
  for (const item of ITEMS) if (!side.has(item.id)) side.set(item.id, item.id % 2 === 0 ? "dev" : "held")
  const used = new Set(ITEMS.flatMap((i) => i.keys))
  const spare = VOCAB.filter((t) => !used.has(t))
  const build = (which: "dev" | "held"): Split => {
    const items = ITEMS.filter((i) => side.get(i.id) === which)
    const own = [...new Set(items.flatMap((i) => i.keys))]
    const spareHere = spare.filter((_, n) => (n % 2 === 0) === (which === "dev"))
    return { items, terms: [...own, ...spareHere] }
  }
  return { dev: build("dev"), held: build("held") }
}

const norm = (text: string): string => words(text).map((w) => keyOf(w)).join(" ")
const present = (stt: string, term: string): boolean => ` ${norm(stt)} `.includes(` ${keyOf(term)} `)

export interface Row {
  readonly method: string
  readonly terms: number
  readonly alreadyRight: number
  readonly rescued: number
  readonly goodSure: number
  readonly badSure: number
  readonly usefulDoubts: number
  readonly uselessDoubts: number
  readonly correctSentences: number
  readonly spoiledSentences: number
}

type Finder = (item: Item, terms: readonly string[]) => Hint[]

/** One method over one half. A hint is good when its term is one of the sentence's terms that the transcription got wrong. */
export function measure(method: string, half: Split, find: Finder): Row {
  let terms = 0
  let already = 0
  let good = 0
  let bad = 0
  let useful = 0
  let useless = 0
  let correct = 0
  let spoiled = 0
  for (const item of half.items) {
    // The terms of the list that the reference says (not only the listed keys: "docker compose" is said in a sentence about Redis).
    const keys = half.terms.filter((k) => present(item.ref, k))
    const mangled = keys.filter((k) => !present(item.stt, k))
    terms += keys.length
    already += keys.length - mangled.length
    const hints = find(item, half.terms)
    const sure = hints.filter((h) => h.sure)
    const goodHere = new Set(sure.filter((h) => mangled.includes(h.term)).map((h) => h.term))
    const badHere = sure.filter((h) => !mangled.includes(h.term))
    good += goodHere.size
    bad += badHere.length
    for (const h of hints.filter((x) => !x.sure)) {
      if (mangled.includes(h.term) && !goodHere.has(h.term)) useful++
      else useless++
    }
    if (norm(item.stt) === norm(item.ref)) {
      correct++
      if (badHere.length > 0) spoiled++
    }
  }
  return { method, terms, alreadyRight: already, rescued: good, goodSure: good, badSure: bad, usefulDoubts: useful, uselessDoubts: useless, correctSentences: correct, spoiledSentences: spoiled }
}

const none: Finder = () => []
/** The baseline: bigrams two words share (Dice), 0 to 1, with no idea of how they sound. */
function similarity(a: string, b: string): number {
  const x = keyOf(a).replace(/[^\p{L}\p{N}]/gu, "")
  const y = keyOf(b).replace(/[^\p{L}\p{N}]/gu, "")
  if (x === y) return 1
  if (x.length < 2 || y.length < 2) return 0
  const grams = (s: string): Map<string, number> => {
    const map = new Map<string, number>()
    for (let i = 0; i < s.length - 1; i++) map.set(s.slice(i, i + 2), (map.get(s.slice(i, i + 2)) ?? 0) + 1)
    return map
  }
  const gx = grams(x)
  const gy = grams(y)
  let shared = 0
  for (const [g, n] of gx) shared += Math.min(n, gy.get(g) ?? 0)
  return (2 * shared) / (x.length - 1 + (y.length - 1))
}

export const letters = (threshold: number): Finder => (item, terms) => hintsFor(item.stt, terms, [], { sure: threshold, maybe: threshold, scorer: (h, t) => similarity(h, t) })
export const sound = (sure: number, maybe: number): Finder => (item, terms) => hintsFor(item.stt, terms, [], { sure, maybe })

const grid = (from: number, to: number): number[] => Array.from({ length: Math.round((to - from) * 100) + 1 }, (_, i) => Math.round((from + i / 100) * 100) / 100)

/** Real words that are not the term (never to be handed over as a correction), with the score of each at the thresholds. */
export function notTheTerm(): { heard: string; term: string; score: number }[] {
  const calls = data.calls as unknown as { notTheTerm: [string, string][] }
  return calls.notTheTerm.map(([heard, term]) => ({ heard, term, score: Math.round(soundScore(heard, term) * 100) / 100 }))
}

/**
 * The thresholds from the development half, by two rules written down before looking at the reserved half:
 *  - `sure`: the lowest value at which no development sentence gets a wrong correction AND no real word that is not the term
 *    (`notTheTerm`: butter/butler, delicate/delegate...) reaches it. A wrong correction costs more than a missed one.
 *  - `maybe`: the value in [0.4, sure] that gives the most useful doubts minus half the useless ones on the development half.
 */
export function tune(dev: Split): { letters: number; sure: number; maybe: number } {
  const worstNegative = Math.max(...notTheTerm().map((n) => n.score))
  const clean = (v: number): boolean => measure("sound", dev, sound(v, v)).badSure === 0 && v > worstNegative
  const sure = grid(0.5, 0.99).find(clean) ?? 0.99
  const maybe = grid(0.4, sure).reduce((best, v) => {
    const score = (x: number): number => {
      const row = measure("sound", dev, sound(sure, x))
      return row.usefulDoubts - 0.5 * row.uselessDoubts
    }
    return score(v) > score(best) ? v : best
  }, 0.4)
  // The letters baseline gets the same rule, with its own scores.
  const worstLetters = Math.max(...notTheTerm().map((n) => similarity(n.heard, n.term)))
  const lettersAt = grid(0.4, 0.99).find((v) => measure("letters", dev, letters(v)).badSure === 0 && v > worstLetters) ?? 0.99
  return { letters: lettersAt, sure, maybe }
}

export function table(half: Split, chosen: { letters: number; sure: number; maybe: number }): Row[] {
  return [
    measure("nothing", half, none),
    measure(`letters (similarity) ≥ ${chosen.letters}`, half, letters(chosen.letters)),
    measure(`sound sure ≥ ${chosen.sure}`, half, sound(chosen.sure, chosen.sure)),
    measure(`sound sure ${chosen.sure} + maybe ${chosen.maybe}`, half, sound(chosen.sure, chosen.maybe)),
  ]
}

// ---------------------------------------------------------------------------
// Pairs of real calls and pairs that must stay as they are
// ---------------------------------------------------------------------------

const TERMS_OF_CALLS = ["delegate", "butler", "velgate", "parakeet", "opencode", "qwen", "apex", "claude", "pull request"]
export function pairs(sure: number, maybe: number): { heard: string; term: string; score: number; outcome: string }[] {
  const out: { heard: string; term: string; score: number; outcome: string }[] = []
  const calls = data.calls as unknown as { mangled: [string, string][]; commonWords: [string, string][] }
  for (const [heard, term] of [...calls.mangled, ...calls.commonWords]) {
    const hint = hintsFor(heard, TERMS_OF_CALLS.includes(term) ? TERMS_OF_CALLS : [...TERMS_OF_CALLS, term], [], { sure, maybe }).find((h) => keyOf(h.term) === keyOf(term))
    out.push({ heard, term, score: Math.round(soundScore(heard, term) * 100) / 100, outcome: hint ? (hint.sure ? "sure" : "maybe") : "nothing" })
  }
  return out
}

// ---------------------------------------------------------------------------
// Speed
// ---------------------------------------------------------------------------

const SYLLABLES = ["ka", "to", "ri", "ven", "mol", "tra", "bis", "lu", "xen", "dar", "pho", "gri"]
const synthetic = (n: number): string[] => Array.from({ length: n }, (_, i) => `${SYLLABLES[i % 12]!}${SYLLABLES[(i * 7 + 3) % 12]!}${SYLLABLES[(i * 5 + 1) % 12]!}${i}`.replace(/^./, (c) => c.toUpperCase()))

export function milliseconds(size: number, rounds = 5): number {
  const terms = [...VOCAB, ...synthetic(Math.max(0, size - VOCAB.length))].slice(0, size)
  const started = performance.now()
  for (let r = 0; r < rounds; r++) for (const item of ITEMS) hintsFor(item.stt, terms, [], { sure: DEFAULT_SURE, maybe: DEFAULT_MAYBE })
  return (performance.now() - started) / (rounds * ITEMS.length)
}

// ---------------------------------------------------------------------------
// Cold extraction on an example project and conversation
// ---------------------------------------------------------------------------

export interface ColdResult {
  readonly important: number
  readonly found: number
  readonly taken: number
  readonly junk: string[]
}

/** An invented project: which of the terms that matter come out of the 24, and how many others. */
export function coldExtraction(): ColdResult {
  const dir = mkdtempSync(join(tmpdir(), "apex-vocab-"))
  try {
    const project = join(dir, "harbor-relay")
    mkdirSync(join(project, ".git", "refs", "heads", "feat"), { recursive: true })
    mkdirSync(join(project, "src"), { recursive: true })
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/feat/tide-limiter\n")
    writeFileSync(join(project, ".git", "refs", "heads", "feat", "tide-limiter"), "0000\n")
    writeFileSync(join(project, ".git", "refs", "heads", "main"), "0000\n")
    writeFileSync(join(project, ".git", "config"), '[remote "origin"]\n\turl = git@example.com:acme/harbor-relay.git\n')
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "harbor-relay", dependencies: { fastify: "1", zod: "3", ioredis: "5", "@acme/lantern-sdk": "1", lodash: "4" }, devDependencies: { typescript: "5", vitest: "1" } }))
    for (const file of ["index.ts", "utils.ts", "config.ts", "types.ts", "README.md", "tideLimiter.ts", "quayRouter.ts", "buoyCache.ts", "test.ts"]) writeFileSync(join(project, "src", file), "")
    const important = ["harbor-relay", "tide-limiter", "lantern-sdk", "ioredis", "tideLimiter", "quayRouter", "buoyCache", "fastify"]
    const conversation = ["person: the quayRouter drops the buoy_cache after the lantern-sdk upgrade", "agent: I will check TideLimiter and the Redis keys, then the rate limit of harbor relay"]
    const taken = coldVocabulary({ directory: project, conversation, titles: ["Fix the buoy_cache expiry"], redact: (t) => t })
    const c = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "")
    const same = (a: string, b: string): boolean => c(a) === c(b) || c(a).includes(c(b)) || c(b).includes(c(a))
    const found = important.filter((term) => taken.some((t) => same(t, term)))
    const junk = taken.filter((t) => !important.some((term) => same(t, term)))
    return { important: important.length, found: found.length, taken: taken.length, junk }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------

const pct = (a: number, b: number): string => (b === 0 ? "-" : `${((100 * a) / b).toFixed(1)} %`)

function print(label: string, rows: Row[]): void {
  console.log(`\n${label}`)
  console.log("method".padEnd(34), "terms", "right", "rescued", "BAD", "doubt+", "doubt-", "correct", "spoiled")
  for (const r of rows) console.log(r.method.padEnd(34), String(r.terms).padStart(5), String(r.alreadyRight).padStart(5), String(r.rescued).padStart(7), String(r.badSure).padStart(3), String(r.usefulDoubts).padStart(6), String(r.uselessDoubts).padStart(6), String(r.correctSentences).padStart(7), `${r.spoiledSentences} (${pct(r.spoiledSentences, r.correctSentences)})`)
}

if (import.meta.main) {
  const { dev, held } = split()
  console.log(`sizes: development ${dev.items.length} transcriptions, ${dev.terms.length} terms; reserved ${held.items.length} transcriptions, ${held.terms.length} terms`)
  if (process.argv.includes("--held")) {
    const chosen = { letters: Number(process.env.LETTERS ?? "0.73"), sure: DEFAULT_SURE, maybe: DEFAULT_MAYBE }
    print(`RESERVED half, measured with the constants in core/voice/vocab.ts (letters ≥ ${chosen.letters} from the development half)`, table(held, chosen))
  } else {
    const chosen = tune(dev)
    console.log("chosen on the development half:", chosen)
    print("DEVELOPMENT half", table(dev, chosen))
    console.log("\ntypical mishearings and common words (score, outcome at the chosen thresholds):")
    for (const p of pairs(chosen.sure, chosen.maybe)) console.log(`  ${p.heard} → ${p.term}  ${p.score}  ${p.outcome}`)
  }
  for (const n of [50, 150, 400]) console.log(`ms per sentence with ${n} terms: ${milliseconds(n).toFixed(2)}`)
  const cold = coldExtraction()
  console.log(`cold: ${cold.found}/${cold.important} important terms in ${cold.taken} taken; others: ${cold.junk.join(", ")}`)
}
