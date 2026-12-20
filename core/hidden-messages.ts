/**
 * Mensajes visibles solo para la persona (el "synthetic + noReply" de OpenCode V1).
 *
 * En V2 no hay canal para pintar texto a la persona desde un plugin de servidor:
 * el `text` de un sintético va solo al modelo y la UI apenas pinta la `description`.
 * El camino inverso sí existe: un prompt (`POST /session/:id/prompt`) crea un mensaje
 * de tipo `user`, que TODAS las interfaces pintan entero, y su `metadata` se persiste
 * y llega al hook `session.context` pero nunca al proveedor (session.d.ts:22).
 *
 * Patrón (verificado en vivo 2026-12-08):
 *   1. Inyectar el aviso como prompt con `resume: false` y `metadata: { [HIDDEN_FLAG]: true }`.
 *      La persona lo ve en el chat; queda en la cola hasta la siguiente ejecución.
 *   2. Este hook quita esos mensajes del contexto en CADA petición al modelo:
 *      el agente no los recibe nunca.
 */

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { APEX_DELIVERED_META, hiddenPromptHashes, promptHash, recordApexPrompt } from "./apex-prompts.js"
import { registryDirectory } from "./registry.js"
import type { Scope } from "effect"

/** Marca en `metadata` del mensaje: visible para la persona, invisible para el modelo. */
export const HIDDEN_FLAG = "apexHidden"

/** Deja fuera del contexto los mensajes marcados. Devuelve cuántos quitó (para el log). */
export function dropHidden(messages: Array<{ metadata?: Record<string, unknown> }>): number {
  let removed = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.metadata?.[HIDDEN_FLAG] === true) {
      messages.splice(i, 1)
      removed++
    }
  }
  return removed
}

// --- Compaction checkpoint -------------------------------------------------------------------------------
//
// A summary compaction keeps its tail of recent messages as text: OpenCode (session/history.ts `withRecentText`)
// rebuilds it from the stored messages between `metadata.keepID` and the compaction, before any plugin hook runs,
// and renders it (session/runner/to-llm-message.ts) as `<recent-context>…</recent-context>` inside the checkpoint
// message's text. Those stored messages never pass through the hooks, so a person-only copy in the tail came back
// as a `[User]: …` line the model reads as the person's word. The hooks below receive that checkpoint message with
// `content` (what the model reads) and `metadata.recent` (the same string) already built, so the copies are
// removed from both on the request copy; stored messages are never written.
//
// A copy is recognised by the hash of its text (`promptHash`, as sayHidden records it with `hidden: true`) in the
// same session. Nothing else is removed: an entry that does not match by hash stays.

/** Opens and closes the recent part inside the checkpoint text (to-llm-message.ts). */
const RECENT_OPEN = "<recent-context>\n"
const RECENT_CLOSE = "\n</recent-context>"
/** What a person line starts with in the recent text (session/recent-text.ts `messageToText`). */
const USER_HEADER = "[User]: "
/**
 * What starts an entry of the recent text (recent-text.ts): entries are joined with a blank line, and lines inside
 * one entry with a single newline. A `[Tool result]`, `[Tool error]` or `[Attached …]` line is never first.
 */
const ENTRY_HEADERS = [USER_HEADER, "[Skill activated: ", "[Assistant]: ", "[Assistant tool call]: ", "[Synthetic context]: ", "[Shell]: "]

/** Splits the recent text into entries at each blank line that is followed by an entry header. Join with "\n\n" to undo. */
export function splitRecentEntries(recent: string): string[] {
  const entries: string[] = []
  let start = 0
  let from = 0
  for (;;) {
    const at = recent.indexOf("\n\n", from)
    if (at < 0) break
    if (ENTRY_HEADERS.some((header) => recent.startsWith(header, at + 2))) {
      entries.push(recent.slice(start, at))
      start = at + 2
    }
    from = at + 1
  }
  entries.push(recent.slice(start))
  return entries
}

/**
 * Removes the `[User]: …` entries whose text hashes into `hidden`, with their separator. Returns the text and the
 * hash of each entry removed; the text is the same string when nothing matched.
 */
export function stripHiddenEntries(
  recent: string,
  hidden: ReadonlySet<string>,
): { readonly text: string; readonly removed: readonly string[] } {
  if (hidden.size === 0) return { text: recent, removed: [] }
  const removed: string[] = []
  const kept = splitRecentEntries(recent).filter((entry) => {
    if (!entry.startsWith(USER_HEADER)) return true
    const hash = promptHash(entry.slice(USER_HEADER.length))
    if (!hidden.has(hash)) return true
    removed.push(hash)
    return false
  })
  return removed.length === 0 ? { text: recent, removed } : { text: kept.join("\n\n"), removed }
}

// Checkpoints stripped before, kept on disk so a checkpoint rendered again after a restart, after the prompt
// record's TTL or after its cap loses the same entries. Hashes only, never text.
export const CHECKPOINTS_FILE = "apex-checkpoints.json"
export const CHECKPOINTS_CAP = 200
export const CHECKPOINTS_TTL_MS = 90 * 24 * 60 * 60_000
/** `at` is refreshed on use, but a write that adds nothing waits this long. */
const CHECKPOINT_REFRESH_MS = 24 * 60 * 60_000

export interface CheckpointRecord {
  readonly id: string
  readonly sessionID: string
  readonly hashes: readonly string[]
  readonly at: number
}

function readCheckpoints(file: string, now: number): CheckpointRecord[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (entry): entry is CheckpointRecord =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as CheckpointRecord).id === "string" &&
        typeof (entry as CheckpointRecord).sessionID === "string" &&
        typeof (entry as CheckpointRecord).at === "number" &&
        Array.isArray((entry as CheckpointRecord).hashes) &&
        (entry as CheckpointRecord).hashes.every((hash) => typeof hash === "string") &&
        now - (entry as CheckpointRecord).at <= CHECKPOINTS_TTL_MS,
    )
  } catch {
    return []
  }
}

/** Hashes stripped from this checkpoint before (empty when unknown). */
export function checkpointHashes(dir: string, id: string, sessionID: string, now: number = Date.now()): Set<string> {
  const found = readCheckpoints(join(dir, CHECKPOINTS_FILE), now).find((entry) => entry.id === id && entry.sessionID === sessionID)
  return new Set(found?.hashes ?? [])
}

/**
 * Remembers what was stripped from a checkpoint. Writes only when the set grows (or the entry is a day old, to
 * refresh `at`); atomic, mode 0600; best effort: a failed write loses only the persistence.
 */
export function recordCheckpointStripped(
  dir: string,
  id: string,
  sessionID: string,
  hashes: readonly string[],
  now: number = Date.now(),
): void {
  try {
    const file = join(dir, CHECKPOINTS_FILE)
    const all = readCheckpoints(file, now)
    const index = all.findIndex((entry) => entry.id === id && entry.sessionID === sessionID)
    const previous = index >= 0 ? all[index] : undefined
    const merged = new Set([...(previous?.hashes ?? []), ...hashes])
    if (previous && merged.size === previous.hashes.length && now - previous.at < CHECKPOINT_REFRESH_MS) return
    if (index >= 0) all.splice(index, 1)
    all.push({ id, sessionID, hashes: [...merged], at: now })
    mkdirSync(dir, { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(all.slice(-CHECKPOINTS_CAP)), { mode: 0o600 })
    renameSync(tmp, file)
  } catch (error) {
    console.warn(`[apex.hidden] could not record a stripped checkpoint: ${String(error)}`)
  }
}

interface StripResult {
  readonly recent: string
  readonly count: number
}

interface HiddenCell {
  /** Per session: hashes of the person-only messages seen in this process, before they were dropped. */
  readonly seen: Map<string, Set<string>>
  /** Per session, checkpoint id and recent text: the stripped text, or null when nothing matched. Fixed once computed. */
  readonly results: Map<string, StripResult | null>
  /** Checkpoint ids already logged in this process. */
  readonly logged: Set<string>
  /** Strip steps that already warned in this process. */
  warned: Set<string>
}

const CELL = Symbol.for("apex.hidden.checkpoint.v1")
const SEEN_SESSIONS_CAP = 200
const SEEN_HASHES_CAP = 1000
const RESULTS_CAP = 200

function cell(): HiddenCell {
  const bag = globalThis as Record<symbol, HiddenCell | undefined>
  bag[CELL] ??= { seen: new Map(), results: new Map(), logged: new Set(), warned: new Set() }
  // A cell made by an older plugin instance (hot reload) may lack newer fields.
  bag[CELL]!.warned ??= new Set()
  return bag[CELL]!
}

/** Drops the oldest entries of an insertion-ordered collection past its cap. */
function bound<T>(collection: Map<string, T> | Set<string>, cap: number): void {
  while (collection.size > cap) {
    const oldest = collection.keys().next()
    if (oldest.done) return
    collection.delete(oldest.value)
  }
}

type RequestMessage = { id?: unknown; content?: unknown; text?: unknown; metadata?: Record<string, unknown> }

/** The text of a person-only message as the request carries it: one text part (or a string, or a stored `text`). */
function hiddenText(message: RequestMessage): string | undefined {
  if (typeof message.content === "string") return message.content
  if (Array.isArray(message.content)) {
    const parts = message.content as Array<{ type?: unknown; text?: unknown }>
    return parts.length === 1 && parts[0]?.type === "text" && typeof parts[0].text === "string" ? parts[0].text : undefined
  }
  return typeof message.text === "string" ? message.text : undefined
}

/** Remembers the hash of every person-only message in the request, before `dropHidden` removes them. */
function harvestHidden(sessionID: string, messages: ReadonlyArray<RequestMessage>): void {
  const state = cell()
  for (const message of messages) {
    if (message?.metadata?.[HIDDEN_FLAG] !== true) continue
    const text = hiddenText(message)
    if (text === undefined || text.trim() === "") continue
    let set = state.seen.get(sessionID)
    if (!set) {
      set = new Set()
      state.seen.set(sessionID, set)
      bound(state.seen, SEEN_SESSIONS_CAP)
    }
    set.add(promptHash(text))
    bound(set, SEEN_HASHES_CAP)
  }
}

const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32)

/**
 * Replaces each compaction checkpoint in the request that carries person-only `[User]` entries with a copy
 * without them: its text part (`content`) and `metadata.recent`. Untouched when nothing matches. Returns the
 * log lines to write (one per checkpoint per process). Never mutates a message: only the array element changes.
 */
export function stripCheckpoints(
  sessionID: string,
  messages: Array<RequestMessage>,
  dir: string = registryDirectory(),
  now: number = Date.now(),
): string[] {
  const state = cell()
  const logs: string[] = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    const recent = message?.metadata?.recent
    if (!message || typeof recent !== "string" || recent === "" || typeof message.id !== "string") continue
    const block = `${RECENT_OPEN}${recent}${RECENT_CLOSE}`
    const parts: Array<{ type?: unknown; text?: unknown }> | undefined = Array.isArray(message.content)
      ? (message.content as Array<{ type?: unknown; text?: unknown }>)
      : undefined
    const partIndex = parts
      ? parts.findIndex((part) => part?.type === "text" && typeof part.text === "string" && part.text.includes(block))
      : -1
    const whole = typeof message.content === "string" && message.content.includes(block)
    if (partIndex < 0 && !whole) continue

    const key = `${sessionID}\u0000${message.id}\u0000${digest(recent)}`
    let result = state.results.get(key)
    if (result === undefined) {
      const hidden = new Set<string>([
        ...(state.seen.get(sessionID) ?? []),
        ...hiddenPromptHashes(dir, sessionID, now),
        ...checkpointHashes(dir, message.id, sessionID, now),
      ])
      const stripped = stripHiddenEntries(recent, hidden)
      result = stripped.removed.length === 0 ? null : { recent: stripped.text, count: stripped.removed.length }
      state.results.set(key, result)
      bound(state.results, RESULTS_CAP)
      if (result) recordCheckpointStripped(dir, message.id, sessionID, stripped.removed, now)
    }
    if (result === null) continue

    const next = `${RECENT_OPEN}${result.recent}${RECENT_CLOSE}`
    const replace = (text: string): string => {
      const at = text.indexOf(block)
      return text.slice(0, at) + next + text.slice(at + block.length)
    }
    const content =
      parts && partIndex >= 0
        ? parts.map((part, index) => (index === partIndex ? { ...part, text: replace(part.text as string) } : part))
        : replace(message.content as string)
    messages[i] = { ...message, content, metadata: { ...message.metadata, recent: result.recent } }
    if (!state.logged.has(message.id)) {
      state.logged.add(message.id)
      bound(state.logged, RESULTS_CAP)
      logs.push(`[apex.hidden] checkpoint ${message.id}: removed ${result.count} person-only entries`)
    }
  }
  return logs
}

type HookEvent = { sessionID?: unknown; messages: Array<RequestMessage> }

/**
 * The checkpoint strip of one hook call: harvest the person-only hashes, then strip the checkpoints. Each step runs
 * in its own try/catch: a hook that throws ends the request in OpenCode, so a failure here falls back to the 2.2.0
 * behaviour (nothing stripped) with one warning per step per process. Never throws.
 */
function checkpointStep(event: HookEvent): { readonly logs: string[]; readonly warnings: string[] } {
  const sessionID = typeof event.sessionID === "string" ? event.sessionID : undefined
  const warnings: string[] = []
  if (!sessionID) return { logs: [], warnings }
  const attempt = <T,>(step: string, run: () => T, fallback: T): T => {
    try {
      return run()
    } catch (error) {
      const state = cell()
      if (!state.warned.has(step)) {
        state.warned.add(step)
        const reason = error instanceof Error ? error.message : String(error)
        warnings.push(`[apex.hidden] ${step} failed, person-only copies may reach the model as in 2.2.0: ${reason.slice(0, 200)}`)
      }
      return fallback
    }
  }
  // Before dropHidden: the hash of each person-only message, for the checkpoint that keeps it later.
  attempt("harvest", () => harvestHidden(sessionID, event.messages), undefined)
  const logs = attempt("checkpoint strip", () => stripCheckpoints(sessionID, event.messages), [] as string[])
  return { logs, warnings }
}

const logAll = (logs: readonly string[], warnings: readonly string[]) =>
  Effect.gen(function* () {
    // console.* no llega a opencode.log en modo servicio: usar Effect.log*.
    for (const line of warnings) yield* Effect.logWarning(line)
    for (const line of logs) yield* Effect.logInfo(line)
  })

/**
 * The checkpoint strip alone, as a `context` hook. index.ts registers it BEFORE redact: redact rewrites every string
 * of the request and encrypts each secret with a random IV, so the checkpoint text and `metadata.recent` stop being
 * identical and the strip would find nothing. `registerHiddenMessages` then runs with `contextStrip: false`.
 */
export function registerHiddenCheckpoint(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.session.hook("context", (event: HookEvent) =>
      Effect.sync(() => checkpointStep(event)).pipe(Effect.flatMap(({ logs, warnings }) => logAll(logs, warnings))),
    )
  })
}

/**
 * Registra el filtro del contexto. Inofensivo si nadie marca mensajes. `contextStrip: false` when
 * `registerHiddenCheckpoint` runs earlier for the `context` hook (it must not strip twice).
 */
export function registerHiddenMessages(
  ctx: Plugin.Context,
  options: { readonly contextStrip?: boolean } = {},
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    // `compaction`, `generate` y `title` también llevan `messages` (extienden
    // SessionContext/SessionRequest): sin filtrarlos, el texto oculto se colaría
    // en un resumen de compactación o en el título de la sesión.
    for (const hook of ["context", "compaction", "generate", "title"] as const) {
      const strip = hook !== "context" || options.contextStrip !== false
      yield* ctx.session.hook(hook, (event: HookEvent) =>
        Effect.sync(() => {
          const step = strip ? checkpointStep(event) : { logs: [], warnings: [] }
          // Always runs, whatever the strip did.
          const removed = dropHidden(event.messages)
          return { removed, ...step }
        }).pipe(
          Effect.flatMap(({ removed, logs, warnings }) =>
            Effect.gen(function* () {
              if (removed > 0) yield* Effect.logInfo(`[apex.hidden] ${removed} person-only message(s) filtered from ${hook}`)
              yield* logAll(logs, warnings)
            }),
          ),
        ),
      )
    }
    yield* Effect.logInfo("[apex.hidden] person-only message filter active")
  })
}

/**
 * Deja una respuesta de comando para la persona, sin despertar al agente: un prompt con
 * `resume: false` y la marca `HIDDEN_FLAG`. La UI lo pinta como burbuja de usuario, así que
 * el texto debe empezar por "[apex · …]" para distinguirlo de lo que escribe la persona.
 * Solo para respuestas a algo que la persona pidió (un comando, una respuesta a su formulario).
 * El estado automático (avisos, recuerdos, pasos pendientes) NO va aquí: llega al modelo por
 * core/notes.ts o por un sintético sin descripción, y la persona no ve burbuja.
 * Best-effort, como `say()` de ui.ts: un fallo se registra y no para el comando.
 */
export async function sayHidden(ctx: Plugin.Context, sessionID: string, text: string): Promise<void> {
  try {
    // Recorded before the call: the activity filter labels it [event], not [user] (core/apex-prompts.ts).
    recordApexPrompt(registryDirectory(), sessionID, text, Date.now(), { hidden: true })
    await Effect.runPromise(
      ctx.session.prompt({
        sessionID: sessionID as never,
        text,
        metadata: { [HIDDEN_FLAG]: true, [APEX_DELIVERED_META]: "note" },
        resume: false,
      } as never),
    )
  } catch (error) {
    console.error(`[apex.hidden] could not leave the message in the session: ${String(error)}`)
  }
}
