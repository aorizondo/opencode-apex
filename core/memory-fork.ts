/**
 * Apex learn — entrega de las notas de memoria a una copia desechable (`advisor.learn.deliver: "fork"`).
 *
 * With `"session"` the nudge and the dumps wake the root (advisor.ts, wakeAgent).
 * Con `"fork"` la nota va a una HIJA de la raíz, creada al momento y borrada al acabar: la raíz no
 * recibe ningún turno. La hija hereda el historial, así que el prefijo de caché es el mismo; por eso
 * no se cambian ni el agente ni el modelo ni las herramientas, y se restringe el permiso
 * (`forkPermission`, aplicado en advisor.ts): memoria y lectura, nada más.
 *
 * Flujo (deliverViaFork): POST fork → PATCH {archived, metadata.apexMemoryFork} → nota (resume) →
 * espera succeeded|failed de la hija (plazo FORK_TURN_TIMEOUT_MS) → DELETE, siempre. Best-effort: no lanza.
 *
 * Ejecutar: bun test/memory-fork.test.ts
 */

import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { pluginLog } from "./plugin-log.js"
import { sessionMetadata } from "./advisor-session.js"
import { isMemoryTool } from "./memory-track.js"
import { readServerPassword, resolveServerEndpoint } from "./server-endpoint.js"
import { forSentinel } from "./shadow.js"
import { isBridgeSession } from "./silent-sentinel.js"

/** Clave de metadata de la hija: nombra a la raíz cuyas escrituras de memoria cuenta. */
export const FORK_METADATA_KEY = "apexMemoryFork"
/**
 * Second mark of the copy that writes a held compaction summary (core/summary-fork.ts). It also carries FORK_METADATA_KEY, so
 * every exclusion of a memory copy (unwatched, no learning, no grants) holds for it; this one tells the permission hook the
 * copy may use NO tool at all, not even memory or read ones.
 */
export const SUMMARY_FORK_KEY = "apexCompactFork"
/** Plazo de la espera a que la hija termine su turno. */
export const FORK_TURN_TIMEOUT_MS = 3 * 60_000
/** Texto que lleva la hija delante de la nota (en inglés: lo lee el modelo). */
export const FORK_NOTE_HEAD =
  "Silent note: temporary clone of the session. Save only what is worth keeping, with memory tools; don't continue the task or touch files. Then end turn with zero text."
/** Herramientas de lectura que la hija puede usar. */
export const FORK_READ_TOOLS: readonly string[] = ["read", "glob", "grep", "list"]
/** Sandbox de OpenCode v2: por él llegan las herramientas de memoria; sus llamadas internas se evalúan aparte. */
export const FORK_RUNTIME_TOOL = "execute"

/** Where memory notes go: the root (`session`) or a throwaway copy (`fork`). */
export type NoteRoute = "session" | "fork"

/** Pura: solo el valor literal "fork" cambia la entrega; cualquier otra cosa es "session". */
export function noteRoute(deliver: unknown): NoteRoute {
  return deliver === "fork" ? "fork" : "session"
}

/**
 * Effective route for a session: "fork" only when the config asks for it AND the session uses the acp
 * bridge; any other provider gets "session" (no copy). Never throws.
 */
export async function effectiveRoute(ctx: Plugin.Context | undefined, deliver: unknown, sessionID: string): Promise<NoteRoute> {
  if (noteRoute(deliver) !== "fork") return "session"
  return (await isBridgeSession(ctx, sessionID)) ? "fork" : "session"
}

export interface ApiRequest {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE"
  readonly path: string
  readonly body?: unknown
}

/** Pura: ruta de una sesión en la API del servidor. */
export function sessionPath(sessionID: string): string {
  return `/api/session/${encodeURIComponent(sessionID)}`
}

/** Pura: crea la hija de la raíz, con todo su historial (cuerpo vacío). */
export function forkRequest(rootID: string): ApiRequest {
  return { method: "POST", path: `${sessionPath(rootID)}/fork`, body: {} }
}

/** Pura: archiva la hija (no sale en la lista) y la marca con la raíz a la que sirve. */
export function tagRequest(childID: string, rootID: string): ApiRequest {
  return { method: "PATCH", path: sessionPath(childID), body: { archived: true, metadata: { [FORK_METADATA_KEY]: rootID } } }
}

/** Pura: borra la hija al acabar. */
export function deleteRequest(childID: string): ApiRequest {
  return { method: "DELETE", path: sessionPath(childID) }
}

/**
 * Pura: texto que se envía a la hija: el encabezado propio y la nota. En una raíz del puente acp, el
 * encabezado pide la variante de centinela (U+200B en vez de «zero text», core/silent-sentinel.ts).
 */
export function forkNoteText(note: string, bridge = false): string {
  const head = bridge ? forSentinel(FORK_NOTE_HEAD) : FORK_NOTE_HEAD
  return `${head}\n\n${note}`
}

export type ForkPermission = "allow" | "deny"

/**
 * Pura: permiso de una herramienta dentro de una copia. Memoria (globs de learn.memoryTools), lectura
 * y el sandbox `execute`. Todo lo demás (edit, write, bash, subagentes, apex_plan_*…) se deniega, sin ask.
 */
export function forkPermission(action: string, memoryPatterns: readonly string[]): ForkPermission {
  if (action === FORK_RUNTIME_TOOL || FORK_READ_TOOLS.includes(action)) return "allow"
  return isMemoryTool(action, memoryPatterns) ? "allow" : "deny"
}

/** True when the session is the throwaway copy of a held compaction summary (never throws). */
export async function isSummaryFork(ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  return typeof (await sessionMetadata(ctx, sessionID))?.[SUMMARY_FORK_KEY] === "string"
}

/** Raíz a la que sirve una sesión copia, o undefined si no es una copia (o no se pudo leer). */
export async function memoryForkRoot(ctx: Plugin.Context, sessionID: string): Promise<string | undefined> {
  const root = (await sessionMetadata(ctx, sessionID))?.[FORK_METADATA_KEY]
  return typeof root === "string" && root.length > 0 ? root : undefined
}

export type ForkOutcome = "succeeded" | "failed" | "timeout" | "error"

/** Lo que el flujo necesita del mundo. La versión viva está en liveForkIO; los tests inyectan una falsa. */
export interface ForkIO {
  /** Llamada al servidor. Nunca lanza: `ok` false si falla. */
  request(method: ApiRequest["method"], path: string, body?: unknown): Promise<{ ok: boolean; json?: unknown }>
  /** Registra la espera del fin de turno de la hija. Debe hacerse ANTES de enviar la nota. */
  watchTurn(childID: string): { done: Promise<"succeeded" | "failed">; cancel(): void }
  /** Envía la nota a la hija con `resume: true`. */
  send(childID: string, text: string): Promise<boolean>
  /** ¿La raíz usa el puente acp? Opcional: sin él, la nota va con el encabezado normal. */
  isBridge?(rootID: string): Promise<boolean>
  log(level: "info" | "warn", text: string): void
  now(): number
}

function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

/**
 * Entrega una nota a una copia de la raíz y espera a que la copia la atienda. Siempre borra la copia
 * (también si falla o vence el plazo). Nunca lanza: devuelve el resultado para el log y los tests.
 */
export async function deliverViaFork(
  io: ForkIO,
  rootID: string,
  note: string,
  timeoutMs: number = FORK_TURN_TIMEOUT_MS,
): Promise<ForkOutcome> {
  const started = io.now()
  const elapsed = () => `${Math.round((io.now() - started) / 1000)} s`
  let childID: string | undefined
  let watch: { done: Promise<"succeeded" | "failed">; cancel(): void } | undefined
  try {
    const create = forkRequest(rootID)
    const created = await io.request(create.method, create.path, create.body)
    // El servidor responde con el sobre `{ data: Session.Info }`; la forma plana queda como respaldo.
    const body = created.json as { data?: { id?: unknown }; id?: unknown } | undefined
    const id = body?.data?.id ?? body?.id
    if (!created.ok || typeof id !== "string" || id.length === 0) {
      io.log("warn", `[apex.memory] fork of ${rootID}: copy not created (${elapsed()})`)
      return "error"
    }
    childID = id
    io.log("info", `[apex.memory] fork of ${rootID} → ${childID} created (${elapsed()})`)

    const tag = tagRequest(childID, rootID)
    if (!(await io.request(tag.method, tag.path, tag.body)).ok) {
      io.log("warn", `[apex.memory] ${childID}: could not mark as copy of ${rootID} (${elapsed()})`)
      return "error"
    }
    io.log("info", `[apex.memory] ${childID} marked as copy of ${rootID} (${elapsed()})`)

    watch = io.watchTurn(childID)
    const bridge = io.isBridge ? await io.isBridge(rootID) : false
    if (!(await io.send(childID, forkNoteText(note, bridge)))) {
      io.log("warn", `[apex.memory] ${childID}: could not send the note (${elapsed()})`)
      return "error"
    }
    io.log("info", `[apex.memory] note sent to ${childID} (${elapsed()})`)

    const outcome = await settleWithin(watch.done, timeoutMs)
    if (outcome === "succeeded") io.log("info", `[apex.memory] ${childID} finished its turn (${elapsed()})`)
    else if (outcome === "timeout") io.log("warn", `[apex.memory] ${childID} not finished after ${Math.round(timeoutMs / 1000)} s`)
    else io.log("warn", `[apex.memory] ${childID} finished with failure (${elapsed()})`)
    return outcome
  } catch (error) {
    io.log("warn", `[apex.memory] fork of ${rootID} failed: ${String(error)}`)
    return "error"
  } finally {
    watch?.cancel()
    if (childID !== undefined) {
      const drop = deleteRequest(childID)
      const gone = await io.request(drop.method, drop.path).then(
        (reply) => reply.ok,
        () => false,
      )
      io.log(gone ? "info" : "warn", `[apex.memory] ${childID} ${gone ? "deleted" : "could NOT be deleted"} (${elapsed()})`)
    }
  }
}

// ---------------------------------------------------------------------------
// Versión viva: servidor HTTP y eventos del bus
// ---------------------------------------------------------------------------

const WAIT_CELL = Symbol.for("apex.memory.fork.v1")
type Resolver = (outcome: "succeeded" | "failed") => void

/**
 * Esperas por sesión, en globalThis: el bus entrega cada evento a todas las instancias del plugin, y
 * la que espera puede no ser la que recibe el fin de turno.
 */
function waiters(): Map<string, Resolver> {
  const bag = globalThis as Record<symbol, Map<string, Resolver> | undefined>
  bag[WAIT_CELL] ??= new Map()
  return bag[WAIT_CELL]!
}

/**
 * Fin de ejecución de una sesión: resuelve la espera de su copia, si la hay. Idempotente. An interrupted copy
 * resolves as failed: its dump did not finish, and the wait must not stay open.
 */
export function settleForkTurn(sessionID: string, type: string): void {
  if (type !== "session.execution.succeeded" && type !== "session.execution.failed" && type !== "session.execution.interrupted") return
  const resolve = waiters().get(sessionID)
  if (!resolve) return
  waiters().delete(sessionID)
  resolve(type === "session.execution.succeeded" ? "succeeded" : "failed")
}

/** Llamada HTTP al propio servidor, con respuesta JSON. Nunca lanza. Also used by core/hold-compactor.ts. */
export async function serverRequest(
  ctx: Plugin.Context,
  method: ApiRequest["method"],
  path: string,
  body?: unknown,
  timeoutMs = 10_000,
): Promise<{ ok: boolean; json?: unknown }> {
  const endpoint = resolveServerEndpoint({ directory: ctx.location?.directory ?? process.cwd() })
  const password = readServerPassword(endpoint.auth.password)
  if (!endpoint.baseUrl || !password) return { ok: false }
  try {
    const response = await fetch(`${endpoint.baseUrl.replace(/\/+$/, "")}${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${endpoint.auth.username}:${password}`).toString("base64")}`,
        "content-type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return { ok: false }
    const text = await response.text()
    return { ok: true, json: text.length > 0 ? JSON.parse(text) : undefined }
  } catch {
    return { ok: false }
  }
}

/** La versión viva de ForkIO: servidor, bus y ctx.session.synthetic. */
export function liveForkIO(ctx: Plugin.Context): ForkIO {
  return {
    request: (method, path, body) => serverRequest(ctx, method, path, body),
    watchTurn(childID) {
      let resolve: Resolver = () => undefined
      const done = new Promise<"succeeded" | "failed">((r) => (resolve = r))
      waiters().set(childID, resolve)
      return {
        done,
        cancel: () => {
          if (waiters().get(childID) === resolve) waiters().delete(childID)
        },
      }
    },
    send: (childID, text) =>
      Effect.runPromise(
        ctx.session.synthetic({ sessionID: childID as never, text, resume: true } as never),
      ).then(
        () => true,
        () => false,
      ),
    isBridge: (rootID) => isBridgeSession(ctx, rootID),
    log: (level, text) => pluginLog(level, text),
    now: () => Date.now(),
  }
}
