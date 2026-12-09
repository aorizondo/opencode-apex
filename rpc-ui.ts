/**
 * Contrato del RPC de solo lectura `apex-ui` (namespace de la interfaz).
 *
 * Sin imports a propósito: lo comparten el servidor (ui.ts), la TUI (dist/tui.js, fuente en
 * client/tui.tsx) y la GUI experimental, y ninguna de las tres debe arrastrar código de servidor.
 * Los tipos de salida van aquí por la misma razón; plan.ts los usa para `planView`.
 */

const OBJECT = "object" as const
const STRING = "string" as const
const INTEGER = "integer" as const

const ANY = { type: OBJECT, additionalProperties: true }

const SESSION_INPUT = {
  type: OBJECT,
  properties: { sessionID: { type: STRING } },
  required: ["sessionID"],
  additionalProperties: true,
}

/** Cuerpo de `plan.updated`: la raíz cuyo plan cambió y su versión nueva. */
const PLAN_UPDATED = {
  type: OBJECT,
  properties: { rootID: { type: STRING }, version: { type: INTEGER } },
  required: ["rootID", "version"],
  additionalProperties: true,
}

/** Definición del namespace `apex-ui` (la registra ui.ts y la consumen las partes gráficas). */
export const UI_RPC_DEFINITION = {
  id: "apex-ui",
  methods: {
    /** `{ sessionID }` → `{ rootID, plan }` (plan null si la raíz no tiene lista). */
    "plan.get": { input: SESSION_INPUT, output: ANY },
    /** `{ sessionID }` → `{ rootID, plan: PlanView | null }`: la lista lista para pintar (ver PlanView). */
    "plan.view": { input: SESSION_INPUT, output: ANY },
    /** `{ sessionID }` → `{ path, markdown, updatedAt }` (el detalle del plan) o `{ error }`. Tope 200 KB. */
    "plan.detail": { input: SESSION_INPUT, output: ANY },
    /** `{ sessionID }` → `{ rootID, forms }`: formularios de apex sin contestar. */
    "forms.pending": { input: SESSION_INPUT, output: ANY },
  },
  events: {
    /** Tras cada commit correcto del plan de una raíz: `{ rootID, version }`. Solo en vivo (no se repite). */
    "plan.updated": { schema: PLAN_UPDATED },
  },
}

export type PlanStepStatus = "pending" | "in-progress" | "delivered" | "blocked" | "failed" | "skipped"

/** Un paso en orden de vista: los hijos siguen a su padre y `depth` es la sangría (0 = raíz). */
export interface PlanViewStep {
  id: number
  title: string
  status: PlanStepStatus
  depth: number
  /** Padre (árbol de subpasos), si lo tiene. */
  parent?: number
  /** Todas sus dependencias, terminadas o no. Ausente si no depende de nadie. */
  dependsOn?: number[]
  /** Pasos que lo tienen en `dependsOn` (todos, terminados o no). Los hijos no: los muestra el árbol. */
  dependents?: number[]
  /** Pasos abiertos que lo bloquean (dependencias sin terminar y hijos abiertos). Ausente si no espera a nadie. */
  waitingOn?: number[]
  note?: string
  /** Hora (ms) en que el paso pasó a en curso por primera vez. Ausente si nunca empezó. */
  startedAt?: number
  /** Hora (ms) en que el paso se cerró por última vez (entregado, saltado o fallido). */
  finishedAt?: number
  /** (finishedAt ?? now) - startedAt. Solo si hay startedAt. */
  durationMs?: number
}

/** Fichero de detalle del plan: ruta y hora de su última escritura. */
export interface PlanViewDetail {
  path: string
  updatedAt: number
}

/** Lo que pinta la TUI. `done` cuenta solo los entregados (como «Entregados» del Markdown). */
export interface PlanView {
  version: number
  goal: string
  /** renderPlanMarkdown: el mismo Markdown que ve la persona en el fichero del plan. */
  markdown: string
  progress: {
    done: number
    total: number
    /** Primer paso en curso, en orden de vista. */
    current?: { id: number; title: string }
  }
  steps: PlanViewStep[]
  /** Hora de creación del plan (ms). */
  createdAt: number
  /** Hora de cierre (ms), si el plan está cerrado. */
  closedAt?: number
  /** (closedAt ?? now) - createdAt. */
  elapsedMs: number
  /** Hora del servidor al calcular la vista: el cliente la usa para corregir el desfase al contar en vivo. */
  now: number
  /** Fichero de detalle, si el plan tiene uno que existe. */
  detail?: PlanViewDetail
}

/** Respuesta de `plan.detail` con éxito: el Markdown del detalle. */
export interface PlanDetail {
  path: string
  markdown: string
  updatedAt: number
}

/** Respuesta de `plan.view`. Sin `sessionID` responde `{ error }`, como el resto de métodos. */
export interface PlanViewOutput {
  rootID?: string
  plan?: PlanView | null
  error?: string
}

/** Cuerpo del evento `plan.updated`. */
export interface PlanUpdatedEvent {
  rootID: string
  version: number
}
