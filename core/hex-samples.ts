/** Optional extra samples (`hexTuning.extraSamples`): a folder with `*.jsonl` lines `{t, file, dur_s, text}` next to their WAV files, as the voice call saves them. */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { isAbsolute, join, basename } from "node:path"
import type { Dictation } from "./hex-source.js"

export function readSamples(folder: string): Dictation[] {
  if (folder === "" || !isAbsolute(folder) || !existsSync(folder)) return []
  const out: Dictation[] = []
  try {
    for (const name of readdirSync(folder).filter((n) => n.endsWith(".jsonl")).sort()) {
      for (const line of readFileSync(join(folder, name), "utf8").split("\n")) {
        try {
          const row = JSON.parse(line) as { t?: unknown; file?: unknown; dur_s?: unknown; text?: unknown }
          if (typeof row.file !== "string" || typeof row.text !== "string" || typeof row.t !== "number") continue
          const wav = join(folder, basename(row.file))
          if (existsSync(wav)) out.push({ id: `extra:${basename(row.file)}`, at: Math.round(row.t * 1000), raw: row.text, text: row.text, audioMs: Math.round(Number(row.dur_s ?? 0) * 1000), wav })
        } catch {
          // A torn line says nothing.
        }
      }
    }
  } catch {
    return []
  }
  return out.sort((a, b) => a.at - b.at)
}
