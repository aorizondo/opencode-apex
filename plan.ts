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
 * Fase 2 (recitado por el hook `context` y medición A/B) queda fuera de este
 * fichero a propósito: primero se mide (ver PLAN.md «Medición»).
 */

import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import { randomUUID } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import type { Plugin } from "@opencode/plugin/effect"
import { commitRecord, listRecords, notePlace, readRecord, type RootRecord } from "./core/registry.js"
import { resolveRootSessionID } from "./core/advisor-session.js"
import { sayHidden } from "./core/hidden-messages.js"
import { readServerPassword, resolveServerEndpoint, type ServerEndpoint } from "./core/server-endpoint.js"
import { currentServer } from "./core/ui-server.js"
import { planPanelUrl } from "./endpoints.js"
import type { PanelBackend } from "./core/config.js"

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
  status: StepStatus
  childSessionID?: string
  /** Tipo del NEEDS cuando está bloqueado, o primera línea del fallo. */
  note?: string
  updatedAt: number
}

export interface PlanState {
  goal: string
  steps: PlanStep[]
  source?: string
  version: number
  active: boolean
  createdAt: number
  updatedAt: number
  closedAt?: number
  /** Último ID repartido: los IDs son estables y no se reutilizan tras un remove. */
  lastID?: number
  /** Hash del último aviso de cierre, para no repetirlo. */
  closeNoticeHash?: string
}

export interface PlanConfig {
  /** Con un plan de estos pasos o más, el agente registra la lista (lo usa el prompt). */
  minSteps?: number
  /** Nota al quedar ociosa la raíz con pasos sin terminar. */
  closeCheck?: boolean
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

/** Parche de un paso; devuelve un plan nuevo (no muta). Pasos desconocidos se ignoran. */
export function patchStep(plan: PlanState, id: number, patch: Partial<PlanStep>, now: number = Date.now()): PlanState {
  let touched = false
  const steps = plan.steps.map((step) => {
    if (step.id !== id) return step
    touched = true
    return { ...step, ...patch, id: step.id, updatedAt: now }
  })
  return touched ? { ...plan, steps, updatedAt: now } : plan
}

export interface PlanUpdate {
  goal?: string
  set?: { id: number; status?: StepStatus; title?: string; note?: string; specialist?: string }[]
  add?: { title: string; specialist?: string; after?: number }[]
  remove?: number[]
}

/** Cambio del plan pedido por el modelo (`apex_plan_update`): sube la versión. */
export function applyUpdate(plan: PlanState, update: PlanUpdate, now: number = Date.now()): PlanState {
  let next: PlanState = { ...plan }
  if (typeof update.goal === "string" && update.goal.trim()) next.goal = update.goal.trim()
  for (const patch of update.set ?? []) {
    const { id, ...rest } = patch
    next = patchStep(next, id, rest, now)
  }
  if (update.remove?.length) {
    const drop = new Set(update.remove)
    next = { ...next, steps: next.steps.filter((step) => !drop.has(step.id)) }
  }
  for (const added of update.add ?? []) {
    const id = Math.max(next.lastID ?? 0, ...next.steps.map((step) => step.id)) + 1
    next = { ...next, lastID: id }
    const step: PlanStep = {
      id,
      title: added.title,
      ...(added.specialist ? { specialist: added.specialist } : {}),
      status: "pending",
      updatedAt: now,
    }
    const at = added.after !== undefined ? next.steps.findIndex((s) => s.id === added.after) + 1 : next.steps.length
    const steps = [...next.steps]
    steps.splice(at <= 0 ? steps.length : at, 0, step)
    next = { ...next, steps }
  }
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

/** El bloque que ve la persona (y, en fase 2, el modelo). Formato de PLAN.md. */
export function renderPlan(plan: PlanState): string {
  const lines = [`[apex · plan v${plan.version}] Objetivo: ${plan.goal}`]
  for (const step of plan.steps) {
    const who = step.specialist ? ` (${step.specialist})` : ""
    const child = step.childSessionID ? ` · ${step.childSessionID}` : ""
    const note = step.note ? ` · ${step.note}` : ""
    lines.push(`${ICONS[step.status]} ${step.id} ${step.title}${who}${step.status === "in-progress" ? child : note ? note : ""}`)
  }
  return lines.join("\n")
}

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
    `- Versión: ${plan.version}`,
    `- Estado: ${plan.active ? "activo" : "cerrado"}`,
    `- Entregados: ${delivered}/${plan.steps.length}`,
    "",
    "## Pasos",
    "",
  ]
  for (const step of plan.steps) {
    const who = step.specialist ? ` _(${step.specialist})_` : ""
    const note = step.note ? ` — ${oneLine(step.note)}` : ""
    lines.push(`- [${MARKS[step.status]}] ${step.id}. ${oneLine(step.title)}${who}${note} <!-- step: ${step.id} -->`)
  }
  lines.push(
    "",
    "## Comentarios",
    "",
    "_Escribe aquí tus comentarios sobre el plan; apex los vigilará más adelante._",
    "",
  )
  return lines.join("\n")
}

/** «pasos sin terminar: 3 (bloqueado: user), 4» — null si no queda nada. */
export function summarizeUnfinished(plan: PlanState): string | null {
  const open = plan.steps.filter((step) => step.status === "pending" || step.status === "in-progress" || step.status === "blocked")
  if (open.length === 0) return null
  const parts = open.map((step) => (step.status === "blocked" ? `${step.id} (bloqueado: ${step.note ?? "?"})` : String(step.id)))
  return `pasos sin terminar: ${parts.join(", ")}`
}

/** Huella de estado para no repetir el aviso de cierre. */
export function planFingerprint(plan: PlanState): string {
  return `${plan.version}:${plan.steps.map((step) => `${step.id}=${step.status}`).join(",")}`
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

/** Lista numerada para `/apex-plan list`: objetivo recortado, progreso, activo/cerrado y últimos 8 del root. */
export function renderPlanList(plans: PlanSummary[], current?: string): string {
  if (plans.length === 0) return "[apex · planes] No hay ningún plan registrado en esta máquina."
  const lines = [`[apex · planes] ${plans.length} plan(es). Para ver uno: /apex-plan <últimos 8 del ID>.`]
  plans.forEach((plan, index) => {
    const where = plan.directory ? ` · ${basename(plan.directory)}` : ""
    const mine = plan.rootID === current ? " · esta sesión" : ""
    const state = plan.active ? "activo" : "cerrado"
    lines.push(
      `${index + 1}. ${plan.rootID.slice(-8)} · ${state} · ${plan.entregados}/${plan.total} entregados · v${plan.version} · ${shortGoal(oneLine(plan.goal.split("\n").find((line) => line.trim().length > 0) ?? plan.goal))}${where}${mine}`,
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
  const text = (prompt as { text?: unknown } | undefined)?.text
  if (typeof text !== "string") return ""
  return text.trim().split(/\s+/).slice(1).join(" ")
}

/** Aviso al final de `/apex-plan` sin argumento: cuántos otros planes hay. Null si no hay ninguno. */
export function otherPlansLine(plans: PlanSummary[], current: string): string | null {
  const others = plans.filter((plan) => plan.rootID !== current).length
  return others > 0 ? `Otros planes: ${others} (usa /apex-plan list)` : null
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
    if (found === "ambiguous") return `[apex · plan] «${argument}» coincide con varios planes; usa más caracteres (/apex-plan list).`
    if (!found) return `[apex · plan] No hay ningún plan con ID «${argument}». Mira /apex-plan list.`
    const plan = load(found.rootID)
    return plan ? renderPlan(plan) : `[apex · plan] El plan «${argument}» ya no se puede leer.`
  }
  const plan = load(rootID)
  const base = plan ? renderPlan(plan) : "[apex · plan] No hay ninguna lista registrada en esta tarea."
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
  const rows = plan.steps.map((step) => {
    const who = step.specialist ? ` <span class="n">(${escapeHtml(step.specialist)})</span>` : ""
    const note = step.note ? ` <span class="n">· ${escapeHtml(step.note)}</span>` : ""
    return `<tr><td>${ICONS[step.status]}</td><td>${step.id}</td><td>${escapeHtml(step.title)}${who}${note}</td></tr>`
  })
  return [
    "<!doctype html>",
    '<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    "<title>apex · plan</title>",
    "<style>body{font:15px/1.6 system-ui;max-width:700px;margin:2rem auto;padding:0 1rem;background:#111;color:#ddd}" +
      "h1{font-size:1.15rem}table{border-collapse:collapse;width:100%}td{padding:.4rem .6rem;border-top:1px solid #333;vertical-align:top}" +
      ".n{color:#999;font-size:.85rem}</style>",
    "</head><body>",
    `<h1>${goal}</h1>`,
    `<p class="n">Versión ${plan.version} · ${plan.active ? "activo" : "cerrado"} · ${delivered}/${plan.steps.length} entregados</p>`,
    `<table>${rows.join("")}</table>`,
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
    console.info("[apex.plan] artefactos desactivados en OpenCode (experimental.artifacts): /apex-plan sin enlace al panel")
    return null
  }
  if (reply.status >= 300) {
    console.warn(`[apex.plan] artefacto del plan: HTTP ${reply.status}, sin enlace al panel`)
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
    console.error(`[apex.plan] sin enlace al panel, el comando sigue: ${String((error as Error)?.message ?? error)}`)
    return null
  }
}

// ---------------------------------------------------------------------------
// Estado de proceso (único dueño del bus por proceso; fase 0: el bus es global)
// ---------------------------------------------------------------------------

interface Mark {
  step: number
  rootID: string
  at: number
}

interface PlanProcessState {
  owner?: string
  /** `[step N]` anotados al delegar, pendientes de enlazar con su hija (clave: sesión que delega). */
  marks: Map<string, Mark[]>
  /** Hija enlazada → raíz y paso. */
  links: Map<string, { rootID: string; step: number }>
}

const CELL = Symbol.for("apex.plan.state.v1")

function processState(): PlanProcessState {
  const bag = globalThis as Record<symbol, PlanProcessState | undefined>
  if (!bag[CELL]) bag[CELL] = { marks: new Map(), links: new Map() }
  return bag[CELL]
}

// ---------------------------------------------------------------------------
// Registro del módulo
// ---------------------------------------------------------------------------

const readPlan = (rootID: string, dir?: string): PlanState | undefined => planFromRecord(readRecord(rootID, dir as never))

const commitPlan = (rootID: string, change: (plan: PlanState | undefined) => PlanState | undefined): PlanState | undefined => {
  let out: PlanState | undefined
  commitRecord(rootID, (record) => {
    out = change(record.plan as PlanState | undefined)
    return { ...record, plan: out }
  })
  return out
}

export function register(
  ctx: Plugin.Context,
  config: PlanConfig,
  panel?: PanelOptions,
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

    // --- Herramientas -------------------------------------------------------
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "apex_plan_set",
        description:
          "Registra UNA vez la lista de tareas del plan aprobado (apex la mantiene sola a partir de tus delegaciones " +
          "`[step N]`). Llámala al empezar una tarea de varios pasos; para cambiarla después usa apex_plan_update.",
        input: {
          type: "object",
          properties: {
            goal: { type: "string", description: "El objetivo en una frase, en imperativo, con lo que no se debe cambiar" },
            steps: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  specialist: { type: "string", description: "explore | researcher | fixer | oracle | git-ops | observer | build" },
                  files: { type: "array", items: { type: "string" } },
                  group: { type: "string", description: "Pasos con el mismo grupo pueden ir en paralelo" },
                },
                required: ["title"],
                additionalProperties: false,
              },
            },
            source: { type: "string", description: "Ruta del plan si está en un fichero, o referencia del mensaje aprobado" },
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
            const input = rawInput as { goal: string; steps: PlanStepInput[]; source?: string }
            if (!input.goal?.trim()) throw new Error("goal es obligatorio")
            if (!Array.isArray(input.steps) || input.steps.length === 0) throw new Error("steps no puede estar vacío")
            const rootID = await root(String(context.sessionID))
            const existing = readPlan(rootID)
            if (existing?.active) {
              return { output: { registered: false, reason: "ya hay una lista activa; usa apex_plan_update", version: existing.version } }
            }
            const plan = commitPlan(rootID, () => createPlan(input))
            return { output: { registered: true, steps: plan?.steps.length ?? 0, version: plan?.version ?? 1 } }
          }),
      })

      editor.add({
        name: "apex_plan_update",
        description:
          "Cambia la lista del plan: añadir, quitar, retitular, saltar o corregir el estado de un paso, o reescribir el " +
          "objetivo. Solo cuando el plan CAMBIA o en lo excepcional (un paso hecho por ti, una verificación fallida): " +
          "los estados normales los pone apex solo.",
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
                },
                required: ["id"],
                additionalProperties: false,
              },
            },
            add: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  specialist: { type: "string" },
                  after: { type: "integer", description: "ID del paso tras el que se inserta; sin él va al final" },
                },
                required: ["title"],
                additionalProperties: false,
              },
            },
            remove: { type: "array", items: { type: "integer" } },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            updated: { type: "boolean" },
            version: { type: "integer" },
            reason: { type: "string" },
          },
          required: ["updated"],
        },
        execute: (rawInput: unknown, context) =>
          Effect.promise(async () => {
            const update = rawInput as PlanUpdate
            const rootID = await root(String(context.sessionID))
            const plan = readPlan(rootID)
            if (!plan) return { output: { updated: false, reason: "no hay lista registrada; usa apex_plan_set" } }
            const next = commitPlan(rootID, () => applyUpdate(plan, update))
            return { output: { updated: true, version: next?.version ?? plan.version + 1 } }
          }),
      })

      editor.add({
        name: "apex_plan_get",
        description: "Devuelve la lista del plan de esta tarea (objetivo, pasos y estados), tal y como la mantiene apex.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            active: { type: "boolean" },
            version: { type: "integer" },
            goal: { type: "string" },
            steps: { type: "array", items: { type: "object" } },
            rendered: { type: "string" },
          },
          required: ["active"],
        },
        execute: (_rawInput: unknown, context) =>
          Effect.promise(async () => {
            const rootID = await root(String(context.sessionID))
            const plan = readPlan(rootID)
            if (!plan) return { output: { active: false } }
            return { output: { active: plan.active, version: plan.version, goal: plan.goal, steps: plan.steps, rendered: renderPlan(plan) } }
          }),
      })

      editor.add({
        name: "apex_plan_show",
        description:
          "Escribe el plan de esta tarea en un fichero Markdown del proyecto (.opencode/apex/plans/) y devuelve su ruta. " +
          "Tras llamarla, ENSEÑA ese fichero a la persona: ábrelo en el panel (shown file). Citar la ruta no basta.",
        input: {
          type: "object",
          properties: {
            rootID: {
              type: "string",
              description: "ID del plan que se quiere ver (los últimos 8 caracteres o el completo, de /apex-plan list). Sin él, el plan de esta sesión.",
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
              if (found === "ambiguous") return { output: { shown: false, reason: `«${requested}» coincide con varios planes; usa más caracteres` } }
              if (!found) return { output: { shown: false, reason: `no hay ningún plan con ID «${requested}»` } }
              rootID = found.rootID
            }
            const plan = readPlan(rootID)
            if (!plan) return { output: { shown: false, reason: "sin plan activo" } }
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

    // --- Delegaciones: `[step N]` en execute.before de `subagent` ------------
    // (Los hooks de herramienta corren en la instancia de la location de la
    // sesión — fase 0 —, así que aquí no hace falta el dueño del bus.)
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.promise(async () => {
        try {
          if (event.tool !== "subagent") return
          const input = event.input as { prompt?: string; sessionID?: string } | undefined
          const caller = String(event.sessionID)
          const rootID = await root(caller)
          const plan = readPlan(rootID)
          if (!plan?.active) return

          // Continuación de una hija (respuesta a su NEEDS): vuelve a «en curso».
          const continued = typeof input?.sessionID === "string" ? input.sessionID : undefined
          if (continued) {
            const link = state.links.get(continued)
            if (link) commitPlan(link.rootID, (p) => (p ? patchStep(p, link.step, { status: "in-progress", note: undefined }) : p))
            return
          }

          const step = parseStepMark(input?.prompt ?? "")
          if (!step) return
          const queue = state.marks.get(caller) ?? []
          queue.push({ step, rootID, at: Date.now() })
          state.marks.set(caller, queue)
          commitPlan(rootID, (p) => (p ? patchStep(p, step, { status: "in-progress", note: undefined }) : p))
        } catch (error) {
          console.error(`[apex.plan] fallo leyendo una delegación, se ignora: ${String(error)}`)
        }
      }),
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
                if (!sid || state.links.has(sid)) return
                // ¿Es la hija de una delegación marcada? (enlace por parentID; el
                // bus no emite session.created — fase 0)
                let parentID: string | undefined
                try {
                  const info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never }))) as { parentID?: string }
                  parentID = info?.parentID
                } catch {
                  return
                }
                if (!parentID) return
                const queue = state.marks.get(parentID)
                if (!queue?.length) return
                const mark = queue.shift() as Mark
                state.links.set(sid, { rootID: mark.rootID, step: mark.step })
                commitPlan(mark.rootID, (p) => (p ? patchStep(p, mark.step, { childSessionID: sid }) : p))
                return
              }
              case "session.execution.succeeded": {
                const sid = String(e.data?.sessionID ?? "")
                const link = state.links.get(sid)
                if (!link) return
                commitPlan(link.rootID, (p) =>
                  p && p.steps.find((s) => s.id === link.step)?.status === "in-progress"
                    ? patchStep(p, link.step, { status: "delivered" })
                    : p,
                )
                return
              }
              case "session.execution.failed": {
                const sid = String(e.data?.sessionID ?? "")
                const link = state.links.get(sid)
                if (!link) return
                const error = e.data?.error as { type?: string } | undefined
                commitPlan(link.rootID, (p) => (p ? patchStep(p, link.step, { status: "failed", note: error?.type ?? "error" }) : p))
                return
              }
              case "session.inbox.enqueued": {
                // El informe de la hija llega a la madre como aviso en el inbox:
                // ahí viaja el bloque NEEDS (fase 0: item.payload.text).
                const item = e.data?.item as { payload?: { text?: string } } | undefined
                const text = item?.payload?.text ?? ""
                if (!text.includes("NEEDS")) return
                const kind = parseNeeds(text)
                if (!kind) return
                for (const match of text.matchAll(/ses_[A-Za-z0-9]+/g)) {
                  const link = state.links.get(match[0])
                  if (!link) continue
                  commitPlan(link.rootID, (p) => (p ? patchStep(p, link.step, { status: "blocked", note: kind }) : p))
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
            console.error(`[apex.plan] fallo procesando un evento, se ignora: ${String(error)}`)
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
          "Muestra la lista del plan de esta tarea. Con `list`, los planes de la máquina; con un ID (últimos 8 de /apex-plan list), ese plan",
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
              Effect.sync(() => console.error(`[apex.plan] /apex-plan falló: ${String(cause)}`)),
            ),
          ),
      })
    })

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
            const fingerprint = planFingerprint(plan)
            if (plan.closeNoticeHash === fingerprint) return
            commitPlan(sid, (p) => (p ? { ...p, closeNoticeHash: fingerprint } : p))
            await Effect.runPromise(
              ctx.session.synthetic({
                sessionID: sid as never,
                text: `[apex · plan] ${unfinished}. Sigue con ellos o di por qué paras.`,
                description: "apex · plan: pasos sin terminar",
                resume: true,
              } as never),
            )
          } catch (error) {
            console.error(`[apex.plan] fallo en la nota de cierre, se ignora: ${String(error)}`)
          }
        }),
      )
    }

    yield* Effect.logInfo(
      `[apex.plan] activo (minSteps=${config.minSteps ?? 3}, closeCheck=${config.closeCheck ?? true}, dueño del bus=${state.owner === token})`,
    )
  })
}
