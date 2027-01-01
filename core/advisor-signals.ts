/**
 * Apex Advisor — señales y pistas (LEARN.md, «Pistas» y «Momentos de activación»).
 *
 * Todo en código, sobre los renglones ya filtrados de `core/activity.ts`:
 *   - detectar señales: error repetido, error seguido de su arreglo, corrección del usuario,
 *     «siempre» / «a partir de ahora», plan presentado, muchas llamadas sin avance, tarea nueva;
 *   - decidir si se puede dar una pista: intervalo mínimo, límite por sesión, sin repetir;
 *   - validar lo que el advisor manda con `apex_advisor_hint` (texto y fuente obligatorios).
 *
 * Una pista se entrega como sintético al final de la sesión de trabajo: no rompe la caché.
 */

import { shadow } from "./shadow.js"
import { createHash } from "node:crypto"
import { jaccard, relatedKey, titleWords, type RelatedHit } from "./related.js"
import { renderRecall } from "./wiki-recall.js"

export type Signal =
  | "error-repetido"
  | "error-y-arreglo"
  | "correccion"
  | "preferencia"
  | "plan"
  | "muchas-llamadas"
  | "tarea-nueva"
  | "choque"
  | "plan-desvio"

export const HINT_MAX_CHARS = 400
export const HINT_SOURCE_MAX_CHARS = 200
/** Jaccard por debajo del cual un mensaje del usuario es otra tarea. */
export const TOPIC_SHIFT = 0.2

const TOOL_RE = /^\[tool\] (\S+)(.*)$/
const USER_CORRECTION_RE = /^\[user\] (no\b|eso no\b|te dije\b|te lo dije\b|mal\b|incorrecto\b)/i
const USER_PREFERENCE_RE = /^\[user\] .*\b(siempre|a partir de ahora|de ahora en adelante|cada vez que)\b/i
const AGENT_PLAN_RE = /^\[agent\] .*\b(plan|pasos( a seguir)?)\s*:/i

export interface ToolRow {
  readonly name: string
  readonly status: "error" | "ok" | "other"
  readonly message: string
  readonly count: number
  /** Línea original sin el «×N» (para comparar llamadas idénticas). */
  readonly args: string
}

/** Lee un renglón `[tool] nombre args · estado[ · error] [×N]`. */
export function parseToolRow(line: string): ToolRow | undefined {
  const match = TOOL_RE.exec(line)
  if (!match) return undefined
  const name = match[1]!
  let rest = match[2] ?? ""
  let count = 1
  const grouped = / ×(\d+)$/.exec(rest)
  if (grouped) {
    count = Number(grouped[1])
    rest = rest.slice(0, grouped.index)
  }
  const errAt = rest.indexOf(" · error")
  if (errAt >= 0) {
    const after = rest.slice(errAt + " · error".length)
    const message = after.startsWith(" · ") ? after.slice(3) : ""
    return { name, status: "error", message, count, args: rest.slice(0, errAt) }
  }
  const ok = rest.endsWith(" · completed")
  return { name, status: ok ? "ok" : "other", message: "", count, args: rest.slice(0, rest.lastIndexOf(" · ")) }
}

export interface SignalOptions {
  /** Llamadas seguidas sin mensaje del usuario a partir de las que hay «muchas llamadas». */
  readonly manyCallsThreshold: number
}

/**
 * Señales presentes en los renglones nuevos de actividad. `tarea-nueva` no sale de aquí: lo
 * decide `topicShift` contra el tema guardado en la ficha.
 */
export function detectSignals(lines: readonly string[], options: SignalOptions): Signal[] {
  const found = new Set<Signal>()

  // Error repetido: mismo nombre y mismo mensaje, dos veces o más.
  const errorCounts = new Map<string, number>()
  // Error seguido de un acierto de la misma herramienta.
  const firstError = new Set<string>()
  let callsSinceUser = 0

  for (const line of lines) {
    if (line.startsWith("[user]")) {
      callsSinceUser = 0
      if (USER_CORRECTION_RE.test(line)) found.add("correccion")
      if (USER_PREFERENCE_RE.test(line)) found.add("preferencia")
      continue
    }
    if (line.startsWith("[agent]")) {
      if (AGENT_PLAN_RE.test(line)) found.add("plan")
      continue
    }
    const row = parseToolRow(line)
    if (!row) continue
    callsSinceUser += row.count
    if (row.status === "error") {
      const key = `${row.name}|${row.message}`
      errorCounts.set(key, (errorCounts.get(key) ?? 0) + row.count)
      firstError.add(row.name)
    } else if (row.status === "ok" && firstError.has(row.name)) {
      found.add("error-y-arreglo")
    }
  }

  for (const count of errorCounts.values()) if (count >= 2) found.add("error-repetido")
  if (callsSinceUser >= options.manyCallsThreshold) found.add("muchas-llamadas")
  return [...found]
}

/**
 * Tarea nueva: el primer mensaje del usuario de los renglones, si no se parece al tema de la
 * ficha (o no hay tema todavía). Devuelve el texto del mensaje, o undefined si es la misma tarea.
 */
export function topicShift(lines: readonly string[], topic: string | undefined): string | undefined {
  // A terse message ("ok", "aplica", "sigue": fewer than 2 title words) is never a topic change and
  // never rewrites the topic; the first substantive user message decides.
  let text: string | undefined
  for (const entry of lines) {
    // An unmarked message (the terminal client) names the task as well as a marked one: the topic authorises nothing.
    const label = ["[user] ", "[unmarked] "].find((known) => entry.startsWith(known))
    if (label === undefined) continue
    const candidate = entry.slice(label.length).trim()
    if (titleWords(candidate).size >= 2) {
      text = candidate
      break
    }
  }
  if (text === undefined) return undefined
  if (topic === undefined) return text
  return jaccard(titleWords(text), titleWords(topic)) < TOPIC_SHIFT ? text : undefined
}

// ---------------------------------------------------------------------------
// Pistas: límites, validación y formato
// ---------------------------------------------------------------------------

export interface HintPolicy {
  readonly minIntervalMs: number
  readonly maxPerSession: number
}

export interface HintState {
  readonly count: number
  readonly lastAt?: number
  readonly hashes: readonly string[]
}

/** Huella corta de una pista (para no repetirla). */
export function hintHash(text: string): string {
  return createHash("sha256").update(text.trim().toLowerCase()).digest("hex").slice(0, 16)
}

export type HintGate = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/** ¿Se puede dar esta pista ahora? Límite por sesión, intervalo mínimo y sin repetir. */
export function hintGate(state: HintState, text: string, policy: HintPolicy, now: number): HintGate {
  if (state.count >= policy.maxPerSession) return { ok: false, reason: `limit of ${policy.maxPerSession} hints per session` }
  if (state.lastAt !== undefined && now - state.lastAt < policy.minIntervalMs) {
    return { ok: false, reason: "minimum interval between hints not met" }
  }
  if (state.hashes.includes(hintHash(text))) return { ok: false, reason: "repeated hint" }
  return { ok: true }
}

/** Estado tras dar una pista. */
export function recordHint(state: HintState, text: string, now: number, cap: number): HintState {
  return {
    count: state.count + 1,
    lastAt: now,
    hashes: [...state.hashes, hintHash(text)].slice(-cap),
  }
}

export type HintInput = { readonly ok: true; readonly text: string; readonly source: string } | { readonly ok: false; readonly error: string }

/** Valida lo que manda el advisor: texto corto y una fuente concreta. */
export function validateHint(text: unknown, source: unknown): HintInput {
  const body = typeof text === "string" ? text.trim() : ""
  if (body.length === 0) return { ok: false, error: "text is required" }
  if (body.length > HINT_MAX_CHARS) return { ok: false, error: `text exceeds ${HINT_MAX_CHARS} characters` }
  const src = typeof source === "string" ? source.trim() : ""
  if (src.length === 0) return { ok: false, error: "source is required: a hint without a checkable source is not given" }
  if (src.length > HINT_SOURCE_MAX_CHARS) return { ok: false, error: `source exceeds ${HINT_SOURCE_MAX_CHARS} characters` }
  return { ok: true, text: body, source: src }
}

/** Hint as delivered to the work session: the shared recall renderer (core/wiki-recall.ts, §B5) in a shadow note. */
export function renderHint(text: string, source: string): string {
  return shadow(renderRecall([], [{ text, source }]))
}

export interface ReviewTriggers {
  /** Why the advisor is asked (empty: no review). */
  readonly signals: Signal[]
  /** Fingerprint of the clashing sessions, to remember once reviewed. */
  readonly clashKey?: string
  /** The plan slip key, to remember once reviewed. */
  readonly slipKey?: string
}

/**
 * Apex 2.2 (B6): the advisor reviews a session only for a clash or duplicated work (an ACTIVE related session
 * with an overlapping footprint, or on the same plan step) or for a plan slip (AdvisorPlan.slip). Corrections and
 * preferences are the learning pass's job; errors go to the recall. The same clashing set or slip is not reviewed twice.
 */
export function reviewTriggers(input: {
  readonly related: readonly RelatedHit[]
  readonly slip?: string
  readonly seenClash?: string
  readonly seenSlip?: string
}): ReviewTriggers {
  const clashing = input.related.filter((hit) => hit.active && (hit.shared.length > 0 || hit.planTie === "step"))
  const clashKey = clashing.length > 0 ? relatedKey(clashing) : undefined
  const slipKey = input.slip
  const signals: Signal[] = []
  if (clashKey !== undefined && clashKey !== input.seenClash) signals.push("choque")
  if (slipKey !== undefined && slipKey !== input.seenSlip) signals.push("plan-desvio")
  return { signals, ...(clashKey !== undefined ? { clashKey } : {}), ...(slipKey !== undefined ? { slipKey } : {}) }
}

/** Etiqueta legible de una señal, para la petición al advisor. */
export const SIGNAL_LABEL: Record<Signal, string> = {
  "error-repetido": "same tool error twice",
  "error-y-arreglo": "error, then its fix",
  correccion: "user correction",
  preferencia: "permanent preference (\"always\", \"from now on\")",
  plan: "plan before implementing",
  "muchas-llamadas": "many calls, no user message",
  "tarea-nueva": "new task or goal change",
  // The only reasons for a review since 2.2 (the rest are the learning pass's job, or B2's error recall).
  choque: "clash or duplicated work with another active session",
  "plan-desvio": "plan slip: skipped step, or step delivered out of order",
}

/**
 * ¿Se puede pedir otra revisión de fondo a este árbol? El límite es sobre las PETICIONES
 * (cada una cuesta un turno del advisor), no sobre las pistas dadas: una revisión que no da
 * pista también cuenta. `lastRequestAt` viene de la ficha (persistida en el registro).
 */
export function requestAllowed(lastRequestAt: number | undefined, now: number, minIntervalMs: number): boolean {
  return lastRequestAt === undefined || now - lastRequestAt >= minIntervalMs
}

/**
 * Las señales salen solo de los turnos de la RAÍZ: el trabajo de un subagente se revisa a
 * través de la raíz (su actividad ya está en el árbol). Evita que cada subagente dispare revisiones.
 */
export function isRootTurn(sessionID: string, rootID: string): boolean {
  return sessionID === rootID
}
