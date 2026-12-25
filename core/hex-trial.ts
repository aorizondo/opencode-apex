/**
 * Trials of a vocabulary change on the person's saved recordings (docs/HEX.md).
 *
 * Hex has no way to take a trial vocabulary: its vocabulary is one global of the running app. So a trial changes the real list for
 * a moment, and the rules are strict:
 *  - only when Hex is idle (nobody dictating, no meeting), checked again between steps;
 *  - the exact list is written to disk (0600, `restore.json`) BEFORE the first change, and put back, exactly, in a `finally`;
 *  - if apex dies in the middle, `recover` puts the list back the next time it runs (the pass starts with it).
 * A cheap offline check comes first (`simulate`): it applies the "sounds like" replacement to Hex's saved texts and only a
 * change that survives it ever touches Hex.
 */
import { contains, errors, replaceSpellings, type Entry } from "./hex-diff.js"
import type { Hex } from "./hex-source.js"
import { clearRestore, readRestore, writeRestore } from "./hex-store.js"

const same = (a: readonly Entry[], b: readonly Entry[]): boolean => JSON.stringify(a.map((e) => [e.term, e.soundsLike])) === JSON.stringify(b.map((e) => [e.term, e.soundsLike]))

/** Puts back the list of a trial that was cut short (crash, kill). True when it had to. Throws if Hex cannot take it yet: the file stays. */
export async function recover(dir: string, hex: Hex): Promise<boolean> {
  const pending = readRestore(dir)
  if (!pending) return false
  if (!same(await hex.vocabulary(), pending.vocabulary)) await hex.setVocabulary(pending.vocabulary)
  if (!same(await hex.vocabulary(), pending.vocabulary)) throw new Error("Hex's vocabulary could not be put back; the snapshot is kept")
  clearRestore(dir)
  return true
}

/**
 * Runs `work` with `after` as Hex's vocabulary and leaves the list as it was. `idle` is asked before the change and the work is
 * refused when Hex became busy. Whatever happens in `work`, the snapshot goes back.
 */
export async function withVocabulary<T>(dir: string, hex: Hex, now: () => number, idle: () => Promise<boolean>, after: readonly Entry[], work: () => Promise<T>): Promise<T | "busy"> {
  if (!(await idle())) return "busy"
  const snapshot = await hex.vocabulary()
  writeRestore(dir, { at: now(), vocabulary: snapshot })
  try {
    await hex.setVocabulary(after)
    return await work()
  } finally {
    let restored = false
    for (let attempt = 0; attempt < 2 && !restored; attempt++) {
      try {
        if (!same(await hex.vocabulary(), snapshot)) await hex.setVocabulary(snapshot)
        restored = same(await hex.vocabulary(), snapshot)
      } catch {
        restored = false
      }
    }
    // Restored: the snapshot is no longer needed. Not restored: it stays and the next pass (or `/apex-hex undo`) tries again.
    if (restored) clearRestore(dir)
  }
}

export interface TrialClip {
  readonly id: string
  readonly wav: string
  /** The reference: what was said, as far as it is known. */
  readonly said: string
}

export interface TrialResult {
  readonly ok: boolean
  /** Wrong words on the clips before and after. */
  readonly before: number
  readonly after: number
  readonly clips: number
  /** Why not (a word, never text). */
  readonly why?: string
}

/**
 * Transcribes each clip with the current list, then with `after`, and compares both with what was said. Passes when something got
 * better and no clip got worse. The list goes back afterwards (withVocabulary).
 */
export async function trial(dir: string, hex: Hex, now: () => number, idle: () => Promise<boolean>, after: readonly Entry[], clips: readonly TrialClip[]): Promise<TrialResult | "busy"> {
  const base = new Map<string, string>()
  for (const c of clips) {
    if (!(await idle())) return "busy"
    base.set(c.id, await hex.transcribe(c.wav))
  }
  const heard = await withVocabulary(dir, hex, now, idle, after, async () => {
    const out = new Map<string, string>()
    for (const c of clips) {
      if (!(await idle())) return "busy" as const
      out.set(c.id, await hex.transcribe(c.wav))
    }
    return out
  })
  if (heard === "busy") return "busy"
  let before = 0
  let afterErrors = 0
  let worse = 0
  for (const c of clips) {
    const b = errors(c.said, base.get(c.id) ?? "")
    const a = errors(c.said, heard.get(c.id) ?? "")
    before += b
    afterErrors += a
    if (a > b) worse++
  }
  if (worse > 0) return { ok: false, before, after: afterErrors, clips: clips.length, why: `${worse} other recording(s) got worse` }
  if (afterErrors >= before) return { ok: false, before, after: afterErrors, clips: clips.length, why: "nothing got better" }
  return { ok: true, before, after: afterErrors, clips: clips.length }
}

export interface Simulated {
  readonly ok: boolean
  readonly better: number
  readonly worse: number
  readonly why?: string
}

/** The "sounds like" part of a change applied to Hex's saved texts: it must fix something and break nothing. No Hex involved. */
export function simulate(clips: readonly { hex: string; ref: string }[], rule: { from: string; to: string }): Simulated {
  let better = 0
  let worse = 0
  for (const c of clips) {
    if (!contains(c.hex, rule.from)) continue
    const before = errors(c.ref, c.hex)
    const after = errors(c.ref, replaceSpellings(c.hex, [rule]))
    if (after < before) better++
    else if (after > before) worse++
  }
  if (worse > 0) return { ok: false, better, worse, why: `it would break ${worse} recording(s)` }
  if (better === 0) return { ok: false, better, worse, why: "it fixes nothing offline" }
  return { ok: true, better, worse }
}
