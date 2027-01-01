/**
 * Which messages the person typed, as the window they typed in says (docs/ADVISOR.md, "Who can authorise").
 *
 * OpenCode gives a prompt typed by the person and one sent by a plugin, an automation, another agent or the API the same type, and nothing
 * in the message tells them apart. So two witnesses must agree:
 *   - the window (gui/typed.ts): `Composer.Submitted` fired, and the last text of the box had this length and this fingerprint (`typed.attest`);
 *   - this server: the `prompt` hook saw a message in that session with the same fingerprint, no more than MATCH_MS apart.
 * They are matched one to one, in either order. The window must be one that reports its presence (core/ui-presence.ts). What no window vouches
 * for stays unmarked: the terminal client, the phone, the API, `opencode run`, and every message from before this.
 *
 * It is no proof against a program that runs as the same user: that one can call the same RPC. The risk class `opencode-api` makes such a
 * call ask; a script file that makes it is not seen.
 *
 * Kept in `<registry>/apex-typed.json` beside `apex-prompts.json`: message IDs and fingerprints, never a text. The pending halves live in
 * this process only, one set for every project's instance of the plugin.
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { typedPrint, type TypedPrint } from "../gui/typed-hash.js"
import { isApexOriginPrompt } from "./cred-capture.js"
import { userMessageText } from "./message-text.js"
import { maybeTheirs } from "./person-words.js"
import { registryDirectory, tryFileLock } from "./registry.js"

export const TYPED_FILE = "apex-typed.json"
/** The two halves of one message arrive this close to each other. */
export const MATCH_MS = 10_000
export const TYPED_CAP = 5000
export const TYPED_TTL_MS = 60 * 24 * 60 * 60_000
/** A window that said less than this ago that it can vouch for messages (it repeats it every 20 s). */
export const WINDOW_TTL_MS = 60_000
const PENDING_MAX = 200
const SESSIONS_MAX = 2000
const INSTANCE = /^[A-Za-z0-9._:-]{1,64}$/
const ID = /^[\x21-\x7e]{1,128}$/

interface Half extends TypedPrint {
  readonly sessionID: string
  readonly at: number
}
interface Entry extends TypedPrint {
  readonly id: string
  readonly at: number
}

export interface NewestPrompt {
  readonly at: number
  readonly messageID?: string
}

interface Cell {
  prompts: (Half & { readonly messageID: string })[]
  attests: Half[]
  /** Matched in this process, by message ID. */
  readonly typed: Map<string, Entry>
  unsaved: Entry[]
  readonly windows: Map<string, number>
  /** Per session: the last prompt that may be the person's, as it came in. */
  readonly newest: Map<string, NewestPrompt>
}

const CELL = Symbol.for("apex.typed-ledger.v1")
function cell(): Cell {
  const holder = globalThis as Record<symbol, Cell | undefined>
  return (holder[CELL] ??= { prompts: [], attests: [], typed: new Map(), unsaved: [], windows: new Map(), newest: new Map() })
}

function capped<V>(map: Map<string, V>, max: number): void {
  while (map.size > max) map.delete(map.keys().next().value!)
}

// ---------------------------------------------------------------------------
// The two halves
// ---------------------------------------------------------------------------

const same = (a: Half, b: Half): boolean => a.sessionID === b.sessionID && a.hash === b.hash && a.length === b.length && Math.abs(a.at - b.at) <= MATCH_MS

function vouch(messageID: string, print: TypedPrint, now: number, dir: string): void {
  const state = cell()
  const entry: Entry = { id: messageID, length: print.length, hash: print.hash, at: now }
  state.typed.set(messageID, entry)
  capped(state.typed, TYPED_CAP)
  state.unsaved.push(entry)
  setTimeout(() => saveTyped(dir), 0).unref?.()
}

interface PromptLike {
  readonly sessionID?: unknown
  readonly messageID?: unknown
  readonly prompt?: { readonly text?: unknown }
  readonly metadata?: Record<string, unknown>
}

/** What he typed: `displayText` when Desktop sends one (the text then carries quotes and attached files too). */
const box = (text: string, metadata: unknown): string => {
  const shown = (metadata as { displayText?: unknown } | null | undefined)?.displayText
  return typeof shown === "string" ? shown : text
}

/** A message came in. Called from the `prompt` hook of OpenCode: it never throws, waits for nothing and changes nothing. */
export function notePrompt(event: PromptLike, now: number = Date.now(), dir: string = registryDirectory()): void {
  try {
    const { sessionID, messageID } = event
    if (typeof sessionID !== "string" || isApexOriginPrompt(event as never)) return
    const text = typeof event.prompt?.text === "string" ? event.prompt.text : ""
    if (!maybeTheirs(event, text)) return
    const state = cell()
    state.newest.delete(sessionID)
    state.newest.set(sessionID, { at: now, ...(typeof messageID === "string" ? { messageID } : {}) })
    capped(state.newest, SESSIONS_MAX)
    if (typeof messageID !== "string" || state.typed.has(messageID) || state.prompts.some((half) => half.messageID === messageID)) return
    const print = typedPrint(box(text, event.metadata))
    if (print.length === 0) return
    const half = { sessionID, messageID, ...print, at: now }
    const at = state.attests.findIndex((other) => same(other, half))
    if (at >= 0) {
      state.attests.splice(at, 1)
      vouch(messageID, print, now, dir)
      return
    }
    state.prompts = [...state.prompts.filter((other) => now - other.at <= MATCH_MS), half].slice(-PENDING_MAX)
  } catch (error) {
    console.error(`[apex.typed] a message could not be noted, so it stays unmarked: ${String(error)}`)
  }
}

export interface AttestDeps {
  /** Does this window report its presence now? */
  readonly isPresent: (instance: string, now: number) => boolean
  readonly now?: number
  readonly dir?: string
}

/** `typed.attest`: a window says that it can vouch for messages or, with a session, that the person just sent one from its box. */
export function attestTyped(input: unknown, deps: AttestDeps): { status: "ok" | "typed" | "waiting" } | { error: string } {
  const now = deps.now ?? Date.now()
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "the report must be an object" }
  const { instance, sessionID, length, hash } = input as Record<string, unknown>
  if (typeof instance !== "string" || !INSTANCE.test(instance)) return { error: "invalid instance" }
  const state = cell()
  state.windows.delete(instance)
  state.windows.set(instance, now)
  capped(state.windows, PENDING_MAX)
  if (sessionID === undefined) return { status: "ok" }
  if (typeof sessionID !== "string" || !ID.test(sessionID)) return { error: "invalid sessionID" }
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return { error: "invalid length" }
  if (typeof hash !== "string" || !/^[0-9a-f]{1,14}$/.test(hash)) return { error: "invalid hash" }
  if (!deps.isPresent(instance, now)) return { error: "unknown window" }
  if (length === 0) return { status: "ok" }
  const half: Half = { sessionID, length, hash, at: now }
  const at = state.prompts.findIndex((other) => same(other, half))
  if (at >= 0) {
    const [prompt] = state.prompts.splice(at, 1)
    vouch(prompt!.messageID, half, now, deps.dir ?? registryDirectory())
    return { status: "typed" }
  }
  state.attests = [...state.attests.filter((other) => now - other.at <= MATCH_MS), half].slice(-PENDING_MAX)
  return { status: "waiting" }
}

/** Is there a window now that can vouch for what is typed in it? */
export function typedWindowPresent(now: number = Date.now()): boolean {
  return [...cell().windows.values()].some((at) => now - at <= WINDOW_TTL_MS)
}

/**
 * The last message that may be the person's that came into this session since this process started, also one still in the queue, which the
 * context does not show yet.
 */
export const newestPrompt = (sessionID: string): NewestPrompt | undefined => cell().newest.get(sessionID)

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

const isEntry = (value: unknown): value is Entry => {
  const entry = value as Partial<Entry> | null
  return typeof entry === "object" && entry !== null && typeof entry.id === "string" && typeof entry.hash === "string" && typeof entry.length === "number" && typeof entry.at === "number"
}

function readEntries(file: string): Entry[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"))
    return Array.isArray(raw) ? raw.filter(isEntry) : []
  } catch {
    return []
  }
}

/** Writes what is not saved yet. Another process holding the file: tried again in a moment, a few times. */
export function saveTyped(dir: string = registryDirectory(), now: number = Date.now(), tries = 20): void {
  const state = cell()
  if (state.unsaved.length === 0) return
  try {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, TYPED_FILE)
    const batch = state.unsaved
    const done = tryFileLock(
      file,
      () => {
        const known = new Map(readEntries(file).filter((entry) => now - entry.at <= TYPED_TTL_MS).map((entry) => [entry.id, entry]))
        for (const entry of batch) known.set(entry.id, entry)
        const temporary = `${file}.${process.pid}.tmp`
        writeFileSync(temporary, JSON.stringify([...known.values()].slice(-TYPED_CAP)), { mode: 0o600 })
        renameSync(temporary, file)
        return true
      },
      0,
    )
    if (done) state.unsaved = state.unsaved.filter((entry) => !batch.includes(entry))
    else if (tries > 0) setTimeout(() => saveTyped(dir, Date.now(), tries - 1), 250).unref?.()
  } catch (error) {
    console.warn(`[apex.typed] could not save: ${String(error)}`)
  }
}

const files = new Map<string, { readonly stamp: string; readonly entries: ReadonlyMap<string, Entry> }>()
function saved(dir: string): ReadonlyMap<string, Entry> {
  const file = join(dir, TYPED_FILE)
  let stamp: string
  try {
    const info = statSync(file)
    stamp = `${info.mtimeMs}:${info.size}:${info.ino}`
  } catch {
    return new Map()
  }
  const known = files.get(file)
  if (known?.stamp === stamp) return known.entries
  const entries = new Map(readEntries(file).map((entry) => [entry.id, entry]))
  files.set(file, { stamp, entries })
  return entries
}

/** Did the person type this message? */
export type TypedPredicate = (message: unknown) => boolean

/** Reads the ledger once: a message counts when a window vouched for its ID and its words are still those. */
export function typedPredicate(dir: string = registryDirectory()): TypedPredicate {
  const onDisk = saved(dir)
  const live = cell().typed
  return (message) => {
    const { id, metadata } = (message ?? {}) as { id?: unknown; metadata?: unknown }
    const entry = typeof id === "string" ? (live.get(id) ?? onDisk.get(id)) : undefined
    if (!entry) return false
    const print = typedPrint(box(userMessageText(message) ?? "", metadata))
    return print.hash === entry.hash && print.length === entry.length
  }
}

/** Registers the `prompt` hook. Call it before the modules that change a prompt (redact, credential capture). */
export function registerTypedLedger(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return ctx.session.hook("prompt", (event: unknown) => Effect.sync(() => notePrompt(event as PromptLike))) as Effect.Effect<void, never, Scope.Scope>
}

/** Test helper: forgets everything this process knows. */
export function resetTyped(): void {
  const state = cell()
  state.prompts = []
  state.attests = []
  state.unsaved = []
  state.typed.clear()
  state.windows.clear()
  state.newest.clear()
  files.clear()
}