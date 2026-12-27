/**
 * `core/voice/persona.ts` — the pure part of the voice model as an agent (2.4.42): which mode a call runs in, which OpenCode tools the voice
 * may run (only what the agent allows AND the person listed), how the free session parameters are merged and what the voice is told
 * about `delegate`. No I/O: core/voice-call-persona.ts reads the agent, daemon/call.ts talks to the server.
 */

import type { ToolDef } from "./call.js"

/**
 * `session`: the butler, only for the open session. `butler`: the butler, for all of them (what the window calls Global). `direct`: no butler,
 * the voice talks straight to the open session (the 2.4.41 `brain.enabled: false`).
 */
export type CallMode = "session" | "butler" | "direct"

const isMode = (value: unknown): value is CallMode => value === "session" || value === "butler" || value === "direct"

/** The mode of a call: the window's choice when it is valid, else the setting. */
export const modeOf = (setting: string | undefined, chosen?: unknown): CallMode => (isMode(chosen) ? chosen : isMode(setting) ? setting : "butler")

export interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

/** `*` any sequence, `?` one character: OpenCode's own wildcard. */
export function wildcard(pattern: string, value: string): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${source}$`).test(value)
}

/**
 * What an agent's rules say about a tool as a whole: the last rule that matches the action and covers every resource (`*`) decides
 * (OpenCode takes the last match); no rule is "ask", as in OpenCode. A rule for some paths only never counts as a yes for the tool.
 */
export function toolEffect(rules: readonly Rule[], action: string): "allow" | "deny" | "ask" {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]!
    if (wildcard(rule.action, action) && wildcard(rule.resource, "*")) return rule.effect
  }
  return "ask"
}

export interface ListedTool {
  readonly id: string
  /** The permission action the tool asks for (`options.permission`), else its id. */
  readonly permission?: string
  readonly description: string
  /** JSON Schema of the arguments. */
  readonly parameters: Record<string, unknown>
}

/** The functions a call keeps for itself. */
const RESERVED = new Set(["delegate", "hang_up", "mute", "apex_call_heard"])
const NAME = /^[A-Za-z0-9_-]{1,64}$/

export const VOICE_TOOL_DESCRIPTION_MAX = 400

export interface VoiceTools {
  /** The functions offered to the voice model. */
  readonly defs: readonly ToolDef[]
  /** Function name → OpenCode tool id. */
  readonly ids: ReadonlyMap<string, string>
  /** Names that were asked for and left out, with why (for the log). */
  readonly skipped: readonly string[]
}

/** The tools of the explicit list that the agent allows outright and that exist. Nothing else is ever offered. */
export function voiceTools(rules: readonly Rule[], listed: readonly ListedTool[], wanted: readonly string[]): VoiceTools {
  const defs: ToolDef[] = []
  const ids = new Map<string, string>()
  const skipped: string[] = []
  for (const id of new Set(wanted)) {
    const tool = listed.find((t) => t.id === id)
    if (!tool) {
      skipped.push(`${id}: not registered`)
      continue
    }
    const name = id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64)
    if (!NAME.test(name) || RESERVED.has(name) || ids.has(name)) {
      skipped.push(`${id}: name not usable`)
      continue
    }
    if (toolEffect(rules, tool.permission ?? tool.id) !== "allow") {
      skipped.push(`${id}: the agent does not allow it`)
      continue
    }
    ids.set(name, id)
    defs.push({ type: "function", name, description: tool.description.replace(/\s+/g, " ").trim().slice(0, VOICE_TOOL_DESCRIPTION_MAX), parameters: tool.parameters })
  }
  return { defs, ids, skipped }
}

// ---------------------------------------------------------------------------
// Free session parameters
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)

/** Top-level keys of `session.update` that apex owns. */
const OWNED = new Set(["type", "model", "tools", "tool_choice", "instructions"])
/** Audio formats, at any depth under `audio`, and the old flat names. */
const FORMAT_KEYS = new Set(["format", "input_audio_format", "output_audio_format"])

function withoutFormats(value: unknown): unknown {
  if (!isObj(value)) return value
  const out: Obj = {}
  for (const [key, inner] of Object.entries(value)) if (!FORMAT_KEYS.has(key)) out[key] = withoutFormats(inner)
  return out
}

const merge = (free: Obj, own: Obj): Obj => {
  const out: Obj = { ...free }
  for (const [key, value] of Object.entries(own)) out[key] = isObj(out[key]) && isObj(value) ? merge(out[key] as Obj, value) : value
  return out
}

/**
 * `voice.call.session` laid under what apex sets: the person's parameters fill in, apex's own always win. What apex needs (type, the tools
 * it manages, the instructions, the audio formats) cannot be set from here.
 */
export function mergeSession(own: Obj, free: Obj | undefined): Obj {
  if (!free || Object.keys(free).length === 0) return own
  const allowed: Obj = {}
  for (const [key, value] of Object.entries(free)) if (!OWNED.has(key) && !FORMAT_KEYS.has(key)) allowed[key] = key === "audio" ? withoutFormats(value) : value
  return merge(allowed, own)
}

/** The keys of `voice.call.session` that apex ignores, for a warning. */
export const ignoredSessionKeys = (free: Obj | undefined): string[] => Object.keys(free ?? {}).filter((key) => OWNED.has(key) || FORMAT_KEYS.has(key))

// ---------------------------------------------------------------------------
// What the voice is told
// ---------------------------------------------------------------------------

/** The one thing apex adds to a persona's prompt when `delegate` is on: what the function is for. */
export const DELEGATE_NOTE = "Function delegate: pass the person's request on to the one who does the work (sessions, files, the computer, the web). Call it at once, with their own words."

/** The persona's prompt, then the vocabulary. Apex adds nothing else. */
export function personaInstructions(prompt: string, delegate: boolean, terms: readonly string[]): string {
  return [prompt.trim(), delegate ? DELEGATE_NOTE : "", terms.length === 0 ? "" : vocabularyNote(terms)].filter(Boolean).join("\n\n")
}

/** Terms as text for the voice model, which hears the audio itself. */
export const vocabularyNote = (terms: readonly string[]): string => `Words that may come up (names, terms): ${terms.join(", ")}.`
