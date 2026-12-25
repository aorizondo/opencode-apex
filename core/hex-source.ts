/**
 * Hex as the tuner sees it (docs/HEX.md): its history and recordings on disk (read only) and its command line.
 * The vocabulary changes only through `hex vocabulary add|remove` (the running app saves it, so apex never writes a Hex file).
 *
 * Folders (anomalyco/hex src/app_paths.rs, `dirs::data_dir()/hex`; `HEX_APPLICATION_SUPPORT_DIR` overrides): Linux
 * `$XDG_DATA_HOME` or `~/.local/share`, macOS `~/Library/Application Support`, Windows `%APPDATA%`. History is `history.json`
 * and the recordings `history-audio/<id>.wav` (only when "Keep recordings" is on in Hex).
 *
 * There is no way to hand Hex a trial vocabulary: the vocabulary is one global of the running app, read by `/transcriptions`
 * and `hex transcribe` alike. A trial therefore changes the real list for a moment (core/hex-trial.ts guards that).
 */
import { execFile } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { commonPrefix, type Entry } from "./hex-diff.js"

export interface Dictation {
  /** Hex numbers its history from 1 and starts again when it is cleared: the time makes the id last. */
  readonly id: string
  readonly at: number
  /** What the model said before Hex processed it. */
  readonly raw: string
  /** What Hex pasted. */
  readonly text: string
  readonly audioMs: number
  readonly wav: string
}

export interface HexState {
  readonly running: boolean
  /** Nobody is dictating, recording a meeting or waiting for a transcription. */
  readonly idle: boolean
  readonly why?: string
  /** The speech model Hex uses now (its id): older dictations may have been made with another one. */
  readonly model?: string
}

export interface Hex {
  /** False when there is no `hex` command to run. */
  installed(): Promise<boolean>
  /** Dictations that still have their recording, oldest first. Empty when Hex keeps none. */
  history(): Dictation[]
  /** What Hex pasted for every dictation in its history, with or without audio (how much each vocabulary term is used). */
  texts(): string[]
  /** All the dictations in the history, with or without audio (for the counts). */
  historySize(): { dictations: number; withAudio: number }
  status(): Promise<HexState>
  vocabulary(): Promise<Entry[]>
  /** Local transcription of a recording with Hex's own model and its current vocabulary. Nothing leaves the machine. */
  transcribe(wav: string): Promise<string>
  /** Leaves the vocabulary exactly as `wanted` (same terms, spellings and order). */
  setVocabulary(wanted: readonly Entry[]): Promise<void>
}

export function hexDirectory(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string {
  if (env.HEX_APPLICATION_SUPPORT_DIR) return env.HEX_APPLICATION_SUPPORT_DIR
  if (platform === "darwin") return join(home, "Library", "Application Support", "hex")
  if (platform === "win32") return join(env.APPDATA && env.APPDATA.length > 0 ? env.APPDATA : join(home, "AppData", "Roaming"), "hex")
  return join(env.XDG_DATA_HOME && env.XDG_DATA_HOME.length > 0 ? env.XDG_DATA_HOME : join(home, ".local", "share"), "hex")
}

function entriesOf(raw: string): Record<string, unknown>[] {
  const data = JSON.parse(raw) as unknown
  const list = Array.isArray(data) ? data : data && typeof data === "object" ? Object.values(data).find(Array.isArray) : undefined
  return ((list ?? []) as unknown[]).filter((x): x is Record<string, unknown> => x !== null && typeof x === "object")
}

export function parseHistory(raw: string, dir: string, exists: (path: string) => boolean = existsSync): { all: number; withAudio: Dictation[] } {
  const dictations = entriesOf(raw).filter((x) => (x.kind === undefined || x.kind === "dictation") && /^\d+$/.test(String(x.id)))
  const withAudio = dictations
    .map((x) => ({ id: `${x.id}@${x.timestamp_ms}`, at: Number(x.timestamp_ms), raw: String(x.raw_text ?? x.final_text ?? ""), text: String(x.final_text ?? x.raw_text ?? ""), audioMs: Number(x.audio_ms ?? 0), wav: join(dir, "history-audio", `${x.id}.wav`) }))
    .filter((d) => d.at > 0 && Number.isFinite(d.audioMs) && exists(d.wav))
    .sort((a, b) => a.at - b.at)
  return { all: dictations.length, withAudio }
}

export function parseVocabulary(raw: string): Entry[] {
  const entries = (JSON.parse(raw) as { entries?: unknown }).entries
  if (!Array.isArray(entries)) throw new Error("Hex answered its vocabulary in a format apex does not know")
  return entries.map((e: { term: string; sounds_like?: string[] }) => ({ term: String(e.term), soundsLike: [...(e.sounds_like ?? [])] }))
}

export function parseStatus(raw: string): HexState {
  const s = JSON.parse(raw) as { listener?: { running?: boolean }; capture?: { state?: string; pending_jobs?: number }; meeting?: { state?: string }; model?: { id?: string } }
  const running = s.listener?.running === true
  const model = typeof s.model?.id === "string" ? { model: s.model.id } : {}
  if (!running) return { running: false, idle: false, why: "Hex is not listening", ...model }
  if (s.capture?.state !== "idle") return { running: true, idle: false, why: `Hex is ${s.capture?.state ?? "busy"}`, ...model }
  if ((s.capture?.pending_jobs ?? 0) > 0) return { running: true, idle: false, why: "Hex has work waiting", ...model }
  if (s.meeting?.state && s.meeting.state !== "idle") return { running: true, idle: false, why: "Hex is in a meeting", ...model }
  return { running: true, idle: true, ...model }
}

export type Run = (args: string[], timeoutMs?: number) => Promise<{ code: number; stdout: string; stderr: string }>

export function createHex(options: { dir: string; bin?: string; run?: Run }): Hex {
  const bin = options.bin ?? "hex"
  const run: Run =
    options.run ??
    ((args, timeoutMs = 20_000) =>
      new Promise((resolve, reject) => {
        execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
          if (error && (error as NodeJS.ErrnoException).code === "ENOENT") return reject(error)
          const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0
          resolve({ code, stdout: String(stdout), stderr: String(stderr) })
        })
      }))
  const must = async (args: string[], timeoutMs?: number): Promise<string> => {
    const out = await run(args, timeoutMs)
    // Only the command is named: its text can carry a term.
    if (out.code !== 0) throw new Error(`hex ${args.slice(0, 2).join(" ")} failed (exit ${out.code})`)
    return out.stdout
  }
  const read = (): { all: number; withAudio: Dictation[] } => {
    const file = join(options.dir, "history.json")
    return existsSync(file) ? parseHistory(readFileSync(file, "utf8"), options.dir) : { all: 0, withAudio: [] }
  }
  const hex: Hex = {
    async installed() {
      try {
        return (await run(["--version"], 5000)).code === 0
      } catch {
        return false
      }
    },
    history: () => read().withAudio,
    texts: () => {
      const file = join(options.dir, "history.json")
      try {
        return existsSync(file) ? entriesOf(readFileSync(file, "utf8")).map((x) => String(x.final_text ?? x.raw_text ?? "")) : []
      } catch {
        return []
      }
    },
    historySize: () => {
      const h = read()
      return { dictations: h.all, withAudio: h.withAudio.length }
    },
    async status() {
      try {
        const out = await run(["status", "--json"], 10_000)
        if (out.code === 3) return { running: false, idle: false, why: "Hex is not running" }
        if (out.code !== 0) return { running: false, idle: false, why: "Hex did not answer" }
        return parseStatus(out.stdout)
      } catch {
        return { running: false, idle: false, why: "Hex did not answer" }
      }
    },
    vocabulary: async () => parseVocabulary(await must(["vocabulary", "list", "--json"])),
    async transcribe(wav) {
      const out = await run(["transcribe", wav], 180_000)
      if (out.code === 4) return ""
      if (out.code !== 0) throw new Error(`hex transcribe failed (exit ${out.code})`)
      return out.stdout.trim()
    },
    async setVocabulary(wanted) {
      const have = await hex.vocabulary()
      // Hex only appends: everything after the first difference is removed (last first) and added again in order.
      const keep = commonPrefix(have, wanted)
      // A term that stays but only gains a spelling needs no removal when the rest of its place is untouched.
      const merged = wanted.length === have.length && keep < have.length && have[keep]!.term === wanted[keep]!.term && have[keep]!.soundsLike.every((s) => wanted[keep]!.soundsLike.includes(s)) && commonPrefix(have.slice(keep + 1), wanted.slice(keep + 1)) === have.length - keep - 1
      if (merged) {
        const extra = wanted[keep]!.soundsLike.filter((s) => !have[keep]!.soundsLike.includes(s))
        await must(["vocabulary", "add", ...(extra.length > 0 ? ["--sounds-like", extra.join(",")] : []), "--", wanted[keep]!.term])
        return
      }
      for (let i = have.length - 1; i >= keep; i--) await must(["vocabulary", "remove", "--", have[i]!.term])
      for (const entry of wanted.slice(keep)) await must(["vocabulary", "add", ...(entry.soundsLike.length > 0 ? ["--sounds-like", entry.soundsLike.join(",")] : []), "--", entry.term])
    },
  }
  return hex
}
