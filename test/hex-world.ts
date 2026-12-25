/** Shared fixtures of the Hex tuner tests: a fake Hex data folder, a fake `hex` command and a fake second transcriber. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createController } from "../core/hex-control.js"
import { createHex } from "../core/hex-source.js"
import type { Second } from "../core/hex-pass.js"
import { fakeHear, fakeRun, initFake, readFake } from "./hex-fake.js"

export interface Clip {
  say: string
  /** Terms Hex gets wrong even when they are in its list (the list only helps through "sounds like"). */
  stubborn?: string[]
  hear?: Record<string, string>
  /** What the second transcriber answers; default: exactly what was said. */
  second?: Second
}

export function world(options: { vocab?: { term: string; sounds_like?: string[] }[]; mode?: "supervised" | "unsupervised"; minFailures?: number; known?: [string, string][]; ask?: (prompt: string) => Promise<string | undefined>; perHour?: number; perDay?: number; battery?: boolean; onBattery?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "apex-hex-"))
  const hexDir = join(root, "hexdata")
  mkdirSync(join(hexDir, "history-audio"), { recursive: true })
  const stateFile = join(root, "fake.json")
  const dir = join(root, "state", "hex-tuning")
  const proposals = join(root, "wb")
  initFake(stateFile, options.vocab ?? [])
  const hex = createHex({ dir: hexDir, run: fakeRun(stateFile) })
  const seconds = new Map<string, Second>()
  const asked: string[] = []
  const secondCalls: string[] = []
  let nextId = 1
  let clock = Date.now()
  const entries: Record<string, unknown>[] = []
  const config = { mode: options.mode ?? "supervised", transcriber: "groq/whisper-large-v3", minFailures: options.minFailures ?? 3, maxAudioMinutesPerHour: options.perHour ?? 20, maxAudioMinutesPerDay: options.perDay ?? 120, onBattery: options.onBattery ?? false, extraSamples: "", model: "tier:fast" }
  const controller = createController({
    dir,
    hex,
    now: () => clock,
    config: () => config,
    second: async (wav) => {
      secondCalls.push(wav)
      return seconds.get(wav) ?? { kind: "text", text: (JSON.parse(readFileSync(wav, "utf8")) as Clip).say }
    },
    ask: async (prompt) => {
      asked.push(prompt)
      return options.ask ? options.ask(prompt) : undefined
    },
    known: async () => new Map(options.known ?? []),
    battery: () => options.battery ?? false,
    samples: () => [],
    proposals,
  })
  return {
    root,
    hexDir,
    stateFile,
    dir,
    proposals,
    hex,
    config,
    controller,
    asked,
    secondCalls,
    clock: () => clock,
    advance: (ms: number) => void (clock += ms),
    fake: () => readFake(stateFile),
    /** A dictation in Hex's history, with its recording. Hex's text is what the fake hears with the vocabulary of now. */
    addClip(clip: Clip, ageMs = 60_000): string {
      const n = nextId++
      const wav = join(hexDir, "history-audio", `${n}.wav`)
      writeFileSync(wav, JSON.stringify(clip))
      const heard = fakeHear(readFake(stateFile), wav)
      const at = clock - ageMs - n * 1000
      entries.push({ id: n, timestamp_ms: at, kind: "dictation", raw_text: heard, final_text: heard, audio_ms: 4000 })
      writeFileSync(join(hexDir, "history.json"), JSON.stringify({ version: 1, next_id: nextId, entries }))
      if (clip.second) seconds.set(wav, clip.second)
      return `${n}@${at}`
    },
    wavOf: (n: number) => join(hexDir, "history-audio", `${n}.wav`),
    setSecond: (n: number, s: Second) => void seconds.set(join(hexDir, "history-audio", `${n}.wav`), s),
  }
}

export const proposing = (term: string, heard: string[]) => async () => JSON.stringify({ proposals: [{ term, heard, why: "repeated" }] })
