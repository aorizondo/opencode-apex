/**
 * Plan tree and rules (pure): the step and plan shapes, config, validation, status transitions, ready/blocked steps,
 * delegation drift, and `applyUpdate`. No I/O. Split out of plan.ts in 2.4.12 with no change in behaviour.
 */
import { shadow } from "./shadow.js"
import { oneLine } from "./plan-text.js"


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
  /**
   * plan.checks: shell command that proves the step is done. Only ever written by the plan tools (never read from a
   * project file) and run by apex under the permission rules of `checkBy`.
   */
  check?: string
  /** Who wrote `check`: the session and agent whose permission rules decide whether it may run (core/plan-checks.ts). */
  checkBy?: { sessionID: string; agent: string }
  /** Last result of `check`, or why it could not run. Cleared when `check` changes. */
  checked?: StepCheck
  updatedAt: number
}

/** Result of a step's check. `tail` is the last lines of its output (already redacted) or the reason it did not run. */
export interface StepCheck {
  state: "pass" | "fail" | "timeout" | "not-run"
  at: number
  /** Exit code of a failed check. */
  exit?: number
  tail?: string
  /** Failures in a row (fail or timeout), this one included. A pass clears it. */
  fails?: number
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
  /** 2.4.12, opt-in: steps may carry a `check` that apex runs at the end of the turn (core/plan-checks.ts). */
  checks?: boolean
  /** Seconds before a check is stopped. */
  checkTimeoutSec?: number
  /** 2.4.12, opt-in: edits on a step's `files` move it to in progress (core/plan-progress.ts). */
  progress?: boolean
  /** 2.4.12, opt-in: a `todowrite` tool over the plan (core/plan-todo.ts). */
  todoAlias?: boolean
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
  /** plan.checks: command proving the step is done, and who wrote it (set by the tool, never by the model's input). */
  check?: string
  checkBy?: { sessionID: string; agent: string }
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
    ...(step.check ? { check: step.check, ...(step.checkBy ? { checkBy: step.checkBy } : {}) } : {}),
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
    /** plan.checks: files the step is expected to touch, and its check command ("" removes it). */
    files?: string[]
    check?: string
    /** Set by the tool from the calling session, never by the model. */
    checkBy?: { sessionID: string; agent: string }
  }[]
  /**
   * Pasos nuevos. `parent` y `dependsOn` apuntan a IDs existentes o a los propios pasos nuevos de
   * este mismo `add`, que reciben IDs consecutivos desde lastID + 1 (en el mismo orden).
   */
  add?: {
    title: string
    specialist?: string
    after?: number
    parent?: number
    dependsOn?: number[]
    files?: string[]
    check?: string
    checkBy?: { sessionID: string; agent: string }
  }[]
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
    const { id, parent, dependsOn, verified: _verified, verifiedNote, closeNote: _closeNote, check, checkBy, files, ...rest } = patch
    const links: Partial<PlanStep> = {
      // A new or removed check drops the old result: it proved something else.
      ...(check !== undefined ? { check: check.trim() || undefined, checkBy: check.trim() ? checkBy : undefined, ...(check.trim() !== (next.steps.find((s) => s.id === id)?.check ?? "") ? { checked: undefined } : {}) } : {}),
      ...(files !== undefined ? { files: files.length ? files : undefined } : {}),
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
      ...(added.files?.length ? { files: added.files } : {}),
      ...(added.check?.trim() ? { check: added.check.trim(), ...(added.checkBy ? { checkBy: added.checkBy } : {}) } : {}),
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

