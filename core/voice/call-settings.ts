/**
 * The call's settings as the call engine takes them (`CallConfig` of daemon/call.ts), built in one place for the two who run a call:
 * the daemon (daemon/voice.ts, from the global config) and the plugin when the Desktop app makes the call (core/voice-call-remote.ts,
 * which hands the result to the app's helper). Nothing secret is in it: the voice server's key travels apart.
 */

import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import type { ApexConfig } from "../config.js"
import type { CallConfig } from "../../daemon/call.js"

/** `voice.call.prompt`: the text, or the file it names (`file:/path`, `~` allowed). A file that cannot be read leaves apex's own prompt in place. */
export async function promptOf(value: string, warn: (line: string) => void = (line) => void console.error(line)): Promise<string | undefined> {
  if (!value.startsWith("file:")) return value.trim() === "" ? undefined : value
  const spec = value.slice(5).trim()
  const path = spec === "~" || spec.startsWith("~/") ? homedir() + spec.slice(1) : spec
  try {
    const text = (await readFile(path, "utf8")).trim()
    return text === "" ? undefined : text.slice(0, 16_000)
  } catch {
    warn(`[apex] voice.call.prompt: ${value.slice(5)} cannot be read, the call uses apex's own prompt`)
    return undefined
  }
}

export async function callConfigOf(voice: ApexConfig["voice"]): Promise<CallConfig> {
  const call = voice.call
  const prompt = call.prompt === undefined ? undefined : await promptOf(call.prompt)
  return {
    enabled: voice.enabled && call.enabled,
    model: call.model,
    butler: call.mode !== "direct",
    resumeAfterNoise: call.resumeAfterNoise,
    session: call.session,
    vocabulary: call.vocabulary,
    silenceMs: call.silenceSeconds * 1000,
    workMs: call.workMinutes * 60_000,
    ...(call.voice ? { voice: call.voice } : {}),
    ...(call.instructions ? { instructions: call.instructions } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    tools: call.tools,
    transcription: call.transcription,
    ...(call.turnDetection.type ? { turnDetection: call.turnDetection } : {}),
    ...(call.source ? { source: call.source } : {}),
  }
}
