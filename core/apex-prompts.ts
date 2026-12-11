/**
 * Prompts that apex itself delivers into a session (events, hidden notes).
 *
 * OpenCode V2 gives a user message no general origin field: a message typed by the person and one
 * sent by the API look the same (`{ id, time, text, type }`). So apex records what it delivers, and
 * core/activity.ts labels those messages `[event]` instead of `[user]`. OpenCode automations
 * (cron, at, every, MCP event triggers such as Beeper) are also `[event]`: their messages carry
 * `metadata.automation` and an id starting with `msg_aut_` (see `isAutomationMessage`).
 *
 * Identity: the hash of the trimmed, whitespace-collapsed text, plus the message time, which must
 * not be earlier than the delivery (minus a small clock skew). The record is written before the
 * prompt call. Entries are capped and expire after a TTL; the file lives in the registry directory.
 * The delivered metadata key (`APEX_DELIVERED_META`) is also honoured when the server returns it.
 */

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const APEX_PROMPTS_FILE = "apex-prompts.json"
/** Metadata key set on every prompt apex delivers into a session (the model never receives it). */
export const APEX_DELIVERED_META = "apexDelivered"
/** Metadata key OpenCode sets on a prompt sent by one of its automations (`{ id, name, run, dueAt, late }`). */
export const AUTOMATION_META = "automation"
/** Id prefix of the messages OpenCode automations create (`msg_aut_<automationID>_<run>`). */
export const AUTOMATION_MESSAGE_PREFIX = "msg_aut_"

/**
 * A message an OpenCode automation sent, not the person: by its metadata when the server returns it,
 * else by its id. Its text may come from third parties (a Beeper message, a webhook), so it never
 * counts as the person's word.
 */
export function isAutomationMessage(message: { id?: unknown; metadata?: unknown }): boolean {
  const meta = message.metadata as Record<string, unknown> | undefined
  if (meta && typeof meta[AUTOMATION_META] === "object" && meta[AUTOMATION_META] !== null) return true
  return typeof message.id === "string" && message.id.startsWith(AUTOMATION_MESSAGE_PREFIX)
}
/**
 * Metadata key on a synthetic note that wakes the agent in `idle` mode, or with the wake suffix
 * (core/notes.ts). core/ephemeral-notes.ts leaves that note and its turn out of the model context once
 * the turn is over. Notes meant to stay (`next-turn`, the pre-compaction dump) do not carry it.
 */
export const APEX_EPHEMERAL_META = "apexEphemeral"
/**
 * Metadata key on the plan recite block (plan.ts, `plan.recite`), added at the end of each root request.
 * It is not a person's message: core/ephemeral-notes.ts does not count it as a turn boundary.
 */
export const APEX_RECITE_META = "apexRecite"
export const APEX_PROMPTS_CAP = 500
export const APEX_PROMPTS_TTL_MS = 7 * 24 * 60 * 60_000
/** Clock skew allowed between the delivery record and the message time. */
const SKEW_MS = 5_000

export interface ApexPromptEntry {
  readonly hash: string
  readonly sessionID: string
  readonly at: number
  /**
   * Set by `sayHidden` only: the text was a person-only copy that the model must never read. Entries without it
   * (event deliveries, older records) are never used to strip text from a compaction checkpoint.
   */
  readonly hidden?: true
}

/** Hash of the text as the activity filter sees it (trimmed, whitespace collapsed). */
export function promptHash(text: string): string {
  return createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 32)
}

function readEntries(file: string): ApexPromptEntry[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (entry): entry is ApexPromptEntry =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as ApexPromptEntry).hash === "string" &&
        typeof (entry as ApexPromptEntry).at === "number",
    )
  } catch {
    return []
  }
}

/** Live entries (not expired). */
export function apexPromptEntries(dir: string, now: number = Date.now()): ApexPromptEntry[] {
  return readEntries(join(dir, APEX_PROMPTS_FILE)).filter((entry) => now - entry.at <= APEX_PROMPTS_TTL_MS)
}

/** Records a prompt apex is about to deliver. Best effort: a failed write only loses the label. */
export function recordApexPrompt(
  dir: string,
  sessionID: string,
  text: string,
  now: number = Date.now(),
  options: { readonly hidden?: boolean } = {},
): void {
  try {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, APEX_PROMPTS_FILE)
    const kept = readEntries(file).filter((entry) => now - entry.at <= APEX_PROMPTS_TTL_MS)
    kept.push({ hash: promptHash(text), sessionID, at: now, ...(options.hidden ? { hidden: true as const } : {}) })
    // Write to a temporary file and rename, so a reader never sees half a file.
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(kept.slice(-APEX_PROMPTS_CAP)))
    renameSync(tmp, file)
  } catch (error) {
    console.warn(`[apex.prompts] could not record a delivered prompt: ${String(error)}`)
  }
}

/** Hashes of the person-only copies (`hidden: true`) apex posted into one session and the record still holds. */
export function hiddenPromptHashes(dir: string, sessionID: string, now: number = Date.now()): Set<string> {
  const hashes = new Set<string>()
  for (const entry of apexPromptEntries(dir, now)) {
    if (entry.hidden === true && entry.sessionID === sessionID) hashes.add(entry.hash)
  }
  return hashes
}

/** Is this user message one apex delivered? `time` is the message time in ms, when known. */
export function isApexDelivered(text: string, time: number | undefined, entries: readonly ApexPromptEntry[]): boolean {
  if (entries.length === 0) return false
  const hash = promptHash(text)
  return entries.some((entry) => entry.hash === hash && (time === undefined || time >= entry.at - SKEW_MS))
}
