/**
 * Plan store: the detail file, commit listeners, summaries and the `/apex-plan` list, the process-wide state (bus owner,
 * child states), and `commitPlan` over the machine registry. Split out of plan.ts in 2.4.12 with no change in behaviour.
 */
import { commandArgument } from "./command-args.js"
import { accessSync, constants, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { commitRecord, listRecords, readRecord, type RootRecord } from "./registry.js"
import { taskProcesses } from "./plan-processes.js"
import type { PlanDetail, PlanView, PlanViewDetail } from "../rpc-ui.js"
import { PlanState, StepStatus, stampTransitions } from "./plan-tree.js"
import { oneLine, renderPlan } from "./plan-text.js"
import { ChildState, planView } from "./plan-live.js"
import { personSay, sayN } from "./speaking.js"
import { EN, ES } from "./text/plan-text.js"

const say = personSay(EN, ES)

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
  /** Ruta del fichero de detalle, si el plan tiene uno que existe (`/apex-plan list` la enseña). */
  detailPath?: string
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
    const detail = planDetailInfo(plan)
    out.push({
      rootID: record.rootID,
      goal: plan.goal,
      active: plan.active,
      entregados: plan.steps.filter((step) => step.status === "delivered").length,
      total: plan.steps.length,
      version: plan.version,
      updatedAt: record.updatedAt,
      ...(last?.directory ? { directory: last.directory } : {}),
      ...(detail ? { detailPath: detail.path } : {}),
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

export const shortGoal = (goal: string, max = 60): string => (goal.length > max ? `${goal.slice(0, max - 1)}…` : goal)

/** Numbered list for `/apex-plan list`: trimmed goal, progress, active/closed, last 8 chars of root ID. */
export function renderPlanList(plans: PlanSummary[], current?: string): string {
  if (plans.length === 0) return say("listNone")
  const lines = [sayN(say, "list", plans.length)]
  plans.forEach((plan, index) => {
    const where = plan.directory ? ` · ${basename(plan.directory)}` : ""
    const mine = plan.rootID === current ? ` · ${say("thisSession")}` : ""
    const state = say(plan.active ? "active" : "closed")
    lines.push(
      `${index + 1}. ${plan.rootID.slice(-8)} · ${state} · ${say("delivered", { n: plan.entregados, total: plan.total })} · v${plan.version} · ${shortGoal(oneLine(plan.goal.split("\n").find((line) => line.trim().length > 0) ?? plan.goal))}${where}${mine}`,
    )
    if (plan.detailPath) lines.push(`   ${say("detail", { path: plan.detailPath })}`)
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

/** Línea «Detail: <ruta>» de `/apex-plan` si el plan tiene fichero de detalle que se puede leer. */
export function detailLineOf(plan: PlanState): string | undefined {
  const info = planDetailInfo(plan)
  return info ? say("detail", { path: info.path }) : undefined
}

/** Aviso al final de `/apex-plan` sin argumento: cuántos otros planes hay. Null si no hay ninguno. */
export function otherPlansLine(plans: PlanSummary[], current: string): string | null {
  const others = plans.filter((plan) => plan.rootID !== current).length
  return others > 0 ? say("others", { n: others }) : null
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
  // The detail path goes under the plan, when the plan has a detail file.
  const withDetail = (text: string, plan: PlanState): string => {
    const line = detailLineOf(plan)
    return line ? `${text}\n${line}` : text
  }
  if (argument) {
    const found = matchPlan(plans, argument)
    if (found === "ambiguous") return say("ambiguous", { id: argument })
    if (!found) return say("notFound", { id: argument })
    const plan = load(found.rootID)
    return plan ? withDetail(renderPlan(plan), plan) : say("unreadable", { id: argument })
  }
  const plan = load(rootID)
  const base = plan ? withDetail(renderPlan(plan), plan) : say("none")
  const other = otherPlansLine(plans, rootID)
  return other ? `${base}\n${other}` : base
}


// ---------------------------------------------------------------------------
// Estado de proceso (único dueño del bus por proceso; fase 0: el bus es global)
// ---------------------------------------------------------------------------

export interface PlanProcessState {
  owner?: string
  /** Raíces compactadas desde su último plan cerrado (plan.recite = after-compaction). */
  compacted?: Set<string>
  /** Estado real de cada sesión hija delegada: generando, o ociosa tras su turno (ver el bus y el idle). */
  children?: Map<string, ChildState>
  /** plan.checks: steps (per root) whose files changed since their check last ran. Lives here to survive a hot reload. */
  checkDirty?: Map<string, Set<number>>
  /** plan.checks: roots with a check run in flight, and the abort handle of each (see core/plan-check-flow.ts). */
  checking?: Map<string, { abort: AbortController; again: boolean }>
  /** plan.todoAlias: the "OpenCode's own todowrite is on" line was already logged. */
  todoAliasLogged?: boolean
}

// Pending delegations and links live in the attempt ledger (sharedTracker): no longer here.
const CELL = Symbol.for("apex.plan.state.v2")

export function processState(): PlanProcessState {
  const bag = globalThis as Record<symbol, PlanProcessState | undefined>
  if (!bag[CELL]) bag[CELL] = {}
  return bag[CELL]
}

/** Estado real de las hijas delegadas (el mapa vivo: solo lo escribe el bus y el idle de register). */
export const childMap = (): Map<string, ChildState> => (processState().children ??= new Map())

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

export const readPlan = (rootID: string, dir?: string): PlanState | undefined => planFromRecord(readRecord(rootID, dir as never))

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
