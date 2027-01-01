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
 * The hook runs before apex captures a credential or redacts the text, so what it sees may hold a secret. Everything made from that text
 * stays in this process. Only when OpenCode has stored the message, and it still reads the same, is the message kept in
 * `<registry>/apex-typed.json`: its ID and a digest of the stored text, made with a random key of this install. Never a text or its length.
 * One set for every project's instance of the plugin.
 */

import { createHmac, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { flatText, typedPrint, type TypedPrint } from "../gui/typed-hash.js"
import { isApexOriginPrompt } from "./cred-capture.js"
import { userMessageText } from "./message-text.js"
import { maybeTheirs } from "./person-words.js"
import { registryDirectory, tryFileLock } from "./registry.js"
import { shownInWindow } from "./ui-presence.js"

export const TYPED_FILE = "apex-typed.json"
export const TYPED_KEY_FILE = "apex-typed.key"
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
/** A credential that apex captures from the box (core/cred-capture.ts): the message is stored without it, so there is nothing to recognise. */
const CAPTURED = "[secret:"
/** What OpenCode's own tools send first to a subagent they start. Anything else said to one may be the person. */
const SUBAGENT_START = /^You are a subagent (?:spawned by another session|started by a Code Mode script)\./
/** When to look whether a message is stored: one sent while the agent works can wait a long time. */
const LOOK_AFTER_MS = [500, 3_000, 10_000, 30_000, 60_000, 5 * 60_000, 30 * 60_000]

interface Half extends TypedPrint {
  readonly sessionID: string
  readonly at: number
}
/** A message a window vouched for, in this process. `kept`: it was seen stored with the same words. */
interface Vouched extends TypedPrint {
  readonly at: number
  kept?: boolean
}
/** One line of the file. `mac`: the digest of the stored text. */
interface Entry {
  readonly id: string
  readonly at: number
  readonly mac: string
}

export interface NewestPrompt {
  readonly at: number
  readonly messageID?: string
  /** A subagent start, or a child follow-up neither shown in a window nor attested: not known to be written by the person. */
  readonly start?: boolean
}

type Reader = () => Promise<readonly unknown[]>

interface Cell {
  prompts: (Half & { readonly messageID: string })[]
  attests: Half[]
  /** Matched in this process, by message ID. */
  readonly typed: Map<string, Vouched>
  /** Reads the stored messages of a session, by session. */
  readonly readers: Map<string, Reader>
  unsaved: Entry[]
  readonly windows: Map<string, number>
  /** Texts apex is about to send to a subagent it started, by session. */
  readonly tasks: Map<string, string>
  /** Sessions seen to be subagents in this process (a start prompt or a task came in for them). */
  readonly children: Set<string>
  /** Child sessions where a window vouched for a message: when it did. */
  readonly childTyped: Map<string, number>
  /** Per session: the last prompt not known to come from apex or an automation, as it came in. */
  readonly newest: Map<string, NewestPrompt>
}

const CELL = Symbol.for("apex.typed-ledger.v2")
function cell(): Cell {
  const holder = globalThis as Record<symbol, Cell | undefined>
  return (holder[CELL] ??= { prompts: [], attests: [], typed: new Map(), readers: new Map(), unsaved: [], windows: new Map(), tasks: new Map(), children: new Set(), childTyped: new Map(), newest: new Map() })
}

function capped<V>(map: Map<string, V>, max: number): void {
  while (map.size > max) map.delete(map.keys().next().value!)
}

// ---------------------------------------------------------------------------
// The two halves
// ---------------------------------------------------------------------------

const same = (a: Half, b: Half): boolean => a.sessionID === b.sessionID && a.hash === b.hash && a.length === b.length && Math.abs(a.at - b.at) <= MATCH_MS

function vouch(sessionID: string, messageID: string, print: TypedPrint, now: number, dir: string): void {
  const state = cell()
  state.typed.set(messageID, { length: print.length, hash: print.hash, at: now })
  capped(state.typed, TYPED_CAP)
  // A window vouches for it: even in a child session no window showed at the time, these are his words.
  if (state.children.has(sessionID)) {
    state.childTyped.set(sessionID, now)
    while (state.childTyped.size > SESSIONS_MAX) state.childTyped.delete(state.childTyped.keys().next().value!)
  }
  const read = state.readers.get(sessionID)
  if (read) look(messageID, read, dir)
}

/** Looks for the stored message, so that it is kept even when nobody asks about it before the next start. */
function look(messageID: string, read: Reader, dir: string, tries = 0): void {
  if (tries >= LOOK_AFTER_MS.length) return
  setTimeout(async () => {
    try {
      const entry = cell().typed.get(messageID)
      if (!entry || entry.kept) return
      const messages = await read().catch(() => [])
      const stored = (Array.isArray(messages) ? messages : []).find((message) => (message as { id?: unknown } | null)?.id === messageID)
      if (stored) typedPredicate(dir)(stored)
      else look(messageID, read, dir, tries + 1)
    } catch {
      // Best effort only: a later look, or the question about a quote, reads the stored messages again.
    }
  }, LOOK_AFTER_MS[tries]).unref?.()
}

/** apex is about to send this task to a subagent of a script (core/fanout.ts): the person did not write it. */
export function noteTask(sessionID: string, text: string): void {
  const { tasks } = cell()
  tasks.set(sessionID, text)
  capped(tasks, PENDING_MAX)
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
export function notePrompt(event: PromptLike, now: number = Date.now(), dir: string = registryDirectory(), read?: (sessionID: string) => Promise<readonly unknown[]>): void {
  try {
    const { sessionID, messageID } = event
    if (typeof sessionID !== "string" || isApexOriginPrompt(event as never)) return
    const text = typeof event.prompt?.text === "string" ? event.prompt.text : ""
    const state = cell()
    // Before asking whether it may be his: a message of an unknown sender approves nothing, and ends what he approved all the same.
    const start = SUBAGENT_START.test(text) || state.tasks.get(sessionID) === text
    state.tasks.delete(sessionID)
    if (start) {
      state.children.add(sessionID)
      while (state.children.size > SESSIONS_MAX) state.children.delete(state.children.values().next().value!)
    }
    // A follow-up to an existing subagent carries no "You are a subagent" line, and the orchestrator sends those. In a child session it
    // counts only when a window shows that child now (an attested one is noted in `vouch`). Root sessions keep today's rule: every message
    // that is not known to be apex's or an automation's counts.
    if (!state.children.has(sessionID) || start || shownInWindow(sessionID, now)) {
      if (!start || !state.newest.has(sessionID)) {
        state.newest.delete(sessionID)
        state.newest.set(sessionID, { at: now, ...(typeof messageID === "string" ? { messageID } : {}), ...(start ? { start } : {}) })
        capped(state.newest, SESSIONS_MAX)
      }
    }
    if (!maybeTheirs(event, text) || text.includes(CAPTURED)) return
    if (typeof messageID !== "string" || state.typed.has(messageID) || state.prompts.some((half) => half.messageID === messageID)) return
    const print = typedPrint(box(text, event.metadata))
    if (print.length === 0) return
    if (read) {
      state.readers.delete(sessionID)
      state.readers.set(sessionID, () => read(sessionID))
      capped(state.readers, SESSIONS_MAX)
    }
    const half = { sessionID, messageID, ...print, at: now }
    const at = state.attests.findIndex((other) => same(other, half))
    if (at >= 0) {
      state.attests.splice(at, 1)
      vouch(sessionID, messageID, print, now, dir)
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
    vouch(sessionID, prompt!.messageID, half, now, deps.dir ?? registryDirectory())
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
 * The last message that came into this session since this process started and is not known to come from apex or an automation, also one
 * still in the queue, which the context does not show yet.
 */
export const newestPrompt = (sessionID: string): NewestPrompt | undefined => cell().newest.get(sessionID)

/** The sessions where something may have been written by the person after `since`. */
export const writtenSince = (since: number): string[] => {
  const state = cell()
  const sessions = new Set([...state.newest].filter(([, prompt]) => !prompt.start && prompt.at > since).map(([sessionID]) => sessionID))
  for (const [sessionID, at] of state.childTyped) if (at > since) sessions.add(sessionID)
  return [...sessions]
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

const isEntry = (value: unknown): value is Entry => {
  const entry = value as Partial<Entry> | null
  return typeof entry === "object" && entry !== null && typeof entry.id === "string" && typeof entry.mac === "string" && typeof entry.at === "number"
}

const keys = new Map<string, Buffer>()
/** The key of the digests, made on first use. Whoever copies the file alone cannot try out texts against it. */
function keyOf(dir: string, make: boolean): Buffer | undefined {
  const known = keys.get(dir)
  if (known) return known
  const file = join(dir, TYPED_KEY_FILE)
  if (make) {
    mkdirSync(dir, { recursive: true })
    try {
      writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" })
    } catch {
      // There is one already, or nothing can be written: the read below tells.
    }
  }
  try {
    const text = readFileSync(file, "utf8")
    if (!/^[0-9a-f]{64}$/.test(text)) return undefined
    keys.set(dir, Buffer.from(text, "hex"))
  } catch {
    return undefined
  }
  return keys.get(dir)
}

const macOf = (key: Buffer, text: string): string => createHmac("sha256", key).update(flatText(text)).digest("hex")

/** The stored message reads as it was typed: nothing was taken out of it, and it may be kept. */
function keep(id: string, entry: Vouched, stored: string, dir: string): void {
  const key = keyOf(dir, true)
  if (!key) return
  entry.kept = true
  cell().unsaved.push({ id, at: entry.at, mac: macOf(key, stored) })
  setTimeout(() => saveTyped(dir), 0).unref?.()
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

/** Reads the ledger once: a message, as OpenCode stored it, counts when a window vouched for its ID and its words are still those. */
export function typedPredicate(dir: string = registryDirectory()): TypedPredicate {
  const onDisk = saved(dir)
  const live = cell().typed
  return (message) => {
    const { id, metadata } = (message ?? {}) as { id?: unknown; metadata?: unknown }
    if (typeof id !== "string") return false
    const text = box(userMessageText(message) ?? "", metadata)
    const vouched = live.get(id)
    if (vouched) {
      const print = typedPrint(text)
      if (print.hash !== vouched.hash || print.length !== vouched.length) return false
      if (!vouched.kept) keep(id, vouched, text, dir)
      return true
    }
    const entry = onDisk.get(id)
    const key = entry && keyOf(dir, false)
    return key !== undefined && macOf(key, text) === entry!.mac
  }
}

/** Registers the `prompt` hook. Call it before the modules that change a prompt (redact, credential capture). */
export function registerTypedLedger(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  const read = (sessionID: string) => Effect.runPromise(ctx.session.context({ sessionID: sessionID as never })) as Promise<readonly unknown[]>
  return ctx.session.hook("prompt", (event: unknown) => Effect.sync(() => notePrompt(event as PromptLike, Date.now(), registryDirectory(), read))) as Effect.Effect<void, never, Scope.Scope>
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
  state.readers.clear()
  state.tasks.clear()
  state.children.clear()
  state.childTyped.clear()
  files.clear()
  keys.clear()
}