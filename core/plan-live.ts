/**
 * Plan views (pure): who owns each step and what the plan waits on, and the `PlanView` the panel and `plan.view` draw.
 * Split out of plan.ts in 2.4.12 with no change in behaviour.
 */
import type { PlanView, PlanViewDetail, PlanViewProcess, PlanViewStep } from "../rpc-ui.js"
import { PlanState, PlanStep, isFinished, orderedSteps, stepWaitingOn } from "./plan-tree.js"
import { renderPlanMarkdown } from "./plan-text.js"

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
      ...(step.checked ? { check: step.checked.state } : {}),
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

