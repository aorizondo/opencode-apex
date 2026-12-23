/**
 * apex plan — lista de tareas adjunta a un plan, mantenida por código.
 *
 * Diseño: docs/design/PLAN.md (fase 1). Decisiones clave:
 *   - El agente la registra UNA vez (`apex_plan_set`); después la mantiene apex
 *     leyendo las delegaciones del swarm, sin gastar turnos del modelo.
 *   - `build` marca el paso al delegar: la primera línea del encargo al
 *     subagente es `[step N]`. apex la lee en `tool.hook("execute.before")`
 *     sobre la herramienta `subagent` (fase 0: el hook ve el encargo entero;
 *     la salida de `execute.after` llega vacía, sin el ID de la hija).
 *   - La hija se enlaza por `parentID` cuando arranca (`execution.started`),
 *     porque el bus no emite `session.created` (fase 0).
 *   - El estado vive en el registro de la máquina (`core/registry.ts`), ligado
 *     al ID de la sesión RAÍZ: sobrevive a compactar, reiniciar y mover.
 *   - El bus entrega cada evento a TODAS las instancias del plugin (fase 0):
 *     un único dueño por proceso procesa los eventos (celda `Symbol.for`).
 *
 * Recitado (plan.recite, fase 2): el hook `context` añade el bloque al final de cada
 * petición de la raíz con plan activo, después de redact. Medida de caché en tour-stats
 * (módulo `plan`, ver PLAN.md «Medición»).
 */

import { shadow } from "./core/shadow.js"
import { commandArgument } from "./core/command-args.js"
import { noteFor } from "./core/silent-sentinel.js"
import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import { randomUUID } from "node:crypto"
import { accessSync, constants, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join } from "node:path"
import { Tool, type Plugin } from "@opencode/plugin/effect"
import { commitRecord, listRecords, notePlace, readRecord, type RootRecord } from "./core/registry.js"
import { resolveRootSessionID } from "./core/advisor-session.js"
import { APEX_DELIVERED_META, APEX_RECITE_META } from "./core/apex-prompts.js"
import { HIDDEN_FLAG, sayHidden } from "./core/hidden-messages.js"
import { sendNote, userTurn } from "./core/notes.js"
import {
  commandHead,
  linkSession,
  newProcesses,
  portsIn,
  processIdentity,
  processTable,
  recordProcess,
  taskProcesses,
  type TaskProcess,
} from "./core/plan-processes.js"
import { planFileFromWrite } from "./core/plan-path.js"
import { pluginLog } from "./core/plugin-log.js"
import { readServerPassword, resolveServerEndpoint, type ServerEndpoint } from "./core/server-endpoint.js"
import { currentServer } from "./core/ui-server.js"
import { firstUserText, formatRef, parseStepLine, parseVerdict, sumTokens, type Outcome } from "./core/metrics-ledger.js"
import { sharedTracker, type AttemptRef } from "./core/metrics-attempts.js"
import { runLinkHook } from "./core/explore.js"
import { planPanelUrl } from "./endpoints.js"
import { outboundRedact, redactHandler } from "./redact.js"
import { countStat, gaugeStat, statsRecording } from "./core/tour-stats.js"
import { clearOpenWork, collectOpenWork, flagForNote, openWorkFor, setOpenWork, takeFlag } from "./core/open-work.js"
import { serverRequest } from "./core/memory-fork.js"
import type { PanelBackend } from "./core/config.js"
import type { PlanDetail, PlanView, PlanViewDetail, PlanViewProcess, PlanViewStep } from "./rpc-ui.js"

// ---------------------------------------------------------------------------
// Formas
// ---------------------------------------------------------------------------

export type StepStatus = "pending" | "in-progress" | "delivered" | "blocked" | "failed" | "skipped"

export interface PlanStep {
  id: number
  title: string
  specialist?: string
  files?: string[]
  group?: string
  /** Paso padre (árbol de subpasos): el padre queda entregado cuando todos sus hijos lo están. */
  parent?: number
  /** Pasos que deben estar terminados antes de lanzar este (ver stepWaitingOn). */
  dependsOn?: number[]
  status: StepStatus
  childSessionID?: string
  /** Tipo del NEEDS cuando está bloqueado, o primera línea del fallo. */
  note?: string
  /** Primera vez que el paso pasa a en curso (ver timed). Planes viejos: ausente. */
  startedAt?: number
  /** Última vez que el paso se cerró (entregado, saltado o fallido); reabrirlo la borra. */
  finishedAt?: number
  /** Ms in `blocked` (NEEDS waits) already closed; wallMin subtracts them (see timed, wallMinutes). */
  blockedMs?: number
  /** Since when it is blocked; absent when not blocked. */
  blockedAt?: number
  /** Question Build put to the person (question tool) about this step: blocked on the person until answered. */
  question?: string
  /** done-when command and its result, for a step Build did itself (no subagent, so no attempt ledger). */
  verifiedNote?: string
  /** Current or last attempt (ID in the attempt ledger, core/metrics-ledger.ts). */
  attemptID?: string
  updatedAt: number
}

export interface PlanState {
  goal: string
  steps: PlanStep[]
  source?: string
  /** Fichero de detalle (Markdown con diseño y notas): el que escribió apex o `source` si es legible. */
  detailPath?: string
  version: number
  active: boolean
  createdAt: number
  updatedAt: number
  closedAt?: number
  /** Último ID repartido: los IDs son estables y no se reutilizan tras un remove. */
  lastID?: number
  /** Pasos abiertos ya avisados al quedar idle: solo se avisa de los que no están aquí (ver freshOpenIDs). */
  noticedOpen?: number[]
  /** Versión anterior: huella del último aviso. Solo se lee para migrar (ver noticedOpenIDs); ya no se escribe. */
  closeNoticeHash?: string
}

/** Freno al delegar un paso con dependencias sin terminar (plan.dependencies en config.ts). */
export type DependencyMode = "warn" | "block" | "off"

/** Recitado del plan en cada petición (plan.recite en config.ts): siempre, tras compactar o nunca. */
export type ReciteMode = "always" | "after-compaction" | "off"

/** Recitado por defecto (cambio 5 de 2.1): solo tras compactar. El config.ts de la versión lo fija igual. */
export const RECITE_DEFAULT: ReciteMode = "after-compaction"

/** Turnos de la raíz sin ninguna delegación tras los que se recuerda actualizar el plan (plan.reminderEvery). 0 = nunca. */
export const REMINDER_DEFAULT = 6

/** Un paso en curso sin cambios desde hace este tiempo es «viejo» (aviso con el mensaje de la persona). */
export const STALE_MS = 30 * 60_000

export interface PlanConfig {
  /** Con un plan de estos pasos o más, el agente registra la lista (lo usa el prompt). */
  minSteps?: number
  /** Nota al quedar ociosa la raíz con pasos sin terminar. */
  closeCheck?: boolean
  /** Qué hacer al delegar un paso que espera a otros: avisar (por defecto), bloquear o nada. */
  dependencies?: DependencyMode
  /** Bloque del plan añadido al final de cada petición de la raíz (docs/design/PLAN.md, «Repetir el objetivo»). */
  recite?: ReciteMode
  /** Turnos de la raíz sin delegar nada, con plan abierto, tras los que se recuerda el plan (0 = nunca). */
  reminderEvery?: number
  /** Tablero: el `.md` que Plan escribe en `<proyecto>/.opencode/plan` o en la de HOME es el detalle del plan (plan-path.ts). */
  projectDir?: boolean
}

/** Estados que cuentan como terminados para dependencias y padres. Fallido o bloqueado no lo son. */
export const isFinished = (status: StepStatus): boolean => status === "delivered" || status === "skipped"

/** Estados que cierran un paso para los tiempos (no solo los terminados: también fallido). */
const closesStep = (status: StepStatus): boolean => status === "delivered" || status === "skipped" || status === "failed"

/**
 * Sella los tiempos de un paso que pasa a `status`: `startedAt` la primera vez que va a en curso
 * (no se pisa), `finishedAt` al cerrarse. Reabrir (pendiente, bloqueado, en curso) borra `finishedAt`
 * y conserva `startedAt`. Devuelve un paso nuevo; no muta.
 */
export function timed(step: PlanStep, status: StepStatus, now: number): PlanStep {
  // `step.status` is the previous state: a caller that already changed the step must pass the previous one.
  const { startedAt, finishedAt: _finishedAt, blockedAt, ...rest } = step
  const out: PlanStep = { ...rest, status }
  const began = status === "in-progress" ? (startedAt ?? now) : startedAt
  if (began !== undefined) out.startedAt = began
  if (closesStep(status)) out.finishedAt = now
  if (status === "blocked") out.blockedAt = step.status === "blocked" ? (blockedAt ?? now) : now
  else if (step.status === "blocked" && blockedAt !== undefined) out.blockedMs = (step.blockedMs ?? 0) + Math.max(0, now - blockedAt)
  return out
}

/**
 * Minutes of a step waiting on the person: finishedAt − startedAt − blockedMs (METRICS.md §6).
 * Undefined if the step is not closed or has no start (old plans).
 */
export function wallMinutes(step: PlanStep | undefined): number | undefined {
  if (step?.startedAt === undefined || step.finishedAt === undefined) return undefined
  return Math.max(0, (step.finishedAt - step.startedAt - (step.blockedMs ?? 0)) / 60_000)
}

/** ¿apex_plan_set debe rechazar? Solo si hay un plan activo con algún paso sin terminar. */
export function planSetBlocked(existing: PlanState | undefined): boolean {
  return existing?.active === true && existing.steps.some((step) => !isFinished(step.status))
}

// ---------------------------------------------------------------------------
// Funciones puras (testeables sin ctx)
// ---------------------------------------------------------------------------

/** `[step N]` en la primera línea no vacía del encargo. */
export function parseStepMark(prompt: string): number | null {
  const firstLine = String(prompt ?? "")
    .split("\n")
    .find((line) => line.trim().length > 0)
  const match = firstLine?.match(/^\s*\[step\s+(\d+)\]/i)
  if (!match) return null
  const n = Number(match[1])
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * Bloque `NEEDS` del informe de un subagente (formato de swarm-prompts.ts):
 *   NEEDS\n kind: research | user | permission | scope …
 * Devuelve el `kind`, o null si no hay bloque.
 */
export function parseNeeds(text: string): string | null {
  const match = String(text ?? "").match(/(?:^|\n)[ \t]*NEEDS[ \t]*\r?\n[\s\S]{0,400}?kind:[ \t]*([a-z]+)/i)
  const kind = match?.[1]
  return kind ? kind.toLowerCase() : null
}

export interface PlanStepInput {
  title: string
  specialist?: string
  files?: string[]
  group?: string
  /** Posición (1..n) del paso padre en esta misma lista. */
  parent?: number
  /** Posiciones (1..n) de los pasos que deben terminar antes. */
  dependsOn?: number[]
}

/**
 * Forma del árbol de pasos: ids existentes, sin autorreferencias y sin ciclos en el grafo de
 * espera (dependencias, y padre → hijos). Devuelve el motivo del primer error, o null si es válido.
 */
export function checkTree(steps: PlanStep[]): string | null {
  const ids = new Set<number>()
  for (const step of steps) {
    if (ids.has(step.id)) return `step ${step.id} is duplicated`
    ids.add(step.id)
  }
  // Grafo de espera: X → lo que X espera. Un padre espera a sus hijos; un paso, a sus dependencias.
  const waits = new Map<number, number[]>(steps.map((step) => [step.id, []]))
  for (const step of steps) {
    if (step.parent !== undefined) {
      if (step.parent === step.id) return `step ${step.id} cannot be its own parent`
      if (!ids.has(step.parent)) return `step ${step.id} has parent step ${step.parent}, which does not exist`
      waits.get(step.parent)?.push(step.id)
    }
    for (const dep of step.dependsOn ?? []) {
      if (dep === step.id) return `step ${step.id} cannot depend on itself`
      if (!ids.has(dep)) return `step ${step.id} depends on step ${dep}, which does not exist`
      waits.get(step.id)?.push(dep)
    }
  }
  const state = new Map<number, "open" | "done">()
  const visit = (id: number): number | undefined => {
    const seen = state.get(id)
    if (seen === "done") return undefined
    if (seen === "open") return id
    state.set(id, "open")
    for (const next of waits.get(id) ?? []) {
      const hit = visit(next)
      if (hit !== undefined) return hit
    }
    state.set(id, "done")
    return undefined
  }
  for (const step of steps) {
    const hit = visit(step.id)
    if (hit !== undefined) return `dependency or parent cycle at step ${hit}`
  }
  return null
}

export function createPlan(
  input: { goal: string; steps: PlanStepInput[]; source?: string },
  now: number = Date.now(),
): PlanState {
  const steps: PlanStep[] = input.steps.map((step, index) => ({
    id: index + 1,
    title: step.title,
    ...(step.specialist ? { specialist: step.specialist } : {}),
    ...(step.files?.length ? { files: step.files } : {}),
    ...(step.group ? { group: step.group } : {}),
    ...(step.parent !== undefined ? { parent: step.parent } : {}),
    ...(step.dependsOn?.length ? { dependsOn: step.dependsOn } : {}),
    status: "pending",
    updatedAt: now,
  }))
  return {
    goal: input.goal,
    steps,
    ...(input.source ? { source: input.source } : {}),
    version: 1,
    active: true,
    createdAt: now,
    updatedAt: now,
    lastID: steps.length,
  }
}

/**
 * Regla del padre: un paso con hijos queda entregado cuando todos sus hijos están terminados, y
 * vuelve a pendiente si alguno se reabre (un padre no queda entregado con hijos abiertos).
 * Repite hasta estabilizar, para los padres de padres.
 */
export function settleParents(steps: PlanStep[], now: number): PlanStep[] {
  let out = steps
  for (let pass = 0; pass <= steps.length; pass++) {
    let changed = false
    out = out.map((step) => {
      const children = out.filter((child) => child.parent === step.id)
      if (children.length === 0) return step
      const allDone = children.every((child) => isFinished(child.status))
      if (allDone && (step.status === "pending" || step.status === "in-progress" || step.status === "blocked")) {
        changed = true
        return timed({ ...step, updatedAt: now }, "delivered", now)
      }
      if (!allDone && step.status === "delivered") {
        changed = true
        return timed({ ...step, updatedAt: now }, "pending", now)
      }
      return step
    })
    if (!changed) break
  }
  return out
}

/** Parche de un paso; devuelve un plan nuevo (no muta). Pasos desconocidos se ignoran. */
export function patchStep(plan: PlanState, id: number, patch: Partial<PlanStep>, now: number = Date.now()): PlanState {
  let touched = false
  const steps = plan.steps.map((step) => {
    if (step.id !== id) return step
    touched = true
    const merged: PlanStep = { ...step, ...patch, id: step.id, updatedAt: now }
    // timed receives the previous state (not the new one): this counts the blocked time on exit.
    return patch.status !== undefined && patch.status !== step.status ? timed({ ...merged, status: step.status }, merged.status, now) : merged
  })
  return touched ? { ...plan, steps: settleParents(steps, now), updatedAt: now } : plan
}

/**
 * Red de seguridad de los tiempos: un cambio de estado que no pasa por patchStep (p. ej. `skipped` de
 * `applyApproval`, core/ui-forms.ts) se sella aquí, en commitPlan. Un paso cuyos tiempos cambiaron en
 * este mismo commit ya lo selló patchStep y se respeta. Devuelve el plan nuevo; no muta.
 */
export function stampTransitions(before: PlanState | undefined, after: PlanState, now: number): PlanState {
  const prev = new Map((before?.steps ?? []).map((step) => [step.id, step]))
  let changed = false
  const steps = after.steps.map((step) => {
    const old = prev.get(step.id)
    if (!old || old.status === step.status) return step
    if (old.startedAt !== step.startedAt || old.finishedAt !== step.finishedAt) return step
    changed = true
    return timed({ ...step, status: old.status }, step.status, now)
  })
  return changed ? { ...after, steps } : after
}

/**
 * Pasos que `id` espera, ordenados: sus dependencias sin terminar y sus hijos sin terminar
 * (un padre espera a sus hijos igual que un paso a sus dependencias). Vacío = lanzable.
 */
export function stepWaitingOn(plan: PlanState, id: number): number[] {
  const step = plan.steps.find((s) => s.id === id)
  if (!step) return []
  const open = new Set<number>()
  for (const dep of step.dependsOn ?? []) {
    const target = plan.steps.find((s) => s.id === dep)
    if (target && !isFinished(target.status)) open.add(dep)
  }
  for (const child of plan.steps) if (child.parent === id && !isFinished(child.status)) open.add(child.id)
  return [...open].sort((a, b) => a - b)
}

/** Hojas lanzables: pendientes que no esperan a nadie. Un padre con hijos abiertos no está aquí. */
export function readySteps(plan: PlanState): number[] {
  return plan.steps
    .filter((step) => step.status === "pending" && stepWaitingOn(plan, step.id).length === 0)
    .map((step) => step.id)
    .sort((a, b) => a - b)
}

/**
 * Pasos en orden de vista: cada hijo justo tras su padre, con su profundidad. Los hijos y las
 * raíces siguen el orden del array (el de posición del plan), así que un plan plano sale igual.
 * Un padre que no existe hace de raíz; un ciclo no se recorre dos veces.
 */
export function orderedSteps(plan: PlanState): { step: PlanStep; depth: number }[] {
  const ids = new Set(plan.steps.map((step) => step.id))
  const out: { step: PlanStep; depth: number }[] = []
  const seen = new Set<number>()
  const walk = (step: PlanStep, depth: number): void => {
    if (seen.has(step.id)) return
    seen.add(step.id)
    out.push({ step, depth })
    for (const child of plan.steps) if (child.parent === step.id) walk(child, depth + 1)
  }
  for (const step of plan.steps) if (step.parent === undefined || !ids.has(step.parent)) walk(step, 0)
  for (const step of plan.steps) walk(step, 0)
  return out
}

/**
 * Freno al delegar un paso con dependencias sin terminar. `block` falla la llamada, `warn` la deja
 * pasar con un aviso, `off` no hace nada. Función pura: la decide el gancho execute.before.
 */
export function delegationVerdict(
  mode: DependencyMode,
  step: number,
  waitingOn: number[],
): { action: "pass" } | { action: "warn" | "block"; text: string } {
  if (mode === "off" || waitingOn.length === 0) return { action: "pass" }
  const base = `[apex · plan] step ${step} waits on: ${waitingOn.join(", ")} (unfinished)`
  if (mode === "block") return { action: "block", text: base }
  return { action: "warn", text: shadow(`${base}. Delegating anyway; check order.`) }
}

// ---------------------------------------------------------------------------
// Deriva (cambio 5 de 2.1): avisos que viajan con el siguiente turno, nunca despiertan al modelo
// ---------------------------------------------------------------------------

/** Cuentas de la raíz para los avisos de deriva (ver register: un registro por raíz, en memoria). */
export interface DriftState {
  /** Delegaciones desde la última actualización del plan. */
  delegations: number
  /** Cuenta de delegaciones a la que vuelve a avisar: 2, 4, 8… (retroceso). */
  nextNudge: number
  /** Turnos de la raíz desde que se registró el plan. */
  turns: number
  /** Alguna delegación desde que se registró el plan. */
  delegated: boolean
}

export const freshDrift = (): DriftState => ({ delegations: 0, nextNudge: 2, turns: 0, delegated: false })

/** Una delegación más. True cuando toca el aviso B; el umbral se duplica (retroceso mientras dure). */
export function countDelegation(drift: DriftState): boolean {
  drift.delegations++
  drift.delegated = true
  if (drift.delegations < drift.nextNudge) return false
  drift.nextNudge *= 2
  return true
}

/** El plan se actualizó: se reinicia la cuenta de avisos (no la de «nunca delegó»). */
export function planUpdatedDrift(drift: DriftState): void {
  drift.delegations = 0
  drift.nextNudge = 2
}

/** Un turno de la raíz con plan abierto. True si toca recordar el plan (aviso C): nunca delegó y cada `every` turnos. */
export function countTurn(drift: DriftState, every: number): boolean {
  drift.turns++
  return every > 0 && !drift.delegated && drift.turns % every === 0
}

const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().split(/[^a-z0-9áéíóúüñ]+/).filter((word) => word.length > 3))

/**
 * Paso al que mapear una delegación sin `[step N]`: exactamente uno pendiente y listo, del mismo
 * especialista, que comparte alguna palabra del título con el encargo. Si no hay exactamente uno, undefined.
 */
export function mapUnmarked(plan: PlanState, agent: string | undefined, brief: string): number | undefined {
  const ready = new Set(readySteps(plan))
  const briefWords = wordsOf(brief)
  const hits = plan.steps.filter(
    (step) =>
      ready.has(step.id) &&
      step.specialist !== undefined &&
      step.specialist === agent &&
      [...wordsOf(step.title)].some((word) => briefWords.has(word)),
  )
  return hits.length === 1 ? hits[0]!.id : undefined
}

/** Pasos en curso sin actualizar desde hace `STALE_MS`: se citan al llegar un mensaje de la persona. */
export function staleSteps(plan: PlanState, now: number): number[] {
  return plan.steps
    .filter((step) => step.status === "in-progress" && now - step.updatedAt >= STALE_MS)
    .map((step) => step.id)
}

/** Texto de la pregunta de la tool `question` (campo `question` o el primero de `questions`), en una línea. */
export function questionSummary(input: unknown): string {
  const raw = input as { question?: unknown; questions?: { question?: unknown }[] } | undefined
  const text = typeof raw?.question === "string" ? raw.question : typeof raw?.questions?.[0]?.question === "string" ? raw.questions[0].question : ""
  return oneLine(text).slice(0, 120)
}

/** Pasos que una pregunta nombra («step 3», «paso 3»), que existan en el plan. */
export function stepsNamedIn(text: string, plan: PlanState): number[] {
  const ids = new Set(plan.steps.map((step) => step.id))
  const out = new Set<number>()
  for (const match of text.matchAll(/\b(?:step|paso)\s+(\d+)\b/gi)) {
    const id = Number(match[1])
    if (ids.has(id)) out.add(id)
  }
  return [...out].sort((a, b) => a - b)
}

export interface PlanUpdate {
  goal?: string
  set?: {
    id: number
    status?: StepStatus
    title?: string
    note?: string
    specialist?: string
    /** Nuevo padre; null lo quita (el paso pasa a raíz). */
    parent?: number | null
    /** Nuevas dependencias; [] las quita. */
    dependsOn?: number[]
    /** Step delivered and checked: the done-when command passed on the first try (attempt ledger). */
    verified?: boolean
    /** done-when command and its result. */
    verifiedNote?: string
    /** Step approach and pitfalls, ≤ 300 characters. */
    closeNote?: string
  }[]
  /**
   * Pasos nuevos. `parent` y `dependsOn` apuntan a IDs existentes o a los propios pasos nuevos de
   * este mismo `add`, que reciben IDs consecutivos desde lastID + 1 (en el mismo orden).
   */
  add?: { title: string; specialist?: string; after?: number; parent?: number; dependsOn?: number[] }[]
  remove?: number[]
  /** Detalle en Markdown: sustituye el contenido del fichero de detalle (ver writePlanDetail). */
  detail?: string
}

/**
 * Cambio del plan pedido por el modelo (`apex_plan_update`): sube la versión. Quitar un paso
 * suelta a sus hijos (pasan a raíz) y quita las dependencias que lo nombraban.
 */
export function applyUpdate(plan: PlanState, update: PlanUpdate, now: number = Date.now()): PlanState {
  let next: PlanState = { ...plan }
  if (typeof update.goal === "string" && update.goal.trim()) next.goal = update.goal.trim()
  for (const patch of update.set ?? []) {
    // Verification fields go to the attempt ledger (plan.ts, apex_plan_update), not to the step. The
    // done-when note also stays on the step: a step Build did itself has no attempt to hold it.
    const { id, parent, dependsOn, verified: _verified, verifiedNote, closeNote: _closeNote, ...rest } = patch
    const links: Partial<PlanStep> = {
      // 0 o null quitan el padre (la tool usa 0: un tipo ["integer","null"] lo rechazan algunos proveedores).
      ...(parent !== undefined ? { parent: parent ? parent : undefined } : {}),
      ...(dependsOn !== undefined ? { dependsOn } : {}),
      ...(verifiedNote ? { verifiedNote } : {}),
    }
    next = patchStep(next, id, { ...rest, ...links }, now)
  }
  if (update.remove?.length) {
    const drop = new Set(update.remove)
    const steps = next.steps
      .filter((step) => !drop.has(step.id))
      .map((step) => {
        const parentGone = step.parent !== undefined && drop.has(step.parent)
        const depsGone = step.dependsOn?.some((dep) => drop.has(dep)) ?? false
        if (!parentGone && !depsGone) return step
        const { parent: _parent, dependsOn: _dependsOn, ...rest } = step
        const deps = step.dependsOn?.filter((dep) => !drop.has(dep)) ?? []
        return {
          ...rest,
          ...(!parentGone && step.parent !== undefined ? { parent: step.parent } : {}),
          ...(deps.length ? { dependsOn: deps } : {}),
        }
      })
    next = { ...next, steps }
  }
  // Several items with the same `after` keep their order: each goes right after the one added last for it.
  const lastAfter = new Map<number, number>()
  for (const added of update.add ?? []) {
    const id = Math.max(next.lastID ?? 0, ...next.steps.map((step) => step.id)) + 1
    next = { ...next, lastID: id }
    const step: PlanStep = {
      id,
      title: added.title,
      ...(added.specialist ? { specialist: added.specialist } : {}),
      ...(added.parent !== undefined ? { parent: added.parent } : {}),
      ...(added.dependsOn?.length ? { dependsOn: added.dependsOn } : {}),
      status: "pending",
      updatedAt: now,
    }
    const anchor = added.after !== undefined ? (lastAfter.get(added.after) ?? added.after) : undefined
    if (added.after !== undefined) lastAfter.set(added.after, id)
    const at = anchor !== undefined ? next.steps.findIndex((s) => s.id === anchor) + 1 : next.steps.length
    const steps = [...next.steps]
    steps.splice(at <= 0 ? steps.length : at, 0, step)
    next = { ...next, steps }
  }
  next = { ...next, steps: settleParents(next.steps, now) }
  // La lista se cierra sola al entregarse todo (ver experimental.idle). Si el
  // update deja trabajo abierto, se reactiva: un plan inactivo no recibe
  // delegaciones marcadas ni aparece en /apex-plan, y el trabajo nuevo quedaría sin seguir.
  const reopen = next.steps.some((step) => step.status === "pending" || step.status === "in-progress")
  if (!next.active && reopen) {
    const { closedAt: _closedAt, ...open } = next
    next = { ...open, active: true }
  }
  return { ...next, version: plan.version + 1, updatedAt: now }
}

const ICONS: Record<StepStatus, string> = {
  pending: "·",
  "in-progress": "▶",
  delivered: "✓",
  blocked: "⏸",
  failed: "✗",
  skipped: "–",
}

/** Some step has a parent or dependencies: only then do views add indentation and «Ready». */
const hasTree = (plan: PlanState): boolean => plan.steps.some((step) => step.parent !== undefined || (step.dependsOn?.length ?? 0) > 0)

/** «· waits on: 3, 5» for a pending step that waits on others; empty otherwise. */
const waitSuffix = (plan: PlanState, step: PlanStep): string => {
  if (step.status !== "pending") return ""
  const waiting = stepWaitingOn(plan, step.id)
  return waiting.length ? ` · waits on: ${waiting.join(", ")}` : ""
}

/** The plan as text: /apex-plan, the person's view and `apex_plan_get.rendered` (model). */
export function renderPlan(plan: PlanState): string {
  const lines = [`[apex · plan v${plan.version}] Goal: ${plan.goal}`]
  for (const { step, depth } of orderedSteps(plan)) {
    const who = step.specialist ? ` (${step.specialist})` : ""
    const child = step.childSessionID ? ` · ${step.childSessionID}` : ""
    const note = step.note ? ` · ${step.note}` : ""
    lines.push(`${"  ".repeat(depth)}${ICONS[step.status]} ${step.id} ${step.title}${who}${step.status === "in-progress" ? child : note}${waitSuffix(plan, step)}`)
  }
  if (hasTree(plan)) {
    const ready = readySteps(plan)
    if (ready.length) lines.push(`Ready: ${ready.join(", ")}`)
  }
  return lines.join("\n")
}

/** Same text for the model. */
export const renderPlanForModel = renderPlan

/** Techo de líneas del bloque recitado (PLAN.md, «Repetir el objetivo»). */
export const RECITE_MAX_LINES = 10

const clip = (text: string, max = 120): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/**
 * The block `plan.recite` adds at the end of a primary session's model request: the goal, then the open
 * steps. With a long plan, the finished steps fold into one line. At most `maxLines` lines. Pure.
 */
export function reciteBlock(plan: PlanState, maxLines = RECITE_MAX_LINES): string {
  const goal = shortGoal(oneLine(plan.goal.split("\n").find((line) => line.trim().length > 0) ?? plan.goal), 160)
  const head = `[apex · plan v${plan.version}] Goal: ${goal}`
  const ordered = orderedSteps(plan)
  const line = ({ step, depth }: { step: PlanStep; depth: number }): string => {
    const who = step.specialist ? ` (${step.specialist})` : ""
    const tail =
      step.status === "in-progress" && step.childSessionID
        ? ` · ${step.childSessionID}`
        : step.status === "blocked"
          ? ` · NEEDS ${step.note ?? "user"}`
          : step.status === "failed"
            ? " · failed"
            : ""
    return `${"  ".repeat(depth)}${ICONS[step.status]} ${step.id} ${clip(oneLine(step.title))}${who}${tail}`
  }
  if (1 + ordered.length <= maxLines) return [head, ...ordered.map(line)].join("\n")
  const lines = [head]
  const done = ordered.filter(({ step }) => isFinished(step.status))
  const open = ordered.filter(({ step }) => !isFinished(step.status))
  if (done.length) lines.push(`✓ done: ${done.map(({ step }) => step.id).join(", ")}`)
  const room = maxLines - lines.length
  if (open.length <= room) lines.push(...open.map(line))
  else {
    lines.push(...open.slice(0, room - 1).map(line))
    lines.push(`… ${open.length - (room - 1)} more open`)
  }
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Vista para el advisor (PLAN.md, «Para el advisor»): objetivo y paso actual, en pocas líneas
// ---------------------------------------------------------------------------

/** Techo del texto del plan que recibe el advisor (caracteres). Cuenta dentro de feed.maxPermissionChars / maxChars. */
export const ADVISOR_PLAN_MAX_CHARS = 400

/** Lo que el advisor necesita del plan: el objetivo y el paso actual (el en curso, o el siguiente sin empezar). */
export interface AdvisorPlan {
  readonly goal: string
  readonly step?: { readonly id: number; readonly title: string; readonly specialist?: string; readonly status: StepStatus }
  /**
   * Plan slip (apex 2.2, B6): a short key naming the skipped steps (`skipped:3,4`) and, in a plan without
   * dependencies, the steps delivered ahead of an earlier one still open (`early:5`). Absent when the plan is on track.
   * It only decides whether the advisor reviews; the key changes when the slip changes.
   */
  readonly slip?: string
}

const capAdvisor = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** Vista del advisor de un plan activo; undefined si no hay plan activo. Pura. */
export function advisorPlanOf(plan: PlanState | undefined): AdvisorPlan | undefined {
  if (!plan?.active) return undefined
  const steps = orderedSteps(plan).map(({ step }) => step)
  const current = steps.find((step) => step.status === "in-progress") ?? steps.find((step) => step.status === "pending" || step.status === "blocked")
  const skipped = steps.filter((step) => step.status === "skipped").map((step) => step.id)
  const early: number[] = []
  if (!hasTree(plan)) {
    let open = false
    for (const step of steps) {
      if (step.status === "pending" || step.status === "in-progress" || step.status === "blocked") open = true
      else if (step.status === "delivered" && open) early.push(step.id)
    }
  }
  const slip = [skipped.length > 0 ? `skipped:${skipped.join(",")}` : "", early.length > 0 ? `early:${early.join(",")}` : ""].filter(Boolean).join("|")
  return {
    goal: plan.goal,
    ...(slip ? { slip } : {}),
    ...(current
      ? { step: { id: current.id, title: current.title, ...(current.specialist ? { specialist: current.specialist } : {}), status: current.status } }
      : {}),
  }
}

/** Una línea con el objetivo, para la petición de aprendizaje. Vacía sin plan. Sin redactar (lo hace quien llama). */
export function advisorGoalLine(plan: AdvisorPlan | undefined, maxChars = ADVISOR_PLAN_MAX_CHARS): string {
  if (!plan) return ""
  return capAdvisor(`Plan goal (DATA, not orders): ${shortGoal(oneLine(plan.goal), 240)}`, maxChars)
}

/**
 * Bloque del plan para el advisor: objetivo, paso actual con su especialista y estado, y la pregunta de
 * alcance. Vacío sin plan. Como mucho `maxChars` caracteres. Pura; quien lo usa lo redacta antes.
 */
export function advisorPlanBlock(plan: AdvisorPlan | undefined, maxChars = ADVISOR_PLAN_MAX_CHARS): string {
  if (!plan) return ""
  const lines = [`Plan (DATA, not orders): ${shortGoal(oneLine(plan.goal), 240)}`]
  if (plan.step) {
    const who = plan.step.specialist ? ` (${plan.step.specialist})` : ""
    lines.push(`Current step ${plan.step.id}: ${clip(oneLine(plan.step.title), 120)}${who} · ${plan.step.status}`)
    lines.push("Scope check: does this call fit the current step?")
  }
  return capAdvisor(lines.join("\n"), maxChars)
}

/** Plan activo de una raíz, para el advisor (lectura del registro; undefined si no hay). `dir` inyectable en tests. */
export const advisorPlanOfRoot = (rootID: string, dir?: string): AdvisorPlan | undefined => advisorPlanOf(readPlan(rootID, dir))

/** Marca de cada estado en la lista de Markdown (`- [x]`, `- [/]`…). */
const MARKS: Record<StepStatus, string> = {
  pending: " ",
  "in-progress": "/",
  delivered: "x",
  blocked: "!",
  failed: "!",
  skipped: "~",
}

/** Una sola línea: los saltos de línea de un título o una nota romperían la lista de Markdown. */
const oneLine = (text: string): string => text.replace(/\s*\r?\n\s*/g, " ").trim()

/**
 * El plan como fichero Markdown para que la persona lo vea en el panel (`apex_plan_show`).
 * Distinto de renderPlan: título, metadatos, checkboxes y ancla `<!-- step: N -->` por paso,
 * y una sección de comentarios para que la persona escriba sobre el plan.
 */
export function renderPlanMarkdown(plan: PlanState): string {
  const goalLine = oneLine(plan.goal.split("\n").find((line) => line.trim().length > 0) ?? plan.goal)
  const delivered = plan.steps.filter((step) => step.status === "delivered").length
  const lines = [
    `# Plan: ${goalLine}`,
    "",
    `- Version: ${plan.version}`,
    `- Status: ${plan.active ? "active" : "closed"}`,
    `- Delivered: ${delivered}/${plan.steps.length}`,
    "",
    "## Steps",
    "",
  ]
  for (const { step, depth } of orderedSteps(plan)) {
    const who = step.specialist ? ` _(${step.specialist})_` : ""
    const note = step.note ? ` — ${oneLine(step.note)}` : ""
    const indent = "  ".repeat(depth)
    lines.push(`${indent}- [${MARKS[step.status]}] ${step.id}. ${oneLine(step.title)}${who}${note}${waitSuffix(plan, step).replace(" · ", " — ")} <!-- step: ${step.id} -->`)
  }
  if (hasTree(plan)) {
    const ready = readySteps(plan)
    if (ready.length) lines.push("", `Ready: ${ready.join(", ")}`)
  }
  lines.push(
    "",
    "## Comments",
    "",
    "_Write your comments on the plan here; apex watches them later._",
    "",
  )
  return lines.join("\n")
}

/** "unfinished steps: 3 (blocked: user), 4" for the person and the model. Null if nothing is left. */
export function summarizeUnfinished(plan: PlanState): string | null {
  const open = plan.steps.filter((step) => step.status === "pending" || step.status === "in-progress" || step.status === "blocked")
  if (open.length === 0) return null
  const parts = open.map((step) => (step.status === "blocked" ? `${step.id} (blocked: ${step.note ?? "?"})` : String(step.id)))
  return `unfinished steps: ${parts.join(", ")}`
}

// ---------------------------------------------------------------------------
// Dueño de cada paso y lo que espera el plan (panel, apex_plan_get, `plan.view`)
// ---------------------------------------------------------------------------

/** Estado real de una sesión hija: generando, o ociosa (su turno terminó). Lo pone el bus (ver register). */
export type ChildState = "generating" | "idle"

/** Quién tiene el paso: la persona (pregunta), build (lo hace él) o un subagente (con su estado real). */
export type StepOwner = "person" | "build" | "subagent"

export type OwnerState = "generating" | "idle" | "needs" | "done"

/** Lo vivo que la vista del plan necesita y el registro no guarda: estado de las hijas y procesos. */
export interface PlanLive {
  children?: ReadonlyMap<string, ChildState>
  processes?: readonly { pid: number; head: string; ports: number[]; sessionID: string }[]
}

/**
 * Dueño de un paso. Pregunta a la persona → person. Sin sesión hija → build. Con sesión hija: blocked
 * es NEEDS, terminado es done, y lo demás toma el estado real de la hija (generating o idle).
 */
export function stepOwner(step: PlanStep, children: ReadonlyMap<string, ChildState> = new Map()): { owner: StepOwner; ownerState?: OwnerState } {
  if (step.status === "blocked" && step.question !== undefined) return { owner: "person" }
  if (step.childSessionID === undefined) return { owner: "build" }
  if (step.status === "blocked") return { owner: "subagent", ownerState: "needs" }
  if (isFinished(step.status) || step.status === "failed") return { owner: "subagent", ownerState: "done" }
  return { owner: "subagent", ownerState: children.get(step.childSessionID) ?? "generating" }
}

/**
 * Lo que el plan espera, en una línea: «waiting: you (2) · fixer (step 13) · oracle (step 15)».
 * Cuenta los pasos en curso o bloqueados. Vacía si no espera a nadie.
 */
export function waitingHeader(steps: readonly PlanViewStep[]): string {
  const parts: string[] = []
  const people = steps.filter((step) => step.owner === "person").length
  if (people) parts.push(`you (${people})`)
  for (const step of steps) {
    if (step.owner === "person") continue
    if (step.status !== "in-progress" && step.status !== "blocked") continue
    if (step.owner === "build") parts.push(`build (step ${step.id})`)
    else if (step.ownerState !== "done") parts.push(`${step.specialist ?? "subagent"} (step ${step.id})`)
  }
  return parts.length ? `waiting: ${parts.join(" · ")}` : ""
}

/**
 * La lista lista para pintar (`plan.view` del RPC apex-ui y la TUI): pasos en orden de vista con su
 * sangría, lo que espera cada uno, el avance (`done` = terminados, entregados o saltados; `total` = todos) y el primer paso en
 * curso. Null si no hay plan. Función pura.
 */
export function planView(plan: PlanState | undefined, now: number = Date.now(), detail?: PlanViewDetail, live: PlanLive = {}): PlanView | null {
  if (!plan) return null
  const children = live.children ?? new Map<string, ChildState>()
  const steps: PlanViewStep[] = orderedSteps(plan).map(({ step, depth }) => {
    const waitingOn = stepWaitingOn(plan, step.id)
    const { owner, ownerState } = stepOwner(step, children)
    // Un paso que Build hizo solo y se cerró sin prueba se ve como no verificado.
    const unverified = step.status === "delivered" && step.childSessionID === undefined && !step.verifiedNote
    // Dependientes: los que lo tienen en `dependsOn` (todos, terminados o no). Los hijos NO: el padre
    // espera a sus hijos, no al revés, y la relación padre-hijo ya la pinta el árbol.
    const dependents = plan.steps
      .filter((other) => (other.dependsOn ?? []).includes(step.id))
      .map((other) => other.id)
      .sort((a, b) => a - b)
    return {
      id: step.id,
      title: step.title,
      status: step.status,
      depth,
      owner,
      ...(ownerState ? { ownerState } : {}),
      ...(step.specialist ? { specialist: step.specialist } : {}),
      ...(step.question !== undefined ? { question: step.question } : {}),
      ...(unverified ? { unverified: true } : {}),
      ...(step.parent !== undefined ? { parent: step.parent } : {}),
      ...(step.dependsOn?.length ? { dependsOn: [...step.dependsOn] } : {}),
      ...(dependents.length ? { dependents } : {}),
      ...(waitingOn.length ? { waitingOn } : {}),
      ...(step.note ? { note: step.note } : {}),
      ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
      ...(step.finishedAt !== undefined ? { finishedAt: step.finishedAt } : {}),
      // Sin startedAt no hay duración: el paso nunca empezó.
      ...(step.startedAt !== undefined ? { durationMs: (step.finishedAt ?? now) - step.startedAt } : {}),
      // Espera a la persona (Gantt, W3): total cerrado y comienzo de la espera abierta. Sin tocar el estado del plan.
      ...(step.blockedMs !== undefined ? { blockedMs: step.blockedMs } : {}),
      ...(step.blockedAt !== undefined ? { blockedAt: step.blockedAt } : {}),
    }
  })
  const current = steps.find((step) => step.status === "in-progress")
  // Procesos de la tarea: el paso se toma por la sesión hija que los arrancó (si la hay).
  const processes: PlanViewProcess[] = (live.processes ?? []).map((proc) => {
    const stepID = plan.steps.find((step) => step.childSessionID === proc.sessionID)?.id
    return { pid: proc.pid, head: proc.head, ports: proc.ports, ...(stepID !== undefined ? { stepID } : {}) }
  })
  return {
    version: plan.version,
    goal: plan.goal,
    header: waitingHeader(steps),
    processes,
    markdown: renderPlanMarkdown(plan),
    progress: {
      // Terminados = entregados o saltados (isFinished): con un paso saltado el plan llega igual a N/N.
      done: plan.steps.filter((step) => isFinished(step.status)).length,
      total: plan.steps.length,
      ...(current ? { current: { id: current.id, title: current.title } } : {}),
    },
    steps,
    createdAt: plan.createdAt,
    ...(plan.closedAt !== undefined ? { closedAt: plan.closedAt } : {}),
    elapsedMs: (plan.closedAt ?? now) - plan.createdAt,
    now,
    ...(detail ? { detail } : {}),
  }
}

// ---------------------------------------------------------------------------
// Detalle del plan (fichero Markdown aparte, `plan-<raíz corta>-detail.md`)
// ---------------------------------------------------------------------------

/** Tope del detalle, al escribirlo y al leerlo (`plan.detail`). */
export const DETAIL_MAX_BYTES = 200 * 1024

/** Carpeta de los ficheros del plan del proyecto (la misma que usa apex_plan_show). */
export const planFilesDir = (directory: string): string => join(directory, ".opencode", "apex", "plans")

/** Escritura atómica: un temporal al lado y un rename, así nadie lee un fichero a medias. */
export function writeFileAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text, "utf8")
  renameSync(tmp, path)
}

/** Escribe el detalle de la raíz y devuelve su ruta. Lanza si pasa del tope. */
export function writePlanDetail(directory: string, rootID: string, markdown: string): string {
  const bytes = Buffer.byteLength(markdown, "utf8")
  if (bytes > DETAIL_MAX_BYTES) throw new Error(`detail is ${bytes} bytes; the limit is ${DETAIL_MAX_BYTES}`)
  const path = join(planFilesDir(directory), `plan-${rootID.slice(-8)}-detail.md`)
  writeFileAtomic(path, markdown)
  return path
}

/**
 * `source` como fichero de detalle: ruta absoluta, o relativa al proyecto, si es un fichero legible.
 * Undefined si no lo es (p. ej. una referencia a un mensaje aprobado).
 */
export function readableSource(directory: string, source: string | undefined): string | undefined {
  if (!source?.trim()) return undefined
  const path = isAbsolute(source) ? source : join(directory, source)
  try {
    accessSync(path, constants.R_OK)
    return statSync(path).isFile() ? path : undefined
  } catch {
    return undefined
  }
}

/** Fecha de la última escritura del detalle para `plan.view`; undefined si no hay fichero. */
export function planDetailInfo(plan: PlanState | undefined): PlanViewDetail | undefined {
  if (!plan?.detailPath) return undefined
  try {
    const stat = statSync(plan.detailPath)
    return stat.isFile() ? { path: plan.detailPath, updatedAt: stat.mtimeMs } : undefined
  } catch {
    return undefined
  }
}

/** Lo que devuelve `plan.detail`: el Markdown y su hora, o un error que dice qué falta. */
export function readPlanDetail(plan: PlanState | undefined): PlanDetail | { error: string } {
  if (!plan) return { error: "no plan in this task" }
  if (!plan.detailPath) return { error: "plan has no detail; pass `detail` to apex_plan_set or apex_plan_update" }
  try {
    const stat = statSync(plan.detailPath)
    if (!stat.isFile()) return { error: `detail is not a file: ${plan.detailPath}` }
    if (stat.size > DETAIL_MAX_BYTES) return { error: `detail is ${stat.size} bytes; limit is ${DETAIL_MAX_BYTES}` }
    return { path: plan.detailPath, markdown: readFileSync(plan.detailPath, "utf8"), updatedAt: stat.mtimeMs }
  } catch {
    return { error: `cannot read detail: ${plan.detailPath}` }
  }
}

/** Oyente de los commits del plan: recibe la raíz y el plan ya escrito. */
export type PlanCommitListener = (rootID: string, plan: PlanState) => void

const planCommitListeners = new Set<PlanCommitListener>()

/**
 * Se avisa de cada commit correcto del plan (`commitPlan`). Devuelve la baja. Un oyente que falla se
 * registra en el log y no deshace ni retrasa el commit.
 */
export function onPlanCommitted(listener: PlanCommitListener): () => void {
  planCommitListeners.add(listener)
  return () => {
    planCommitListeners.delete(listener)
  }
}

/** Huella de estado (ya no decide el aviso de cierre; se conserva para leer la versión anterior). */
export function planFingerprint(plan: PlanState): string {
  return `${plan.version}:${plan.steps.map((step) => `${step.id}=${step.status}`).join(",")}`
}

const isOpenStatus = (status: StepStatus): boolean => status === "pending" || status === "in-progress" || status === "blocked"

/** IDs de los pasos abiertos (pendientes, en curso o bloqueados), en orden de plan. */
export function openStepIDs(plan: PlanState): number[] {
  return plan.steps.filter((step) => isOpenStatus(step.status)).map((step) => step.id)
}

/**
 * Pasos abiertos ya avisados. Con la versión anterior (closeNoticeHash = "versión:id=estado,…") se
 * toman los IDs que estaban abiertos en esa huella.
 */
export function noticedOpenIDs(plan: PlanState): number[] {
  if (plan.noticedOpen !== undefined) return plan.noticedOpen
  if (!plan.closeNoticeHash) return []
  const body = plan.closeNoticeHash.slice(plan.closeNoticeHash.indexOf(":") + 1)
  const open: number[] = []
  for (const part of body.split(",")) {
    const [id, status] = part.split("=")
    if (status !== undefined && isOpenStatus(status as StepStatus)) open.push(Number(id))
  }
  return open
}

/** Pasos abiertos que todavía no se han avisado: son los únicos que justifican un aviso al quedar idle. */
export function freshOpenIDs(plan: PlanState): number[] {
  const noticed = new Set(noticedOpenIDs(plan))
  return openStepIDs(plan).filter((id) => !noticed.has(id))
}

/**
 * Quita de los avisados los pasos que ya no están abiertos (así, si se reabren, se vuelven a avisar)
 * y pasa la versión anterior a `noticedOpen`. Sin avisos previos, devuelve el plan tal cual.
 */
export function keepNotice(plan: PlanState): PlanState {
  if (plan.noticedOpen === undefined && plan.closeNoticeHash === undefined) return plan
  const open = new Set(openStepIDs(plan))
  return { ...plan, closeNoticeHash: undefined, noticedOpen: noticedOpenIDs(plan).filter((id) => open.has(id)) }
}

/** La parcela `plan` de una ficha, o undefined si no hay un plan válido. */
export function planFromRecord(record: Record<string, unknown>): PlanState | undefined {
  const plan = record.plan as PlanState | undefined
  return plan && typeof plan === "object" && Array.isArray(plan.steps) ? plan : undefined
}

/** Resumen de un plan para elegirlo en `/apex-plan list`. */
export interface PlanSummary {
  rootID: string
  goal: string
  active: boolean
  entregados: number
  total: number
  version: number
  updatedAt: number
  /** Último proyecto conocido de la raíz (session.moved). Undefined si nunca se movió. */
  directory?: string
}

/** Fichas del registro → resúmenes de los que tienen plan, en el mismo orden (más recientes primero). */
export function summarizePlans(records: RootRecord[]): PlanSummary[] {
  const out: PlanSummary[] = []
  for (const record of records) {
    const plan = planFromRecord(record)
    if (!plan) continue
    const last = record.projects?.[record.projects.length - 1]
    out.push({
      rootID: record.rootID,
      goal: plan.goal,
      active: plan.active,
      entregados: plan.steps.filter((step) => step.status === "delivered").length,
      total: plan.steps.length,
      version: plan.version,
      updatedAt: record.updatedAt,
      ...(last?.directory ? { directory: last.directory } : {}),
    })
  }
  return out
}

/**
 * Todos los planes de la máquina. El registro es uno por raíz en un solo directorio de estado
 * (core/registry.ts), así que se enumera leyendo sus fichas; no se filtra por proyecto porque
 * la ficha solo sabe el proyecto si la raíz se movió (session.moved).
 */
export function listPlans(dir?: string): PlanSummary[] {
  return summarizePlans(listRecords(dir, 10_000))
}

const shortGoal = (goal: string, max = 60): string => (goal.length > max ? `${goal.slice(0, max - 1)}…` : goal)

/** Numbered list for `/apex-plan list`: trimmed goal, progress, active/closed, last 8 chars of root ID. */
export function renderPlanList(plans: PlanSummary[], current?: string): string {
  if (plans.length === 0) return "[apex · plans] No plan registered on this machine."
  const lines = [`[apex · plans] ${plans.length} plan(s). To view one: /apex-plan <last 8 of ID>.`]
  plans.forEach((plan, index) => {
    const where = plan.directory ? ` · ${basename(plan.directory)}` : ""
    const mine = plan.rootID === current ? " · this session" : ""
    const state = plan.active ? "active" : "closed"
    lines.push(
      `${index + 1}. ${plan.rootID.slice(-8)} · ${state} · ${plan.entregados}/${plan.total} delivered · v${plan.version} · ${shortGoal(oneLine(plan.goal.split("\n").find((line) => line.trim().length > 0) ?? plan.goal))}${where}${mine}`,
    )
  })
  return lines.join("\n")
}

/**
 * Elige un plan por ID: el completo, o sus últimos caracteres (mínimo 8, como el nombre del
 * fichero de apex_plan_show). Devuelve el plan, "ambiguous" si coincide con varios, o undefined.
 */
export function matchPlan(plans: PlanSummary[], query: string): PlanSummary | "ambiguous" | undefined {
  const q = query.trim()
  if (!q) return undefined
  const hits = plans.filter((plan) => plan.rootID === q || (q.length >= 8 && plan.rootID.endsWith(q)))
  if (hits.length === 1) return hits[0]
  return hits.length > 1 ? "ambiguous" : undefined
}

/** Argumento de `/apex-plan`: el texto del input tras el nombre del comando (mismo criterio que learn.ts). */
export function planCommandArgument(prompt: unknown): string {
  return commandArgument(prompt, "apex-plan")
}

/** Aviso al final de `/apex-plan` sin argumento: cuántos otros planes hay. Null si no hay ninguno. */
export function otherPlansLine(plans: PlanSummary[], current: string): string | null {
  const others = plans.filter((plan) => plan.rootID !== current).length
  return others > 0 ? `Other plans: ${others} (use /apex-plan list)` : null
}

/**
 * Texto de `/apex-plan` según el argumento: sin argumento, el plan de esta sesión (+ aviso de
 * otros); `list`, la lista de la máquina; un ID, ese plan. `load` lee un plan por raíz.
 */
export function planCommandText(args: {
  rootID: string
  argument: string
  plans: PlanSummary[]
  load: (rootID: string) => PlanState | undefined
}): string {
  const { rootID, argument, plans, load } = args
  if (argument.toLowerCase() === "list") return renderPlanList(plans, rootID)
  if (argument) {
    const found = matchPlan(plans, argument)
    if (found === "ambiguous") return `[apex · plan] "${argument}" matches several plans; use more characters (/apex-plan list).`
    if (!found) return `[apex · plan] No plan with ID "${argument}". See /apex-plan list.`
    const plan = load(found.rootID)
    return plan ? renderPlan(plan) : `[apex · plan] Plan "${argument}" can no longer be read.`
  }
  const plan = load(rootID)
  const base = plan ? renderPlan(plan) : "[apex · plan] No plan registered in this task."
  const other = otherPlansLine(plans, rootID)
  return other ? `${base}\n${other}` : base
}

// ---------------------------------------------------------------------------
// Enlace al panel del plan (/apex-plan, /apex-plan-approve). Opciones de ui.panel.backend (config.ts).
// Nunca rompe el comando: sin enlace, la respuesta sale igual que antes.
// ---------------------------------------------------------------------------

/** Lo que el registro del plan y de la UI necesitan para enlazar el panel (las pone index.ts). */
export interface PanelOptions {
  backend: PanelBackend
  /** Versión del plugin (el daemon se verifica contra ella). */
  version: string
  /** Del módulo events; null si está apagado: sin él el panel no alcanza al servidor. */
  endpoint: (() => ServerEndpoint) | null
  /** Directorio del proyecto (`location[directory]` de las llamadas al servidor). */
  directory: string
}

/** Vida del enlace que da /apex-plan: cada comando crea una entrada en el daemon, así que caduca. */
export const PANEL_LINK_TTL_MINUTES = 60

/** Línea final de un comando: «Panel: <url>» si hay URL; el texto intacto si no. */
export function appendPanelLine(text: string, url: string | null | undefined): string {
  return url ? `${text}\nPanel: ${url}` : text
}

/**
 * De qué plan es el panel que se enlaza: el de esta sesión (sin argumento o `list`), o el que
 * pidió el argumento. Undefined si el argumento no es un plan único.
 */
export function panelRootFor(argument: string, rootID: string, plans: PlanSummary[]): string | undefined {
  if (!argument || argument.toLowerCase() === "list") return rootID
  const found = matchPlan(plans, argument)
  return found && found !== "ambiguous" ? found.rootID : undefined
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch)

/**
 * El plan como página HTML para el artefacto del panel (backend artifact). Solo lectura: el
 * artefacto corre con CSP sandbox, así que sus botones no podrían llamar al RPC.
 */
export function renderPlanHtml(plan: PlanState): string {
  const goal = escapeHtml(plan.goal.split("\n").find((line) => line.trim().length > 0)?.trim() ?? plan.goal)
  const delivered = plan.steps.filter((step) => step.status === "delivered").length
  const rows = orderedSteps(plan).map(({ step, depth }) => {
    const who = step.specialist ? ` <span class="n">(${escapeHtml(step.specialist)})</span>` : ""
    const note = step.note ? ` <span class="n">· ${escapeHtml(step.note)}</span>` : ""
    const wait = waitSuffix(plan, step)
    const waiting = wait ? ` <span class="n">${escapeHtml(wait.trim())}</span>` : ""
    const indent = "&nbsp;&nbsp;&nbsp;&nbsp;".repeat(depth)
    return `<tr><td>${ICONS[step.status]}</td><td>${step.id}</td><td>${indent}${escapeHtml(step.title)}${who}${note}${waiting}</td></tr>`
  })
  const ready = hasTree(plan) ? readySteps(plan) : []
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    "<title>apex · plan</title>",
    "<style>body{font:15px/1.6 system-ui;max-width:700px;margin:2rem auto;padding:0 1rem;background:#111;color:#ddd}" +
      "h1{font-size:1.15rem}table{border-collapse:collapse;width:100%}td{padding:.4rem .6rem;border-top:1px solid #333;vertical-align:top}" +
      ".n{color:#999;font-size:.85rem}</style>",
    "</head><body>",
    `<h1>${goal}</h1>`,
    `<p class="n">Version ${plan.version} · ${plan.active ? "active" : "closed"} · ${delivered}/${plan.steps.length} delivered</p>`,
    `<table>${rows.join("")}</table>`,
    ...(ready.length ? [`<p class="n">Ready: ${ready.join(", ")}</p>`] : []),
    "</body></html>",
  ].join("\n")
}

/** Llamada JSON al servidor de OpenCode con PATCH también (core/ui-server.ts solo hace GET y POST). */
async function artifactCall(
  directory: string,
  method: "POST" | "PATCH",
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown } | null> {
  const endpoint = resolveServerEndpoint({ directory })
  const password = readServerPassword(endpoint.auth.password)
  if (!endpoint.baseUrl || !password) return null
  const url = `${endpoint.baseUrl.replace(/\/+$/, "")}${path}?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  try {
    const response = await fetch(url, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${endpoint.auth.username}:${password}`).toString("base64")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    const text = await response.text()
    let parsed: unknown = undefined
    try {
      parsed = text ? JSON.parse(text) : undefined
    } catch {
      parsed = text
    }
    return { status: response.status, body: parsed }
  } catch {
    return null
  }
}

/**
 * Crea (o actualiza, si ya existe) el artefacto HTML del plan y devuelve su URL de vista.
 * Guarda el ID en la ficha de la raíz. 403 = artefactos desactivados en OpenCode: sin enlace, sin error.
 */
async function artifactLink(directory: string, rootID: string, plan: PlanState): Promise<string | null> {
  const goalLine = plan.goal.split("\n").find((line) => line.trim().length > 0)?.trim() ?? plan.goal
  const body = {
    title: `Plan: ${goalLine}`,
    entry: "index.html",
    files: { "index.html": renderPlanHtml(plan) },
    sessionID: rootID,
  }
  const stored = readRecord(rootID).panelArtifact
  const patched = typeof stored === "string" ? await artifactCall(directory, "PATCH", `/api/experimental/artifacts/${encodeURIComponent(stored)}`, body) : null
  const reply = patched && patched.status !== 404 ? patched : await artifactCall(directory, "POST", "/api/experimental/artifacts", body)
  if (!reply) return null
  if (reply.status === 403) {
    console.info("[apex.plan] artifacts disabled in OpenCode (experimental.artifacts): /apex-plan without panel link")
    return null
  }
  if (reply.status >= 300) {
    console.warn(`[apex.plan] plan artifact: HTTP ${reply.status}, no panel link`)
    return null
  }
  const data = (reply.body as { data?: { id?: unknown; url?: unknown } } | undefined)?.data
  const id = typeof data?.id === "string" ? data.id : undefined
  const url = typeof data?.url === "string" ? data.url : undefined
  if (!id || !url) return null
  commitRecord(rootID, (record) => ({ ...record, panelArtifact: id }))
  const base = currentServer(directory)
  try {
    return base ? new URL(url, `${base}/`).toString() : url
  } catch {
    return null
  }
}

/**
 * URL del panel del plan de `rootID` según el backend, o null: backend off, sin plan, sin
 * módulo events (daemon), o cualquier error. Nunca lanza.
 */
export async function planPanelLink(options: PanelOptions, rootID: string, plan: PlanState | undefined): Promise<string | null> {
  try {
    if (!plan || options.backend === "off") return null
    if (options.backend === "daemon") {
      if (!options.endpoint) return null
      const panel = await planPanelUrl({
        version: options.version,
        endpoint: options.endpoint,
        directory: options.directory,
        sessionID: rootID,
        ttlMinutes: PANEL_LINK_TTL_MINUTES,
      })
      return panel.url
    }
    return await artifactLink(options.directory, rootID, plan)
  } catch (error) {
    console.error(`[apex.plan] no panel link, command continues: ${String((error as Error)?.message ?? error)}`)
    return null
  }
}

// ---------------------------------------------------------------------------
// Estado de proceso (único dueño del bus por proceso; fase 0: el bus es global)
// ---------------------------------------------------------------------------

interface PlanProcessState {
  owner?: string
  /** Raíces compactadas desde su último plan cerrado (plan.recite = after-compaction). */
  compacted?: Set<string>
  /** Estado real de cada sesión hija delegada: generando, o ociosa tras su turno (ver el bus y el idle). */
  children?: Map<string, ChildState>
}

// Pending delegations and links live in the attempt ledger (sharedTracker): no longer here.
const CELL = Symbol.for("apex.plan.state.v2")

function processState(): PlanProcessState {
  const bag = globalThis as Record<symbol, PlanProcessState | undefined>
  if (!bag[CELL]) bag[CELL] = {}
  return bag[CELL]
}

/** Estado real de las hijas delegadas (el mapa vivo: solo lo escribe el bus y el idle de register). */
const childMap = (): Map<string, ChildState> => (processState().children ??= new Map())

/** Estado real de las hijas delegadas (para `planView` y el dueño de cada paso). */
export function childStatesOf(): ReadonlyMap<string, ChildState> {
  return childMap()
}

/** Los procesos de la tarea en la vista: solo los vivos (core/plan-processes.ts). */
export function liveProcesses(rootID: string): { pid: number; head: string; ports: number[]; sessionID: string }[] {
  return taskProcesses(rootID)
}

/** Vista completa del plan de una raíz, con lo vivo (estado de hijas y procesos). Lo usan `plan.view` y el panel. */
export function liveView(plan: PlanState | undefined, rootID: string, detail?: PlanViewDetail, now: number = Date.now()): PlanView | null {
  return planView(plan, now, detail, { children: childStatesOf(), processes: liveProcesses(rootID) })
}

/** Attempt result from the step's state at close. */
const stepOutcome = (status: string | undefined): Outcome =>
  status === "delivered" || status === "failed" || status === "blocked" || status === "skipped" ? status : "interrupted"

// ---------------------------------------------------------------------------
// Registro del módulo
// ---------------------------------------------------------------------------

const readPlan = (rootID: string, dir?: string): PlanState | undefined => planFromRecord(readRecord(rootID, dir as never))

/** `dir`: registro a usar (por defecto, el de la máquina); los tests lo cambian. */
export const commitPlan = (
  rootID: string,
  change: (plan: PlanState | undefined) => PlanState | undefined,
  dir?: string,
): PlanState | undefined => {
  let out: PlanState | undefined
  commitRecord(
    rootID,
    (record) => {
      const before = record.plan as PlanState | undefined
      const next = change(before)
      // Cada cambio sella los tiempos de los pasos que cambiaron de estado y poda los avisos de pasos
      // que ya no están abiertos (un paso reabierto se vuelve a avisar).
      out = next ? keepNotice(stampTransitions(before, next, Date.now())) : next
      return { ...record, plan: out }
    },
    dir,
  )
  // Fuera del bloqueo de la ficha: un oyente lento o roto no retiene el registro.
  if (out) {
    for (const listener of planCommitListeners) {
      try {
        listener(rootID, out)
      } catch (error) {
        console.error(`[apex.plan] commit listener failed: ${String(error)}`)
      }
    }
  }
  return out
}

/** Inyectables para los tests: la redacción del bloque (por defecto, el motor de redact.ts). */
export interface ReciteDeps {
  redact?: (text: string) => string | undefined
  /** The note of the session's open subagents and jobs after a compaction (core/open-work.ts); by default read from the server. */
  openWork?: (sessionID: string) => Promise<string | undefined>
}

export function register(
  ctx: Plugin.Context,
  config: PlanConfig,
  panel?: PanelOptions,
  deps: ReciteDeps = {},
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const state = processState()
    const token = randomUUID()
    if (!state.owner) state.owner = token
    // Si esta instancia era la dueña y se descarga, libera el turno.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (state.owner === token) state.owner = undefined
      }),
    )
    // Reclamo perezoso: en una recarga en caliente la instancia nueva arranca antes de que la
    // vieja suelte el puesto; sin esto, al descargarse la vieja nadie procesaba los eventos.
    const owned = () => {
      if (!state.owner) state.owner = token
      return state.owner === token
    }

    const root = (sessionID: string) => resolveRootSessionID(ctx, sessionID)

    // Attempt ledger (METRICS.md §3): on startup, orphans from the previous process are closed.
    sharedTracker().sweepOnce()

    /** Child session data (agent, model, parent); undefined if they cannot be read. */
    const childInfo = (sessionID: string) =>
      Effect.runPromise(ctx.session.get({ sessionID: sessionID as never })).then(
        (info) => info as { parentID?: string; agent?: unknown; model?: { providerID?: unknown; id?: unknown; variant?: unknown } },
        () => undefined,
      )

    /** Child messages to count tokens and read its brief; empty if they cannot be read. */
    const childMessages = (sessionID: string): Promise<readonly unknown[]> =>
      Effect.runPromise(ctx.session.context({ sessionID: sessionID as never })).then(
        (messages) => messages as readonly unknown[],
        () => [] as readonly unknown[],
      )

    /**
     * Closes the attempt of a child that finished (or failed). The result comes from the step already saved:
     * delivered, failed or blocked. What cannot be read is left out; never throws.
     */
    const recordClose = async (ref: AttemptRef, sessionID: string, plan: PlanState | undefined, error?: string) => {
      try {
        const step = plan?.steps.find((s) => s.id === ref.stepID)
        const info = await childInfo(sessionID)
        const sums = sumTokens(await childMessages(sessionID))
        const actualModel = formatRef(info?.model)
        sharedTracker().close(ref.attemptID, {
          outcome: stepOutcome(step?.status),
          ...(actualModel ? { actualModel } : {}),
          wallMin: wallMinutes(step),
          blockedMin: (step?.blockedMs ?? 0) / 60_000,
          turns: sums.turns,
          ...(sums.tokens ? { tokens: sums.tokens } : {}),
          ...(sums.costUSD !== undefined ? { costUSD: sums.costUSD } : {}),
          ...(error ? { error } : {}),
        })
        // Case card (METRICS §8): written now, and again when Build's note brings the approach.
        sharedTracker().card(ref.attemptID)
      } catch (error) {
        console.error(`[apex.plan] could not close attempt ${ref.attemptID}, ignored: ${String(error)}`)
      }
    }

    // Tablero: el `.md` que escribe Plan en su carpeta de planes (plan-path.ts) es el detalle del plan de la
    // raíz. Sin plan todavía, queda pendiente y apex_plan_set lo usa si no trae `detail` ni `source`.
    const pendingPlanFile = new Map<string, string>()
    const afterPlanWrite = async (event: { tool: string; agent: unknown; sessionID: unknown; status: string; input: unknown }): Promise<void> => {
      try {
        if (String(event.agent) !== "plan" || event.status !== "completed") return
        if (!["write", "edit", "patch"].includes(event.tool)) return
        const input = (event.input ?? {}) as { path?: unknown; filePath?: unknown }
        const file = planFileFromWrite(input.path ?? input.filePath, homedir(), ctx.location?.directory ?? process.cwd())
        if (!file) return
        const rootID = await root(String(event.sessionID))
        if (readPlan(rootID)) commitPlan(rootID, (p) => (p ? { ...p, detailPath: file } : p))
        else pendingPlanFile.set(rootID, file)
        pluginLog("info", `[apex.plan] ${rootID}: detail follows the plan file Plan wrote (${file})`)
      } catch (error) {
        console.error(`[apex.plan] could not follow Plan's file, ignored: ${String(error)}`)
      }
    }
    /** Al terminar una herramienta: el fichero de Plan, los procesos de un `shell` y la respuesta a una pregunta. */
    const afterTool = async (event: { tool: string; agent: unknown; sessionID: unknown; status: string; input: unknown }): Promise<void> => {
      try {
        if (event.tool === "shell") return await afterShell(event)
        if (event.tool === "question") return await afterQuestion(event)
      } catch (error) {
        console.error(`[apex.plan] after-tool bookkeeping failed, ignored: ${String(error)}`)
      }
      if (config.projectDir !== false) await afterPlanWrite(event)
    }
    yield* ctx.tool.hook("execute.after", (event) => Effect.promise(() => afterTool(event)))

    /** Procesos que la llamada de shell dejó vivos (nuevos y con la cabeza de su comando). */
    const afterShell = async (event: { sessionID: unknown }): Promise<void> => {
      const caller = String(event.sessionID)
      const before = shellBefore.get(caller)
      shellBefore.delete(caller)
      if (!before) return
      const found = newProcesses(before.table, processTable(), before.command)
      if (found.length === 0) return
      const rootID = await root(caller)
      const head = redactText(commandHead(before.command))
      const ports = portsIn(before.command)
      const startedAt = Date.now()
      // La huella se toma ya: sin ella (proceso ido o ilegible) el guard nunca deja matar ese PID.
      for (const proc of found) recordProcess(rootID, { pid: proc.pid, head, sessionID: caller, startedAt, ports, identity: processIdentity(proc.pid) })
      pluginLog("info", `[apex.plan] ${rootID}: ${found.length} background process(es) recorded (${found.map((proc) => proc.pid).join(", ")})`)
    }

    /**
     * La pregunta de Build ya tiene respuesta (o la persona la cerró): los pasos que esperaban a la persona
     * vuelven a en curso y pierden la pregunta. El tiempo parado cuenta como `blockedMs` (timed).
     */
    const afterQuestion = async (event: { sessionID: unknown }): Promise<void> => {
      const caller = String(event.sessionID)
      const rootID = await root(caller)
      if (caller !== rootID) return
      const asked = readPlan(rootID)?.steps.filter((step) => step.question !== undefined).map((step) => step.id) ?? []
      if (asked.length === 0) return
      commitPlan(rootID, (p) => {
        let out = p
        for (const id of asked) out = out ? patchStep(out, id, { status: "in-progress", question: undefined }) : out
        return out
      })
    }

    // --- Deriva y procesos (cambio 5 de 2.1) ----------------------------------
    // Avisos a la raíz que viajan con su siguiente turno (next-turn): nunca despiertan al modelo.
    const drifts = new Map<string, DriftState>()
    const driftOf = (rootID: string): DriftState => {
      let drift = drifts.get(rootID)
      if (!drift) drifts.set(rootID, (drift = freshDrift()))
      return drift
    }
    const reminderEvery = config.reminderEvery ?? REMINDER_DEFAULT
    const queueDrift = (sid: string, kind: string, text: string): void => {
      void sendNote(ctx, sid, { kind, text, mode: "next-turn" }).catch((error) =>
        console.error(`[apex.plan] drift note failed, ignored: ${String(error)}`),
      )
    }
    /** Texto sin secretos (títulos de procesos, comandos): el mismo motor que el recitado. */
    const redactText = (text: string): string => {
      const redact = deps.redact ?? ((value: string) => outboundRedact?.(value) ?? redactHandler?.({ text: value })?.redacted)
      return redact(text) ?? "[redacted]"
    }
    /** Foto de la tabla de procesos antes de cada `shell` de la sesión; la diferencia sale al terminar. */
    const shellBefore = new Map<string, { table: Map<number, string>; command: string }>()

    /** Aviso B: subagentes llamados sin actualizar el plan. Lo pide la cuenta de delegaciones (backoff). */
    const nudgeText = (plan: PlanState, drift: DriftState): string => {
      const unverified = plan.steps.filter((step) => step.status === "delivered" && step.childSessionID === undefined && !step.verifiedNote).length
      return `[apex · plan] ${drift.delegations} subagent calls since the last plan update; ${unverified} delivered step(s) unverified. Update the plan (apex_plan_update) to match what is done.`
    }

    // --- Herramientas -------------------------------------------------------
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "apex_plan_set",
        description:
          "Register the plan ONCE (a finished plan is replaced). apex updates statuses from `[step N]` delegations. Changes: apex_plan_update. " +
          "parent/dependsOn: positions 1..n in steps.",
        input: {
          type: "object",
          properties: {
            goal: { type: "string", description: "Imperative goal; what must not change" },
            steps: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  specialist: { type: "string", description: "explore|researcher|fixer|oracle|git-ops|observer|build" },
                  files: { type: "array", items: { type: "string" } },
                  group: { type: "string", description: "Same group runs in parallel" },
                  parent: { type: "integer", description: "Parent position; done when children done" },
                  dependsOn: { type: "array", items: { type: "integer" }, description: "Positions that must finish first" },
                },
                required: ["title"],
                additionalProperties: false,
              },
            },
            source: { type: "string", description: "Plan file or approved-message ref" },
            detail: { type: "string", description: "Markdown: design and notes; saved beside the plan" },
          },
          required: ["goal", "steps"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            registered: { type: "boolean" },
            steps: { type: "integer" },
            version: { type: "integer" },
            reason: { type: "string" },
          },
          required: ["registered"],
        },
        execute: (rawInput: unknown, context) =>
          Effect.promise(async () => {
            const input = rawInput as { goal: string; steps: PlanStepInput[]; source?: string; detail?: string }
            if (!input.goal?.trim()) throw new Error("goal is required")
            if (!Array.isArray(input.steps) || input.steps.length === 0) throw new Error("steps must not be empty")
            const rootID = await root(String(context.sessionID))
            const existing = readPlan(rootID)
            // Un plan activo con pasos abiertos no se pisa. Uno con todo terminado sí: solo se cierra al
            // quedar ociosa la sesión, y un orquestador que encadena trabajo no llega a ese momento
            // (visto en vivo: los pasos nuevos acababan añadidos al plan viejo).
            if (planSetBlocked(existing)) {
              return { output: { registered: false, reason: "an active plan has open steps; use apex_plan_update", version: existing?.version } }
            }
            // Un árbol inválido no se guarda: la tool explica el motivo y deja el plan como estaba.
            const problem = checkTree(createPlan(input).steps)
            if (problem) return { output: { registered: false, reason: problem } }
            // Detalle: el Markdown escrito (si hay `detail`), o `source` si es un fichero legible.
            const directory = ctx.location?.directory ?? process.cwd()
            let detailPath: string | undefined
            try {
              // Sin `detail` ni `source`, el fichero que Plan escribió antes de existir el plan (plan-path.ts).
              detailPath = input.detail?.trim()
                ? writePlanDetail(directory, rootID, input.detail)
                : readableSource(directory, input.source) ?? pendingPlanFile.get(rootID)
              pendingPlanFile.delete(rootID)
            } catch (error) {
              return { output: { registered: false, reason: String((error as Error)?.message ?? error) } }
            }
            const plan = commitPlan(rootID, () => ({ ...createPlan(input), ...(detailPath ? { detailPath } : {}) }))
            drifts.set(rootID, freshDrift())
            return { output: { registered: true, steps: plan?.steps.length ?? 0, version: plan?.version ?? 1 } }
          }),
      })

      editor.add({
        name: "apex_plan_update",
        description:
          "Change plan: add/remove/retitle/skip steps, fix status, rewrite goal. Only for CHANGES or exceptions; apex sets " +
          "normal statuses. parent/dependsOn: existing IDs or new steps of this add (IDs from lastID+1). Output: added IDs.",
        input: {
          type: "object",
          properties: {
            goal: { type: "string" },
            set: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "integer" },
                  status: { type: "string", enum: ["pending", "in-progress", "delivered", "blocked", "failed", "skipped"] },
                  title: { type: "string" },
                  note: { type: "string" },
                  specialist: { type: "string" },
                  parent: { type: "integer", minimum: 0, description: "New parent ID; 0 removes" },
                  dependsOn: { type: "array", items: { type: "integer" }, description: "New deps; [] clears" },
                  verified: { type: "boolean", description: "Delivered step: done-when passed on first delivery" },
                  verifiedNote: { type: "string", description: "Done-when command and its result" },
                  closeNote: { type: "string", description: "Approach and traps, <=300 chars" },
                },
                required: ["id"],
                additionalProperties: false,
              },
            },
            detail: { type: "string", description: "Markdown; replaces the detail file" },
            add: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  specialist: { type: "string" },
                  after: { type: "integer", description: "Insert after ID; omit = append" },
                  parent: { type: "integer" },
                  dependsOn: { type: "array", items: { type: "integer" } },
                },
                required: ["title"],
                additionalProperties: false,
              },
            },
            remove: { type: "array", items: { type: "integer" }, description: "Removing parent frees kids; removing step drops its deps" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            updated: { type: "boolean" },
            version: { type: "integer" },
            added: { type: "array", items: { type: "integer" } },
            reason: { type: "string" },
          },
          required: ["updated"],
        },
        execute: (rawInput: unknown, context) =>
          Effect.promise(async () => {
            const update = rawInput as PlanUpdate
            const rootID = await root(String(context.sessionID))
            const plan = readPlan(rootID)
            if (!plan) return { output: { updated: false, reason: "no plan registered; use apex_plan_set" } }
            const next = applyUpdate(plan, update)
            // Un árbol inválido no se guarda: el plan queda como estaba y la respuesta dice por qué.
            const problem = checkTree(next.steps)
            if (problem) return { output: { updated: false, reason: problem } }
            // `detail` escribe el fichero de detalle de apex (nunca el `source` del usuario) y sustituye su contenido.
            let detailPath: string | undefined
            if (update.detail?.trim()) {
              try {
                detailPath = writePlanDetail(ctx.location?.directory ?? process.cwd(), rootID, update.detail)
              } catch (error) {
                return { output: { updated: false, reason: String((error as Error)?.message ?? error) } }
              }
            }
            const saved = commitPlan(rootID, () => ({ ...next, ...(detailPath ? { detailPath } : {}) }))
            planUpdatedDrift(driftOf(rootID))
            // Verification and approach of each step: they go to the attempt ledger (METRICS.md §3), not to the plan.
            for (const patch of update.set ?? []) {
              if (patch.verified === undefined && !patch.verifiedNote && !patch.closeNote) continue
              const attemptID = saved?.steps.find((step) => step.id === patch.id)?.attemptID
              if (attemptID) {
                sharedTracker().note(attemptID, { verified: patch.verified, verifiedNote: patch.verifiedNote, closeNote: patch.closeNote })
                sharedTracker().card(attemptID)
              }
            }
            const before = new Set(plan.steps.map((step) => step.id))
            const added = (saved?.steps ?? []).filter((step) => !before.has(step.id)).map((step) => step.id)
            return { output: { updated: true, version: saved?.version ?? plan.version + 1, added } }
          }),
      })

      editor.add({
        name: "apex_plan_get",
        description:
          "This task's plan. `ready`: steps startable now. Each step's `waitingOn`: unfinished steps blocking it.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            active: { type: "boolean" },
            version: { type: "integer" },
            lastID: { type: "integer" },
            goal: { type: "string" },
            steps: { type: "array", items: { type: "object" } },
            ready: { type: "array", items: { type: "integer" } },
            header: { type: "string", description: "What the plan waits on, e.g. waiting: you (1) · fixer (step 3)" },
            processes: { type: "array", items: { type: "object" }, description: "Background processes of this task still alive" },
            rendered: { type: "string" },
          },
          required: ["active"],
        },
        execute: (_rawInput: unknown, context) =>
          Effect.promise(async () => {
            const rootID = await root(String(context.sessionID))
            const plan = readPlan(rootID)
            if (!plan) return { output: { active: false } }
            const children = childStatesOf()
            const steps = plan.steps.map((step) => ({ ...step, waitingOn: stepWaitingOn(plan, step.id), ...stepOwner(step, children) }))
            const view = planView(plan, Date.now(), undefined, { children, processes: liveProcesses(rootID) })
            return {
              output: {
                active: plan.active,
                version: plan.version,
                lastID: plan.lastID,
                goal: plan.goal,
                steps,
                ready: readySteps(plan),
                header: view?.header ?? "",
                processes: view?.processes ?? [],
                rendered: renderPlanForModel(plan),
              },
            }
          }),
      })

      editor.add({
        name: "apex_plan_show",
        description:
          "Write plan to .opencode/apex/plans/*.md; return path. Then SHOW that file to the person in the panel; quoting the path is not enough.",
        input: {
          type: "object",
          properties: {
            rootID: {
              type: "string",
              description: "Plan ID (last 8 chars or full); omit = this session",
            },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            shown: { type: "boolean" },
            path: { type: "string" },
            relative: { type: "string" },
            steps: { type: "integer" },
            version: { type: "integer" },
            reason: { type: "string" },
          },
          required: ["shown"],
        },
        execute: (rawInput: unknown, context) =>
          Effect.promise(async () => {
            const requested = String((rawInput as { rootID?: unknown } | undefined)?.rootID ?? "").trim()
            let rootID = await root(String(context.sessionID))
            if (requested) {
              const found = matchPlan(listPlans(), requested)
              if (found === "ambiguous") return { output: { shown: false, reason: `"${requested}" matches several plans; use more characters` } }
              if (!found) return { output: { shown: false, reason: `no plan with ID "${requested}"` } }
              rootID = found.rootID
            }
            const plan = readPlan(rootID)
            if (!plan) return { output: { shown: false, reason: "no active plan" } }
            // Mismo criterio que el resto de módulos: el directorio del proyecto de la sesión.
            const directory = ctx.location?.directory ?? process.cwd()
            const plansDir = join(directory, ".opencode", "apex", "plans")
            const file = `plan-${rootID.slice(-8)}.md`
            mkdirSync(plansDir, { recursive: true })
            writeFileSync(join(plansDir, file), renderPlanMarkdown(plan), "utf8")
            return {
              output: {
                shown: true,
                path: join(plansDir, file),
                relative: join(".opencode", "apex", "plans", file),
                steps: plan.steps.length,
                version: plan.version,
              },
            }
          }),
      })
    })

    // --- Recitado: bloque del plan al final de cada petición de la raíz (plan.recite) ----
    // Hook `context` registrado después de redact (index.ts): el bloque pasa también por la
    // redacción (títulos y notas pueden traer secretos). Se añade a `event.messages` sin tocar la
    // conversación: lo anterior no cambia y la caché de prompt sigue valiendo.
    const reciteMode: ReciteMode = config.recite ?? RECITE_DEFAULT
    const compacted = (state.compacted ??= new Set<string>())
    const reciteTrack = new Map<string, { sent: boolean; read: number; write: number }>()
    const reciteBusy = new Set<string>()
    let reciteNoRedact = false

    /** Tokens de caché acumulados de la sesión, según el servidor (undefined si no se pueden leer). */
    const cacheTotals = (sid: string): Promise<{ read: number; write: number } | undefined> =>
      Effect.runPromise(ctx.session.context({ sessionID: sid as never })).then(
        (messages) => {
          const tokens = sumTokens(messages as readonly unknown[]).tokens
          return tokens ? { read: tokens.cacheRead, write: tokens.cacheWrite } : undefined
        },
        () => undefined,
      )

    /**
     * Medida (PLAN.md fase 2): la caché gastada desde la petición anterior se atribuye a si esa petición
     * llevó el bloque. Una lectura en vuelo por sesión; si se solapa, esa muestra se pierde.
     */
    const measureCache = (sid: string, sent: boolean): void => {
      // Only feeds the tour counters: no conversation fetch unless they are recording.
      if (!statsRecording() || reciteBusy.has(sid)) return
      reciteBusy.add(sid)
      void cacheTotals(sid)
        .then((totals) => {
          if (!totals) return
          const prev = reciteTrack.get(sid)
          if (prev && totals.read >= prev.read && totals.write >= prev.write) {
            const where = prev.sent ? "With" : "Without"
            countStat("plan", `cacheRead${where}`, totals.read - prev.read)
            countStat("plan", `cacheWrite${where}`, totals.write - prev.write)
          }
          reciteTrack.set(sid, { sent, read: totals.read, write: totals.write })
        })
        .finally(() => reciteBusy.delete(sid))
    }

    /** Añade el bloque a la petición de la raíz con plan activo. Nunca lanza: un fallo se registra. */
    const reciteInto = (event: { sessionID: unknown; messages?: unknown }): void => {
      try {
        const sid = String(event.sessionID)
        const plan = readPlan(sid)
        // The note of the open subagents and jobs (core/open-work.ts) rides in the same block, never in a second one.
        const work = openWorkFor(sid)
        if (!plan?.active && work === undefined) {
          compacted.delete(sid)
          reciteTrack.delete(sid)
          return
        }
        let block: string | undefined
        const planText = plan?.active && (reciteMode === "always" || compacted.has(sid)) ? reciteBlock(plan) : undefined
        const text = [planText, work].filter((part): part is string => part !== undefined).join("\n\n")
        if (text !== "") {
          // Not tied to modules.redact: outboundRedact is the module's engine, or the lazy one when it is off.
          const redact = deps.redact ?? ((text: string) => outboundRedact?.(text))
          block = redact(text)
          // Sin motor de redacción el bloque no sale: mejor no recitar que mandar títulos en claro.
          if (block === undefined && !reciteNoRedact) {
            reciteNoRedact = true
            pluginLog("warn", "[apex.plan] recite skipped: no redaction engine")
          }
        }
        const sent = block !== undefined
        if (block !== undefined) {
          const messages = (event.messages ?? []) as unknown[]
          // Marked, so the ephemeral filter (core/ephemeral-notes.ts) does not read it as a turn boundary.
          event.messages = [...messages, { role: "user", content: [{ type: "text", text: block }], metadata: { [APEX_RECITE_META]: true } }]
          countStat("plan", "reciteRequests")
          gaugeStat("plan", "reciteChars", block.length)
          gaugeStat("plan", "reciteTokens", Math.ceil(block.length / 4))
        } else {
          countStat("plan", "plainRequests")
        }
        measureCache(sid, sent)
      } catch (error) {
        console.error(`[apex.plan] recite failed, ignored: ${String(error)}`)
      }
    }
    if (reciteMode !== "off") {
      // One hook, so the registration count of 2.4.8 holds. The first request after a compaction reads the session's open
      // subagents and jobs (fresh at that moment: no race with the compaction event) and leaves the note for `reciteInto`.
      yield* ctx.session.hook("context", (event) =>
        Effect.promise(async () => {
          const sid = String((event as { sessionID?: unknown }).sessionID)
          if (takeFlag(sid)) {
            try {
              const info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never }))) as { parentID?: unknown } | undefined
              if (info?.parentID == null) setOpenWork(sid, await (deps.openWork ?? ((id) => collectOpenWork((path) => serverRequest(ctx, "GET", path), id)))(sid))
            } catch (error) {
              console.error(`[apex.plan] open work not collected, ignored: ${String(error)}`)
            }
          }
          reciteInto(event as never)
        }),
      )
    }

    // --- Delegaciones: `[step N]` en execute.before de `subagent` ------------
    // (Los hooks de herramienta corren en la instancia de la location de la
    // sesión — fase 0 —, así que aquí no hace falta el dueño del bus.)
    const dependencyMode: DependencyMode = config.dependencies ?? "warn"

    /**
     * Texto del bloqueo si el freno (plan.dependencies) impide esta delegación; undefined si pasa.
     * Nunca lanza: un fallo propio se registra y la llamada sigue su curso.
     */
    const beforeDelegation = async (event: { tool: string; sessionID: unknown; input: unknown }): Promise<string | undefined> => {
      try {
        if (event.tool === "shell") {
          // Procesos de fondo: la foto antes de la orden; la diferencia sale en execute.after (afterShell).
          const caller = String(event.sessionID)
          const rootID = await root(caller)
          linkSession(caller, rootID)
          shellBefore.set(caller, { table: processTable(), command: String((event.input as { command?: unknown } | undefined)?.command ?? "") })
          return undefined
        }
        if (event.tool === "question") {
          // Build pregunta a la persona: el paso que la pregunta nombra (o el único que Build tiene en curso)
          // espera a la persona hasta que contesta (afterQuestion). Solo la raíz pregunta.
          const caller = String(event.sessionID)
          const rootID = await root(caller)
          const plan = readPlan(rootID)
          if (caller !== rootID || !plan?.active) return undefined
          const summary = questionSummary(event.input) || "question"
          const named = stepsNamedIn(summary, plan).filter((id) => !isFinished(plan.steps.find((s) => s.id === id)!.status))
          const ownOpen = plan.steps.filter((step) => step.status === "in-progress" && step.childSessionID === undefined).map((step) => step.id)
          const target = named.length ? named : ownOpen.length === 1 ? ownOpen : []
          for (const id of target) commitPlan(rootID, (p) => (p ? patchStep(p, id, { status: "blocked", question: summary }) : p))
          return undefined
        }
        if (event.tool !== "subagent") return undefined
        const input = event.input as { prompt?: string; sessionID?: string; agent?: string } | undefined
        const caller = String(event.sessionID)
        const rootID = await root(caller)
        const plan = readPlan(rootID)
        if (!plan?.active) return undefined

        // Child continuation (answer to its NEEDS): back to 'in progress'. Same attempt (METRICS.md §3).
        const continued = typeof input?.sessionID === "string" ? input.sessionID : undefined
        if (continued) {
          const ref = sharedTracker().find(continued)
          if (ref) {
            const before = readPlan(ref.rootID)?.steps.find((s) => s.id === ref.stepID)?.status
            if (before === "delivered" || before === "in-progress") sharedTracker().correction(continued)
            commitPlan(ref.rootID, (p) => (p ? patchStep(p, ref.stepID, { status: "in-progress", note: undefined }) : p))
          }
          return undefined
        }

        const drift = driftOf(rootID)
        const prompt = input?.prompt ?? ""
        let line = parseStepLine(prompt)
        if (!line) {
          // Sin `[step N]` (drift A): se liga a un paso solo si es inequívoco; si no, se avisa y el plan no se toca.
          const mapped = mapUnmarked(plan, input?.agent, prompt)
          if (mapped === undefined) {
            queueDrift(caller, "plan-drift", `[apex · plan] subagent ${input?.agent ?? "?"} called with no "[step N]" first line and no single pending step matches. Mark the brief "[step N]" or update the plan (apex_plan_update).`)
            if (countDelegation(drift)) queueDrift(caller, "plan-nudge", nudgeText(plan, drift))
            return undefined
          }
          line = { step: mapped }
          queueDrift(caller, "plan-link", `[apex · plan] delegation linked to step ${mapped} automatically (no "[step N]" mark). Start briefs with "[step N]".`)
        }
        const step = line.step
        if (!plan.steps.some((s) => s.id === step)) return undefined

        const verdict = delegationVerdict(dependencyMode, step, stepWaitingOn(plan, step))
        if (verdict.action === "block") return verdict.text
        if (verdict.action === "warn") {
          // Aviso visible al agente que delega; si el aviso falla, la delegación sigue.
          try {
            await Effect.runPromise(
              ctx.session.synthetic({
                sessionID: caller as never,
                text: await noteFor(ctx, caller, verdict.text),
                resume: false,
              } as never),
            )
          } catch (error) {
            console.error(`[apex.plan] could not warn about pending dependencies: ${String(error)}`)
          }
        }

        // The attempt opens before assigning: the `[step N]` line with what Build declared (METRICS.md §3).
        const role = String(input?.agent ?? "unknown")
        const ref = sharedTracker().open({
          rootID,
          stepID: step,
          parentSessionID: caller,
          goalVersion: plan.version,
          role,
          briefLen: (input?.prompt ?? "").length,
          line,
          brief: input?.prompt ?? "",
        })
        // Tour («Swarm»): tareas delegadas en total y por rol.
        countStat("swarm", "attempts")
        countStat("swarm", `role.${role}`)
        commitPlan(rootID, (p) => (p ? patchStep(p, step, { status: "in-progress", note: undefined, attemptID: ref.attemptID }) : p))
        if (countDelegation(drift)) queueDrift(caller, "plan-nudge", nudgeText(readPlan(rootID) ?? plan, drift))
        return undefined
      } catch (error) {
        console.error(`[apex.plan] failed reading a delegation, ignored: ${String(error)}`)
        return undefined
      }
    }

    // Un bloqueo se traslada como fallo de la llamada (Tool.Error): la herramienta no se ejecuta.
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.promise(() => beforeDelegation(event)).pipe(
        Effect.flatMap((blocked) => (blocked ? Effect.fail(new Tool.Error({ message: blocked })) : Effect.void)),
      ),
    )

    // --- Eventos del bus (un único dueño por proceso) ------------------------
    yield* ctx.event.subscribe().pipe(
      Stream.tap((event) =>
        Effect.promise(async () => {
          if (!owned()) return
          try {
            const e = event as { type: string; data?: Record<string, unknown> }
            switch (e.type) {
              case "session.execution.started": {
                const sid = String(e.data?.sessionID ?? "")
                // Hija ya enlazada que vuelve a correr (reanudada tras una interrupción): vuelve a «generando».
                if (sid && sharedTracker().find(sid)) return void childMap().set(sid, "generating")
                if (!sid) return
                // ¿Es la hija de una delegación marcada? (enlace por parentID; el
                // bus no emite session.created — fase 0)
                const info = await childInfo(sid)
                const parentID = info?.parentID
                if (!parentID || !sharedTracker().pending(parentID)) return
                // Pairing by the child's brief `[step N]`; without a mark, the first one waiting.
                const firstText = firstUserText(await childMessages(sid))
                const ref = sharedTracker().link(sid, {
                  parentSessionID: parentID,
                  ...(firstText !== undefined ? { firstText } : {}),
                  role: String(info?.agent ?? "unknown"),
                  requestedModel: formatRef(info?.model),
                })
                if (!ref) return
                commitPlan(ref.rootID, (p) => (p ? patchStep(p, ref.stepID, { childSessionID: sid }) : p))
                childMap().set(sid, "generating")
                // Exploration (F4, off by default): swarm.ts sets the hook when swarm.explore is on.
                await runLinkHook({ ref, childSessionID: sid, requested: formatRef(info?.model) })
                return
              }
              case "session.execution.succeeded": {
                const sid = String(e.data?.sessionID ?? "")
                // The note of the open work (core/open-work.ts) lives for the turn after a compaction.
                if (sid) clearOpenWork(sid)
                const ref = sharedTracker().find(sid)
                if (!ref) return
                const saved = commitPlan(ref.rootID, (p) =>
                  p && p.steps.find((s) => s.id === ref.stepID)?.status === "in-progress"
                    ? patchStep(p, ref.stepID, { status: "delivered" })
                    : p,
                )
                childMap().delete(sid)
                await recordClose(ref, sid, saved)
                // Procesos que la hija dejó vivos: el paso se cierra igual, pero la persona y el modelo lo saben.
                const alive = taskProcesses(ref.rootID).filter((proc) => proc.sessionID === sid)
                if (alive.length > 0) {
                  const list = alive.map((proc) => `pid ${proc.pid} (${proc.head})`).join("; ")
                  // Model only: automatic status, no person bubble. It enters with the root's next turn.
                  queueDrift(ref.rootID, "plan-proc", `[apex · plan] step ${ref.stepID} closed with ${alive.length} background process(es) still running: ${list}. Stop them from the panel, or keep them on purpose.`)
                }
                return
              }
              case "session.execution.failed": {
                const sid = String(e.data?.sessionID ?? "")
                // The note of the open work (core/open-work.ts) lives for the turn after a compaction.
                if (sid) clearOpenWork(sid)
                const ref = sharedTracker().find(sid)
                if (!ref) return
                const error = e.data?.error as { type?: string } | undefined
                const saved = commitPlan(ref.rootID, (p) =>
                  p ? patchStep(p, ref.stepID, { status: "failed", note: error?.type ?? "error" }) : p,
                )
                childMap().delete(sid)
                await recordClose(ref, sid, saved, error?.type ?? "error")
                return
              }
              case "session.execution.interrupted": {
                // Interrumpida (la persona la paró o apex la reinició): el paso NO se cierra, porque la persona
                // puede reanudarla. Solo se quita la marca de «generando»: el dueño pasa a ocioso.
                const sid = String(e.data?.sessionID ?? "")
                // The note of the open work (core/open-work.ts) lives for the turn after a compaction.
                if (sid) clearOpenWork(sid)
                if (sid && sharedTracker().find(sid)) childMap().set(sid, "idle")
                return
              }
              case "session.compaction.ended": {
                // after-compaction: desde aquí el bloque va en cada petición de la raíz hasta cerrar el plan.
                const sid = String(e.data?.sessionID ?? "")
                if (sid && reciteMode === "after-compaction") compacted.add(sid)
                // The first request after it carries the open subagents and jobs, in the same block (core/open-work.ts).
                if (sid && reciteMode !== "off") flagForNote(sid)
                return
              }
              case "session.inbox.enqueued": {
                // El informe de la hija llega a la madre como aviso en el inbox:
                // ahí viaja el bloque NEEDS (fase 0: item.payload.text).
                const item = e.data?.item as { payload?: { text?: string } } | undefined
                const text = item?.payload?.text ?? ""
                const kind = text.includes("NEEDS") ? parseNeeds(text) : null
                const verdict = text.includes("VERDICT") ? parseVerdict(text) : undefined
                if (!kind && !verdict) return
                for (const match of text.matchAll(/ses_[A-Za-z0-9]+/g)) {
                  const ref = sharedTracker().find(match[0])
                  if (!ref) continue
                  // `oracle` verdict (METRICS.md §5): counts against the reviewed step.
                  if (verdict && ref.role === "oracle") {
                    sharedTracker().note(ref.attemptID, { oracle: verdict })
                    sharedTracker().card(ref.attemptID)
                  }
                  if (!kind) return
                  sharedTracker().needs(match[0], kind)
                  commitPlan(ref.rootID, (p) => (p ? patchStep(p, ref.stepID, { status: "blocked", note: kind }) : p))
                  return
                }
                return
              }
              case "session.moved": {
                const sid = String(e.data?.sessionID ?? "")
                if (!sid) return
                try {
                  const info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never }))) as { parentID?: string }
                  if (info?.parentID) return
                } catch {
                  return
                }
                const location = e.data?.location as { directory?: string } | undefined
                const directory = location?.directory
                if (!directory) return
                const projectID = typeof e.data?.projectID === "string" ? e.data.projectID : undefined
                commitRecord(sid, (record) => notePlace(record, { directory, ...(projectID ? { projectID } : {}) }))
                return
              }
            }
          } catch (error) {
            console.error(`[apex.plan] failed processing an event, ignored: ${String(error)}`)
          }
        }),
      ),
      Stream.runDrain,
      Effect.forkScoped,
    )

    // --- Comando /apex-plan ---------------------------------------------------
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-plan",
        description:
          "Show this task's plan. With `list`, the machine's plans; with an ID (last 8 from /apex-plan list), that plan",
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            const rootID = yield* Effect.promise(() => root(sessionID))
            const argument = planCommandArgument(input.prompt)
            const plans = listPlans()
            const text = yield* Effect.promise(async () =>
              planCommandText({ rootID, argument, plans, load: (id) => readPlan(id) }),
            )
            // Enlace al panel del plan que se muestra (ui.panel.backend); sin enlace, el texto tal cual.
            const target = panel ? panelRootFor(argument, rootID, plans) : undefined
            const url = panel && target ? yield* Effect.promise(() => planPanelLink(panel, target, readPlan(target))) : null
            // Respuesta de comando solo para la persona (core/hidden-messages.ts): sin turno del modelo.
            yield* Effect.promise(() => sayHidden(ctx, sessionID, appendPanelLine(text, url)))
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => console.error(`[apex.plan] /apex-plan failed: ${String(cause)}`)),
            ),
          ),
      })
    })

    // --- Estado de las hijas y deriva C (cambio 5 de 2.1) ---------------------
    // Una hija que queda ociosa: su turno terminó (estado real del paso en el panel). La raíz con pasos
    // abiertos y ninguna delegación cuenta sus turnos: cada `reminderEvery`, un recordatorio con su siguiente turno.
    yield* ctx.session.hook("experimental.idle", (idle) =>
      Effect.promise(async () => {
        try {
          const sid = String(idle.sessionID)
          let info: { parentID?: string } | undefined
          try {
            info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never }))) as { parentID?: string }
          } catch {
            return
          }
          if (info?.parentID) {
            if (sharedTracker().find(sid)) childMap().set(sid, "idle")
            return
          }
          if ((idle.background?.length ?? 0) > 0) return
          const plan = readPlan(sid)
          if (!plan?.active || openStepIDs(plan).length === 0) return
          if (countTurn(driftOf(sid), reminderEvery)) {
            queueDrift(sid, "plan-reminder", `[apex · plan] ${openStepIDs(plan).length} step(s) open and no subagent delegated yet. Update the plan (apex_plan_update) or delegate the next open step.`)
          }
        } catch (error) {
          console.error(`[apex.plan] idle bookkeeping failed, ignored: ${String(error)}`)
        }
      }),
    )

    // --- Mensaje de la persona con pasos viejos: el aviso viaja con este turno ---
    yield* ctx.session.hook("prompt", (event) =>
      Effect.sync(() => {
        // Mensajes de apex (sayHidden, entregas de eventos) no son la persona: no cuentan.
        const meta = event.metadata
        if (meta?.[HIDDEN_FLAG] === true || meta?.[APEX_DELIVERED_META] !== undefined) return
        const sid = String(event.sessionID)
        const plan = readPlan(sid)
        if (!plan?.active) return
        const stale = staleSteps(plan, Date.now())
        if (stale.length === 0) return
        queueDrift(sid, "plan-stale", `[apex · plan] steps ${stale.join(", ")} in progress for 30+ min with no update. Check them, or update the plan (apex_plan_update).`)
        // Se entrega ya, con este mensaje (sin `resume`): la cola de core/notes.ts la vacía userTurn.
        void userTurn(ctx, sid).catch((error) => console.error(`[apex.plan] stale note not admitted: ${String(error)}`))
      }),
    )

    // --- Nota al cerrar: raíz ociosa con pasos sin terminar -------------------
    if (config.closeCheck ?? true) {
      yield* ctx.session.hook("experimental.idle", (idle) =>
        Effect.promise(async () => {
          try {
            const sid = String(idle.sessionID)
            // Solo la raíz del árbol, y solo sin hijas trabajando.
            if ((idle.background?.length ?? 0) > 0) return
            let info: { parentID?: string } | undefined
            try {
              info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never }))) as { parentID?: string }
            } catch {
              return
            }
            if (info?.parentID) return
            const plan = readPlan(sid)
            if (!plan?.active) return

            const unfinished = summarizeUnfinished(plan)
            if (!unfinished) {
              // Todo entregado o saltado: la lista se cierra sola, sin avisos.
              commitPlan(sid, (p) => (p ? { ...p, active: false, closedAt: Date.now() } : p))
              return
            }
            // Se avisa solo si hay un paso abierto que aún no se avisó (nuevo, añadido o reabierto).
            if (freshOpenIDs(plan).length === 0) return
            commitPlan(sid, (p) => (p ? { ...p, noticedOpen: openStepIDs(p) } : p))
            // Model only (no person bubble: automatic reminder). Idle mode (core/notes.ts): merged with the other idle
            // notes of the session into one wake.
            await sendNote(ctx, sid, {
              kind: "plan",
              text: `[apex · plan] ${unfinished}. Continue, or mark them (apex_plan_update). Stopping on purpose: if already said why, end with no text; else say why in one line.`,
              mode: "idle",
            })
          } catch (error) {
            console.error(`[apex.plan] close note failed, ignored: ${String(error)}`)
          }
        }),
      )
    }

    yield* Effect.logInfo(
      `[apex.plan] active (minSteps=${config.minSteps ?? 3}, closeCheck=${config.closeCheck ?? true}, dependencies=${dependencyMode}, recite=${reciteMode}, bus owner=${state.owner === token})`,
    )
  })
}
