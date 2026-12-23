/**
 * Pure parts of the `piper` read-aloud engine (voice.tts.engine "piper"): voice files, speed, and the one-line
 * notices. The process itself lives in the daemon (daemon/piper.ts); nothing here touches the disk or the network.
 */

import { homedir } from "node:os"
import { isAbsolute, basename, extname, dirname, join } from "node:path"

/** Languages Piper reads: one voice file each (voice.tts.piper.voices). */
export type PiperLang = "es" | "en"

export interface PiperVoices {
  readonly es?: string | undefined
  readonly en?: string | undefined
}

/** `~` and `~/…` become the home directory. Anything else is returned as it is. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2))
  return path
}

/** The voice files of a read as absolute paths. A path that is not absolute or not an .onnx file is dropped (the notice says so). */
export function piperVoicePaths(voices: PiperVoices, home?: string): { es?: string; en?: string } {
  const out: { es?: string; en?: string } = {}
  for (const lang of ["es", "en"] as const) {
    const raw = voices[lang]
    if (typeof raw !== "string" || raw.trim() === "") continue
    const path = expandHome(raw.trim(), home)
    if (isAbsolute(path) && extname(path).toLowerCase() === ".onnx") out[lang] = path
  }
  return out
}

/** True when a voice is configured but is not a usable path (relative, or not .onnx): a config mistake to name. */
export function piperVoiceInvalid(voices: PiperVoices, home?: string): boolean {
  const configured = (["es", "en"] as const).filter((lang) => typeof voices[lang] === "string" && voices[lang]!.trim() !== "")
  const usable = piperVoicePaths(voices, home)
  return configured.some((lang) => usable[lang] === undefined)
}

/** The voice for `lang`: its own file, else the other language's (a one-voice setup reads everything with it). */
export function piperVoiceFor(voices: { es?: string; en?: string }, lang: PiperLang): string | undefined {
  return voices[lang] ?? voices[lang === "es" ? "en" : "es"]
}

/** The name Piper's `voice` field takes: the file name without `.onnx`. */
export function piperVoiceName(path: string): string {
  return basename(path, extname(path))
}

/** The folders Piper must search for voices (`--data-dir`): one per distinct directory. */
export function piperDataDirs(voices: { es?: string; en?: string }): string[] {
  return [...new Set([voices.es, voices.en].filter((path): path is string => path !== undefined).map((path) => dirname(path)))]
}

/**
 * Two voice files with the same name in different folders would be one voice to Piper (it looks voices up by name):
 * refused instead of reading with the wrong one.
 */
export function piperVoicesAmbiguous(voices: { es?: string; en?: string }): boolean {
  return voices.es !== undefined && voices.en !== undefined && voices.es !== voices.en && piperVoiceName(voices.es) === piperVoiceName(voices.en)
}

/** Piper's `length_scale` is the inverse of the speed (1 normal, 0.5 twice as fast). Clamped to what stays intelligible. */
export function lengthScaleOf(speed: number | undefined): number | undefined {
  if (speed === undefined || !Number.isFinite(speed) || speed <= 0) return undefined
  return Math.min(4, Math.max(0.25, Math.round((1 / speed) * 1000) / 1000))
}

/** Longest text one piper request carries (a part is at most 400 characters). */
export const PIPER_TEXT_MAX = 4000

/**
 * The only URL apex ever builds for Piper: loopback by construction. The host is a literal, never taken from config,
 * a reply or the command; the port must be a plain integer. Anything else throws, so a bug cannot send text elsewhere.
 */
export function piperUrl(port: number, path: "/synthesize" | "/health"): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid piper port")
  const url = `http://127.0.0.1:${port}${path}`
  const parsed = new URL(url)
  if (parsed.hostname !== "127.0.0.1" || parsed.protocol !== "http:") throw new Error("piper target is not loopback")
  return url
}

/** Notices of the piper engine, one line each. They never carry the text or a path. */
export const PIPER_NOTICE = {
  noVoice: "No Piper voice is set (voice.tts.piper.voices).",
  badVoice: "voice.tts.piper.voices must be absolute paths (or ~/…) of .onnx files.",
  ambiguous: "voice.tts.piper.voices: the Spanish and English voice files have the same name in different folders.",
  voiceMissing: "The Piper voice file was not found (voice.tts.piper.voices).",
  badCommand: "voice.tts.piper.command must be a non-empty list of strings.",
  commandMissing: "Piper is not installed: its command was not found. Install it with `uv tool install \"piper-tts[http]\"` or `pip install \"piper-tts[http]\"` and set voice.tts.piper.command.",
  moduleMissing: "Piper is not installed for that Python (no piper_tts module). Install it with `pip install \"piper-tts[http]\"` or `uv tool install \"piper-tts[http]\"` and set voice.tts.piper.command.",
  startTimeout: "Piper did not start in time.",
  startFailed: "Piper could not start (see its install and voice.tts.piper).",
  failed: "Piper did not read the text.",
  noAudio: "Piper returned no audio.",
  unreachable: "The apex daemon did not answer for Piper.",
} as const
