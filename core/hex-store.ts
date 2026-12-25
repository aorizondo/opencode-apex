/**
 * State of the Hex tuner (docs/HEX.md) in apex's state folder: `<state>/apex/hex-tuning/`, directory 0700, files 0600.
 * One file for the queue, the figures and the pauses; one for the snapshot of the vocabulary while a trial runs.
 * Pure of OpenCode: the folder and the clock come in. Texts of dictations older than 30 days are deleted; their numbers stay.
 * No function here logs: dictation text never reaches a log.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { withFileLock } from "./registry.js"
import { stateDirectory } from "./server-endpoint.js"
import type { Entry } from "./hex-diff.js"

export const DAY_MS = 24 * 60 * 60_000
/** Dictation texts are kept this long. */
export const TEXT_TTL_MS = 30 * DAY_MS
/** A pass that dies without finishing frees the lock after this long. */
export const LOCK_MS = 30 * 60_000

export type ClipStatus = "queued" | "done" | "broken" | "skipped"

export interface ClipRecord {
  readonly id: string
  readonly at: number
  readonly audioMs: number
  status: ClipStatus
  /** What Hex wrote (raw) and the second transcription: deleted after 30 days. */
  hex?: string
  ref?: string
  /** Why it was not used (broken reference, too long…): a word, never text. */
  note?: string
  words?: number
  wrong?: number
}

export interface Learned {
  readonly id: string
  readonly term: string
  readonly heard: string
  readonly at: number
  readonly mode: "supervised" | "unsupervised"
  /** Wrong words on the trial recordings before and after. */
  readonly gain: { readonly before: number; readonly after: number; readonly clips: number }
  /** The term that made room, when the list was full. */
  readonly replaced?: string
  undoneAt?: number
}

export interface Backup {
  readonly id: string
  readonly at: number
  readonly vocabulary: Entry[]
}

export interface HexState {
  version: 1
  clips: Record<string, ClipRecord>
  /** Numbers by local day: words compared, words wrong, recordings. */
  days: Record<string, { words: number; wrong: number; clips: number }>
  learned: Learned[]
  /** `term\0heard` keys tried and dropped, or rejected or undone by the person: never tried again. */
  rejected: string[]
  /** Terms apex added (`keyOf`): the only ones it may take out to make room without asking. */
  owned: string[]
  /** Transcription model → epoch ms until which it rests. */
  pauses: Record<string, number>
  /** Audio sent to the transcription model: when and how many seconds. */
  usage: { at: number; seconds: number }[]
  /** Vocabulary before each applied change, newest last (a copy is kept before each change). */
  backups: Backup[]
  /** The speech model Hex had at the last pass: when it changes, what was dropped may work now. */
  model?: string
  /** `/apex-hex stop`: nothing runs until `/apex-hex run`. */
  paused?: boolean
  runningUntil?: number
  last?: { at: number; text: string }
}

const EMPTY = (): HexState => ({ version: 1, clips: {}, days: {}, learned: [], rejected: [], owned: [], pauses: {}, usage: [], backups: [] })

export const hexTuningDirectory = (base: string = stateDirectory()): string => join(base, "apex", "hex-tuning")
export const stateFile = (dir: string): string => join(dir, "state.json")
export const restoreFile = (dir: string): string => join(dir, "restore.json")

export function writePrivate(file: string, content: string): void {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, content, { mode: 0o600 })
  renameSync(tmp, file)
  try {
    chmodSync(file, 0o600)
  } catch {
    // Not every file system has modes (Windows).
  }
}

export function ensureDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // Same.
  }
}

export function readState(dir: string): HexState {
  const file = stateFile(dir)
  if (!existsSync(file)) return EMPTY()
  try {
    return { ...EMPTY(), ...(JSON.parse(readFileSync(file, "utf8")) as Partial<HexState>) }
  } catch {
    return EMPTY()
  }
}

export function changeState<T>(dir: string, change: (state: HexState) => T): T {
  ensureDirectory(dir)
  return withFileLock(stateFile(dir), () => {
    const state = readState(dir)
    const result = change(state)
    writePrivate(stateFile(dir), `${JSON.stringify(state)}\n`)
    return result
  })
}

/** Takes the pass for `LOCK_MS` if nobody holds it (any OpenCode process). False: another run is in progress. */
export function claim(dir: string, now: number): boolean {
  return changeState(dir, (s) => {
    if ((s.runningUntil ?? 0) > now) return false
    s.runningUntil = now + LOCK_MS
    return true
  })
}

export function release(dir: string, now: number, text: string): void {
  changeState(dir, (s) => {
    delete s.runningUntil
    s.last = { at: now, text: text.slice(0, 300) }
  })
}

// ---------- the snapshot that survives a crash ----------

export interface Restore {
  readonly at: number
  /** The list to put back, exactly. */
  readonly vocabulary: Entry[]
}

export function readRestore(dir: string): Restore | undefined {
  try {
    const file = restoreFile(dir)
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Restore) : undefined
  } catch {
    return undefined
  }
}

export function writeRestore(dir: string, restore: Restore): void {
  ensureDirectory(dir)
  writePrivate(restoreFile(dir), `${JSON.stringify(restore)}\n`)
}

export function clearRestore(dir: string): void {
  try {
    unlinkSync(restoreFile(dir))
  } catch {
    // Already gone.
  }
}

// ---------- budgets and pauses ----------

export function usedSeconds(state: HexState, now: number, windowMs: number): number {
  return state.usage.filter((u) => u.at > now - windowMs).reduce((sum, u) => sum + u.seconds, 0)
}

/** Why `seconds` more audio may not be sent now (hour or day budget), or undefined. */
export function overBudget(state: HexState, now: number, seconds: number, perHourMinutes: number, perDayMinutes: number): string | undefined {
  if (usedSeconds(state, now, 3_600_000) + seconds > perHourMinutes * 60) return "hour budget"
  if (usedSeconds(state, now, DAY_MS) + seconds > perDayMinutes * 60) return "day budget"
  return undefined
}

export const pausedUntil = (state: HexState, model: string, now: number): number => ((state.pauses[model] ?? 0) > now ? state.pauses[model]! : 0)

export const dayOf = (at: number): string => {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

/** Old texts out, old numbers trimmed. */
export function purge(state: HexState, now: number): void {
  for (const [id, clip] of Object.entries(state.clips)) {
    if (now - clip.at > 400 * DAY_MS) delete state.clips[id]
    else if (now - clip.at > TEXT_TTL_MS) {
      delete clip.hex
      delete clip.ref
    }
  }
  state.usage = state.usage.filter((u) => u.at > now - DAY_MS)
  for (const [model, until] of Object.entries(state.pauses)) if (until <= now) delete state.pauses[model]
  state.backups = state.backups.slice(-20)
  state.learned = state.learned.slice(-1000)
  state.rejected = state.rejected.slice(-500)
  const keep = Object.keys(state.days).sort().slice(-400)
  state.days = Object.fromEntries(keep.map((k) => [k, state.days[k]!]))
}
