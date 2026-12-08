/**
 * Apex Swarm: build como orquestador y un equipo de subagentes, cada uno con su modelo y
 * su esfuerzo. Opt-in (`modules.swarm`).
 *
 * - Agentes: build (orquestador), plan, y los subagentes explore, researcher, fixer,
 *   oracle, git-ops y observer. `general` se oculta: con menos roles el orquestador
 *   acierta más al elegir.
 * - Modelos por nivel: cada nivel es una lista de candidatos `proveedor/modelo#variante`.
 *   Se encadenan lo aprendido (lo que guardó el orquestador), `swarm.tiers` y los de
 *   fábrica, y se usa el primero que esté en el catálogo de OpenCode. Una variante que el
 *   modelo no tiene se descarta.
 * - Mantenimiento: los modelos de Zen y Go aparecen y desaparecen. Con cada `model.updated`
 *   se mira si un nivel perdió su primer candidato (degradado) o si hay modelos nuevos
 *   (como mucho una revisión cada `reviewDays`). Si hay algo, build recibe una nota en sus
 *   `instructions` para cargar la skill `apex-swarm-models`, probar candidatos y guardar
 *   la elección con la tool `apex_swarm_models`. Va por `instructions` y no por `system`
 *   para no invalidar la caché del prompt de las sesiones abiertas.
 * - Cuota o saldo: un error de cuota (o un 402) de una sesión saca a su proveedor de la
 *   rotación durante `quotaCooldownMinutes`. Los roles pasan a su siguiente candidato de otro
 *   proveedor. Si el rol es build o plan y es sesión raíz, se la reanuda con su nuevo modelo
 *   (`resumeOnQuota`). build recibe una nota obligatoria hasta que el bloqueo se resuelve
 *   (`set` o `ack`). Vence solo; `unblock` lo levanta a mano.
 * - Permisos (core/swarm-policy.ts): reglas por rol con acción y recurso. Los roles de solo
 *   lectura no editan y en la shell solo inspeccionan; ningún subagente delega ni pregunta
 *   al usuario: se para y pide lo que necesita al orquestador, que contesta en la misma
 *   sesión. Lo inocuo de cada rol sube de `ask` a `allow` (`autoAllow`). Va como hook de
 *   `permission.evaluate` y no como reglas en el agente: las reglas globales del usuario
 *   (p. ej. `edit: allow`) se añaden después de las del plugin y las anularían. Un `deny`
 *   nunca se rebaja, y el guard va detrás: sus reglas explícitas mandan.
 * - Ajuste de sesiones: `apex_swarm_models` action=tune cambia el modelo o el esfuerzo de una
 *   sesión hija de quien llama, para continuarla con más capacidad en vez de abrir otra.
 */

import { Cause, Effect, Semaphore, Stream } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { stateDirectory } from "./core/server-endpoint.js"
import { withFileLock } from "./core/registry.js"
import { loadPackagedSkills } from "./core/skills.js"
import { decideRole, denyMessage, rolePolicies } from "./core/swarm-policy.js"
import { recordDecision } from "./guard.js"
import { ruleLabel, type GuardEffect } from "./core/guard.js"
import { homedir } from "node:os"
import {
  EXPLORE_PROMPT,
  FIXER_PROMPT,
  GIT_OPS_PROMPT,
  OBSERVER_PROMPT,
  ORACLE_PROMPT,
  ORCHESTRATOR_PROMPT,
  PLAN_PROMPT,
  PLAN_LIST_RULES,
  RESEARCHER_PROMPT,
  ROLE_DESCRIPTIONS,
  apexToolsSection,
} from "./swarm-prompts.js"

export type Tier = "orchestrator" | "fast" | "specialist" | "deep" | "vision"
export const TIERS: readonly Tier[] = ["orchestrator", "fast", "specialist", "deep", "vision"]

export const TOOL_NAME = "apex_swarm_models"
export const SKILL_ID = "apex-swarm-models"

export interface ModelChoice {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

/** Lo que el catálogo dice de un modelo: si existe y qué variantes tiene. */
export type Catalog = ReadonlyMap<string, readonly string[]>

export interface SwarmConfig {
  readonly tiers?: Partial<Record<Tier, string | readonly string[]>>
  readonly agents?: Record<string, { readonly model?: string | readonly string[]; readonly disabled?: boolean }>
  /** Texto extra que se añade al final del prompt de build y plan. */
  readonly house?: string
  /** Días mínimos entre revisiones por modelos nuevos (por defecto 7). */
  readonly reviewDays?: number
  /** Minutos que un proveedor sin cuota queda fuera del enjambre (por defecto 60). */
  readonly quotaCooldownMinutes?: number
  /** Proveedores pre-aprobados para reemplazos sin preguntar (por defecto ninguno). */
  readonly fallbackProviders?: readonly string[]
  /** Reanudar sola la sesión raíz de build o plan tras un fallo de cuota (por defecto sí). */
  readonly resumeOnQuota?: boolean
  /** Fichero con lo aprendido; por defecto `<XDG_STATE_HOME>/opencode/apex-swarm.json`. */
  readonly stateFile?: string
  /** Subir de `ask` a `allow` lo inocuo de cada rol (por defecto sí). Con false el hook solo endurece. */
  readonly autoAllow?: boolean
}

/** Lo que guarda el orquestador, más lo necesario para saber qué es nuevo. */
export interface SwarmState {
  tiers: Partial<Record<Tier, string[]>>
  /** Modelos del catálogo en la última revisión, para detectar los nuevos. */
  known: string[]
  lastReview?: number
  note?: string
  /** Proveedores sin cuota: providerID → hasta cuándo (epoch ms). */
  blocked?: Record<string, number>
  /** Bloqueos ya resueltos (reemplazos guardados o descartados): no vuelve a pedirse la nota. */
  handled?: string[]
}

/**
 * Niveles por defecto: opencode-go primero, Zen gratis de respaldo.
 * - orchestrator: razonamiento medio, sigue bien instrucciones largas.
 * - fast: barato y directo, para búsquedas y tareas mecánicas.
 * - specialist: mismo modelo barato con más esfuerzo, para implementar.
 * - deep: el más capaz, para planificar y revisar.
 * - vision: entrada de imagen.
 */
export const DEFAULT_TIERS: Record<Tier, readonly string[]> = {
  orchestrator: ["opencode-go/minimax-m4#medium", "opencode-go/glm-5.4#low", "opencode/seaglass-alpha-free#medium"],
  fast: ["opencode-go/deepseek-v4.1-flash#low", "opencode/deepseek-v4.1-flash-free#low", "opencode/hy4-flash-free#none"],
  specialist: ["opencode-go/deepseek-v4.1-flash#high", "opencode/deepseek-v4.1-flash-free#high", "opencode/seaglass-alpha-free#high"],
  deep: ["opencode-go/qwen3.8-max#xhigh", "opencode-go/glm-5.4#high", "opencode/tidepool-alpha-free#high"],
  vision: ["opencode-go/mimo-v2.6-flash", "opencode/nemotron-3.5-super-vl-free#medium", "opencode/hy4-flash-free#none"],
}

interface Role {
  readonly id: string
  readonly name: string
  readonly mode: "primary" | "subagent"
  readonly tier: Tier
  readonly system: string
}

export const ROLES: readonly Role[] = [
  { id: "build", name: "Build", mode: "primary", tier: "orchestrator", system: ORCHESTRATOR_PROMPT },
  { id: "plan", name: "Plan", mode: "primary", tier: "deep", system: PLAN_PROMPT },
  { id: "explore", name: "Explore", mode: "subagent", tier: "fast", system: EXPLORE_PROMPT },
  { id: "researcher", name: "Researcher", mode: "subagent", tier: "specialist", system: RESEARCHER_PROMPT },
  { id: "fixer", name: "Fixer", mode: "subagent", tier: "specialist", system: FIXER_PROMPT },
  { id: "oracle", name: "Oracle", mode: "subagent", tier: "deep", system: ORACLE_PROMPT },
  { id: "git-ops", name: "Git-ops", mode: "subagent", tier: "fast", system: GIT_OPS_PROMPT },
  { id: "observer", name: "Observer", mode: "subagent", tier: "vision", system: OBSERVER_PROMPT },
]

/** Subagentes de fábrica que el enjambre oculta. */
const HIDDEN = ["general"]

/** "proveedor/modelo#variante"; el modelo puede llevar "/" (claude-acp/claude/haiku). */
export function parseModel(spec: string): ModelChoice | null {
  const raw = spec.trim()
  const hash = raw.lastIndexOf("#")
  const ref = hash > 0 ? raw.slice(0, hash) : raw
  const variant = hash > 0 ? raw.slice(hash + 1) : undefined
  const slash = ref.indexOf("/")
  if (slash <= 0 || slash === ref.length - 1) return null
  return { providerID: ref.slice(0, slash), id: ref.slice(slash + 1), ...(variant ? { variant } : {}) }
}

const refOf = (choice: ModelChoice) => `${choice.providerID}/${choice.id}`
export const formatModel = (choice: ModelChoice | null): string =>
  choice ? `${refOf(choice)}${choice.variant ? `#${choice.variant}` : ""}` : "(ninguno)"

const asList = (value: string | readonly string[] | undefined): readonly string[] =>
  value === undefined ? [] : typeof value === "string" ? [value] : value

/**
 * Primer candidato que está en el catálogo, sin variantes que no tenga y sin proveedores
 * bloqueados por cuota. Sin catálogo (todavía no cargado) se toma el primero tal cual.
 */
export function pickModel(candidates: readonly string[], catalog: Catalog | null, blocked: ReadonlySet<string> = new Set()): ModelChoice | null {
  const parsed = candidates
    .map(parseModel)
    .filter((choice): choice is ModelChoice => choice !== null)
    .filter((choice) => !blocked.has(choice.providerID))
  if (parsed.length === 0) return null
  if (!catalog) return parsed[0]!
  for (const choice of parsed) {
    const variants = catalog.get(refOf(choice))
    if (!variants) continue
    if (choice.variant && !variants.includes(choice.variant)) return { providerID: choice.providerID, id: choice.id }
    return choice
  }
  return null
}

/** Candidatos de un nivel: lo aprendido, luego `swarm.tiers`, luego los de fábrica; sin repetir. */
export function tierCandidates(tier: Tier, config: SwarmConfig, learned?: SwarmState | null): readonly string[] {
  const all = [...(learned?.tiers[tier] ?? []), ...asList(config.tiers?.[tier]), ...DEFAULT_TIERS[tier]]
  return [...new Set(all.map((spec) => spec.trim()).filter(Boolean))]
}

/** Candidatos de un rol: los fijados para ese agente en la config, o los de su nivel. */
export function candidatesFor(role: Role, config: SwarmConfig, learned?: SwarmState | null): readonly string[] {
  const own = asList(config.agents?.[role.id]?.model)
  return own.length > 0 ? own : tierCandidates(role.tier, config, learned)
}

/** Bloqueos por cuota todavía vigentes en `now`; los vencidos no cuentan. */
export function liveBlocks(blocked: Record<string, number> | undefined, now = Date.now()): Record<string, number> {
  return Object.fromEntries(Object.entries(blocked ?? {}).filter(([, until]) => until > now))
}

const blockedSet = (learned: SwarmState | null | undefined, now = Date.now()): Set<string> =>
  new Set(Object.keys(liveBlocks(learned?.blocked, now)))

const utcTime = (ms: number): string => new Date(ms).toISOString().slice(11, 16)

export function resolveModels(
  config: SwarmConfig,
  catalog: Catalog | null,
  learned?: SwarmState | null,
  now = Date.now(),
): Record<string, ModelChoice | null> {
  const blocked = blockedSet(learned, now)
  return Object.fromEntries(ROLES.map((role) => [role.id, pickModel(candidatesFor(role, config, learned), catalog, blocked)]))
}

const DAY = 86_400_000

export interface Assessment {
  /** Niveles cuyo primer candidato ya no está en el catálogo. */
  readonly degraded: ReadonlyArray<{ tier: Tier; lost: string; now: ModelChoice | null }>
  /** Modelos con tools que no estaban en la última revisión (solo si toca revisar). */
  readonly fresh: readonly string[]
}

/**
 * ¿Hay que pedirle al orquestador que revise los modelos? Solo cuenta los niveles que usa
 * algún rol activo. Los modelos nuevos se agrupan: como mucho una revisión cada
 * `reviewDays`. Sin `known` (primera vez) no hay nada que comparar.
 */
export function assess(
  config: SwarmConfig,
  learned: SwarmState,
  catalog: Catalog,
  withTools: readonly string[],
  tiers: readonly Tier[],
  now = Date.now(),
): Assessment {
  const blocked = blockedSet(learned, now)
  const degraded = tiers.flatMap((tier) => {
    const first = tierCandidates(tier, config, learned).map(parseModel).find((choice) => choice !== null)
    if (!first || catalog.has(refOf(first))) return []
    return [{ tier, lost: formatModel(first), now: pickModel(tierCandidates(tier, config, learned), catalog, blocked) }]
  })
  const reviewDays = config.reviewDays ?? 7
  const due = learned.known.length > 0 && (!learned.lastReview || now - learned.lastReview >= reviewDays * DAY)
  const known = new Set(learned.known)
  const fresh = due ? withTools.filter((ref) => !known.has(ref)) : []
  return { degraded, fresh }
}

/** Nota para build; vacía si no hay nada pendiente. */
export function maintenanceNote(assessment: Assessment): string {
  const reasons: string[] = []
  for (const d of assessment.degraded)
    reasons.push(`- tier \`${d.tier}\` lost its first choice \`${d.lost}\`; it now runs on \`${formatModel(d.now)}\`.`)
  if (assessment.fresh.length > 0) {
    const shown = assessment.fresh.slice(0, 12).map((ref) => `\`${ref}\``).join(", ")
    const more = assessment.fresh.length > 12 ? ` and ${assessment.fresh.length - 12} more` : ""
    reasons.push(`- new models in the catalog: ${shown}${more}.`)
  }
  if (reasons.length === 0) return ""
  return `# Swarm model maintenance pending
The model catalog changed and your team of subagents needs a check:
${reasons.join("\n")}
This is mandatory and part of your current turn: do not end the turn while this note applies.
1. Answer or finish the user's current request as usual.
2. In the same turn, load the \`${SKILL_ID}\` skill and follow it: compare candidates, probe them, and save the result with \`${TOOL_NAME}\` (action "set").
3. End with one line telling the user what you changed in the swarm and why.
The note disappears once the saved tiers resolve it.`
}

export interface QuotaMove {
  readonly role: string
  readonly from: ModelChoice | null
  readonly to: ModelChoice | null
}

/**
 * Nota obligatoria para build cuando un bloqueo por cuota o saldo no está resuelto. `blocks` son
 * solo los pendientes. Vacía si no hay bloqueos pendientes o si no cambia ningún rol.
 */
export function quotaNote(blocks: Record<string, number>, moves: readonly QuotaMove[], fallback: readonly string[]): string {
  const providers = Object.entries(blocks).map(([providerID, until]) => `- provider \`${providerID}\` is out of quota or balance until ${utcTime(until)} UTC.`)
  if (providers.length === 0 || moves.length === 0) return ""
  const changes = moves.map(
    (move) =>
      `- \`${move.role}\`: ${move.from ? `\`${formatModel(move.from)}\`` : "the session's model"} → ${move.to ? `\`${formatModel(move.to)}\`` : "the session's model"}`,
  )
  const approved = fallback.length > 0 ? fallback.map((providerID) => `\`${providerID}\``).join(", ") : "none"
  // Si ningún movimiento cayó en el modelo de la sesión, el candidato de respaldo es una opción válida.
  const landed = moves.every((move) => move.to !== null)
  const keep = landed ? ' If the moves above are acceptable, offer "keep the current fallback" (action ack) as the first option.' : ""
  return `# Swarm quota maintenance pending
A provider ran out of quota or balance. Its candidates are out of rotation until its block ends, and these agents moved to another provider:
${providers.join("\n")}
${changes.join("\n")}
This is mandatory, but it is not the first thing to do. First re-launch every subagent that failed with a quota error and finish the user's task. Before you end your turn:
1. Load the \`${SKILL_ID}\` skill and follow its "Quota failover" section: propose replacements for the affected tiers.
2. Ask the user with \`question\` before saving.${keep} Skip the question only if every replacement comes from a provider in swarm.fallbackProviders (${approved}).
3. Save what the user approves with \`${TOOL_NAME}\` (action "set"): that marks the block handled. In each tier list keep the blocked provider's candidates first and put the replacements after them, so it reverts by itself when the block ends. If the user declines, call action "ack".
4. End with one line telling the user what you changed in the swarm and why.
The note disappears once the block is handled or has ended.`
}

/**
 * Errores de OpenCode que significan «sin cuota» en un proveedor (opencode-v2
 * packages/core/src/session/to-session-error.ts:47-60). `rate-limit` es temporal y
 * `model-budget-limit` afecta a un solo modelo: ninguno de los dos bloquea.
 */
export const QUOTA_ERROR_TYPES: ReadonlySet<string> = new Set([
  "provider.quota",
  "provider.go-limit",
  "provider.free-limit",
  "provider.budget-limit",
  "provider.chatgpt-limit",
  "provider.chatgpt-workspace-limit",
])

const NOTE_DONE =
  "Swarm model maintenance is complete: the saved tiers resolved it. Nothing else to do about it; just report the change if you have not yet."
const QUOTA_DONE = "The quota maintenance is finished: the swarm uses its usual models again once the provider's block ends."
/** Auto-reanudación: como mucho una vez cada 10 minutos por sesión. */
const RESUME_COOLDOWN_MS = 10 * 60_000

/**
 * ¿Fallo de cuota o saldo? Los tipos de QUOTA_ERROR_TYPES, o un 402 («balance is empty»). OpenCode
 * mapea todo 402 a error de cuota, incluido el tope de gasto de un modelo (`model-budget-limit`), que
 * no bloquea al proveedor (opencode-v2 packages/ai/src/provider-error.ts:89, 247-252).
 */
export function isQuotaFailure(error: { type: string; status?: number }): boolean {
  return QUOTA_ERROR_TYPES.has(error.type) || (error.status === 402 && error.type !== "provider.model-budget-limit")
}
/** Texto de `unselected` según qué nota estaba activa: OpenCode lo muestra cuando la nota deja de aplicar. */
const doneText = (maintenance: boolean, quota: boolean): string =>
  [maintenance ? NOTE_DONE : "", quota ? QUOTA_DONE : ""].filter(Boolean).join("\n\n")
const OWN_DONE = [doneText(true, false), doneText(false, true), doneText(true, true)]

export function defaultStateFile(): string {
  return join(stateDirectory(), "apex-swarm.json")
}

export function readState(file: string, now = Date.now()): SwarmState {
  try {
    if (!existsSync(file)) return { tiers: {}, known: [] }
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<SwarmState>
    const tiers: Partial<Record<Tier, string[]>> = {}
    for (const tier of TIERS) {
      const list = raw.tiers?.[tier]
      if (Array.isArray(list)) tiers[tier] = list.filter((spec): spec is string => typeof spec === "string")
    }
    const rawBlocked: Record<string, unknown> = typeof raw.blocked === "object" && raw.blocked !== null ? raw.blocked : {}
    const blocked = liveBlocks(
      Object.fromEntries(Object.entries(rawBlocked).filter((entry): entry is [string, number] => typeof entry[1] === "number")),
      now,
    )
    const handled = Array.isArray(raw.handled)
      ? raw.handled.filter((id): id is string => typeof id === "string" && blocked[id] !== undefined)
      : []
    return {
      tiers,
      known: Array.isArray(raw.known) ? raw.known.filter((ref): ref is string => typeof ref === "string") : [],
      ...(typeof raw.lastReview === "number" ? { lastReview: raw.lastReview } : {}),
      ...(typeof raw.note === "string" ? { note: raw.note } : {}),
      ...(Object.keys(blocked).length > 0 ? { blocked } : {}),
      ...(handled.length > 0 ? { handled } : {}),
    }
  } catch (error) {
    console.error(`[apex.swarm] no se pudo leer ${file}, se ignora: ${String(error)}`)
    return { tiers: {}, known: [] }
  }
}

/** Escritura atómica: un fichero a medias dejaría al enjambre sin lo aprendido. */
export function writeState(file: string, state: SwarmState): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`)
  renameSync(tmp, file)
}

/**
 * Relee el fichero (varias instancias del plugin escriben el mismo), aplica el cambio sobre
 * lo que hay ahora y escribe. Devuelve lo escrito.
 */
export function commitState(file: string, change: (disk: SwarmState) => SwarmState): SwarmState {
  // Con bloqueo entre procesos: sin él, releer-cambiar-escribir perdía el 70 % de las
  // escrituras concurrentes (medido en la fase 0 de 2.0, ver core/registry.ts).
  return withFileLock(file, () => {
    const next = change(readState(file))
    writeState(file, next)
    return next
  })
}

/** Bloquea un proveedor. Si ya estaba bloqueado, gana el vencimiento más tardío. */
export function withBlock(state: SwarmState, providerID: string, until: number): SwarmState {
  const live = liveBlocks(state.blocked)
  return { ...state, blocked: { ...live, [providerID]: Math.max(live[providerID] ?? 0, until) } }
}

export function withoutBlock(state: SwarmState, providerID: string): SwarmState {
  const handled = (state.handled ?? []).filter((id) => id !== providerID)
  return {
    ...state,
    blocked: Object.fromEntries(Object.entries(liveBlocks(state.blocked)).filter(([id]) => id !== providerID)),
    handled,
  }
}

/** Marca como resueltos todos los bloqueos vigentes. */
export function withHandled(state: SwarmState): SwarmState {
  return { ...state, handled: Object.keys(liveBlocks(state.blocked)) }
}

/** Ficha de un modelo del catálogo, la que ve el orquestador en `status`. */
export interface ModelCard {
  readonly ref: string
  readonly variants: readonly string[]
  readonly tools: boolean
  readonly input: readonly string[]
  readonly context?: number
  readonly costIn?: number
  readonly costOut?: number
  readonly status?: string
}

export function toCard(info: unknown): ModelCard {
  const m = info as {
    providerID: string
    id: string
    variants?: readonly { id: string }[]
    capabilities?: { tools?: boolean; input?: readonly string[] }
    limit?: { context?: number }
    cost?: { input?: number; output?: number } | readonly { input?: number; output?: number }[]
    status?: string
  }
  const cost = Array.isArray(m.cost) ? m.cost[0] : (m.cost as { input?: number; output?: number } | undefined)
  return {
    ref: `${m.providerID}/${m.id}`,
    variants: (m.variants ?? []).map((variant) => variant.id),
    tools: m.capabilities?.tools !== false,
    input: m.capabilities?.input ?? ["text"],
    ...(m.limit?.context ? { context: m.limit.context } : {}),
    ...(cost?.input !== undefined ? { costIn: cost.input } : {}),
    ...(cost?.output !== undefined ? { costOut: cost.output } : {}),
    ...(m.status ? { status: m.status } : {}),
  }
}

/** Lo que usa del evento de `permission.evaluate` (como en guard.ts). */
interface PermissionEvent {
  readonly sessionID?: string
  readonly agent?: string
  readonly action: string
  readonly resources?: readonly string[]
  /** `reason` solo llega cuando OpenCode no pudo trocear el comando. */
  readonly metadata?: { readonly reason?: string }
  effect: GuardEffect
  message?: string
}

/**
 * Aplica la política del rol al permiso. Devuelve el efecto anterior si lo cambió, o null.
 * La decisión queda en el informe del guard (apex_guard_report) si el guard está activo.
 */
export function applyRolePolicy(
  event: PermissionEvent,
  policies: ReturnType<typeof rolePolicies>,
  options: { projectDir: string; home: string; autoAllow: boolean },
): GuardEffect | null {
  const resources = event.resources ?? []
  const verdict = decideRole(
    policies,
    { agent: event.agent, action: event.action, resources, incoming: event.effect, opaque: event.action === "shell" && Boolean(event.metadata?.reason) },
    options,
  )
  if (!verdict) return null
  const before = event.effect
  event.effect = verdict.effect
  if (verdict.effect === "deny") event.message = `⛔ apex.swarm: ${denyMessage(event.agent, verdict)}`
  recordDecision({
    at: Date.now(),
    agent: event.agent ?? "(sin agente)",
    action: event.action,
    resources,
    incoming: before,
    effect: verdict.effect,
    applied: verdict.effect,
    reason: verdict.reason,
    rule: `swarm: ${ruleLabel(verdict.rule) ?? "?"}`,
  })
  return before
}

/** Valida una lista de candidatos contra el catálogo; devuelve los errores. */
export function validateCandidates(tier: string, list: readonly string[], catalog: Catalog): string[] {
  if (!TIERS.includes(tier as Tier)) return [`unknown tier "${tier}" (use ${TIERS.join(", ")})`]
  if (list.length === 0) return [`${tier}: empty list`]
  const errors: string[] = []
  for (const spec of list) {
    const choice = parseModel(spec)
    if (!choice) {
      errors.push(`${tier}: "${spec}" is not provider/model#variant`)
      continue
    }
    const variants = catalog.get(refOf(choice))
    if (!variants) errors.push(`${tier}: ${refOf(choice)} is not in the catalog`)
    else if (choice.variant && !variants.includes(choice.variant))
      errors.push(`${tier}: ${refOf(choice)} has no variant "${choice.variant}" (has: ${variants.join(", ") || "none"})`)
  }
  return errors
}

/** Lo que usa de `session.execution.failed` (packages/core/src/session/message-updater.ts en OpenCode V2). */
interface ExecutionFailed {
  readonly data: { readonly sessionID: string; readonly error: { readonly type: string; readonly status?: number } }
}

export function register(
  ctx: Plugin.Context,
  options: { config: SwarmConfig; modules: { events: boolean; endpoints: boolean; guard: boolean; advisor: boolean; plan?: boolean } },
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const { config } = options
    const roles = ROLES.filter((role) => !config.agents?.[role.id]?.disabled)
    const usedTiers = [...new Set(roles.map((role) => role.tier))]
    const tools = apexToolsSection(options.modules)
    const extra = [tools, options.modules.plan ? PLAN_LIST_RULES : "", config.house?.trim() ?? ""].filter(Boolean).join("\n\n")
    const stateFile = config.stateFile ?? defaultStateFile()
    let learned = readState(stateFile)
    let catalog: Catalog | null = null
    let cards: ModelCard[] = []
    let models = resolveModels(config, catalog, learned)
    let note = ""
    let quota = ""
    // Movimientos del último apply: qué roles cambiaron por un bloqueo.
    let quotaMoves: readonly QuotaMove[] = []
    const affectsTiers = (providerID: string): boolean => quotaMoves.some((move) => move.from?.providerID === providerID)
    const cooldownMs = (config.quotaCooldownMinutes ?? 60) * 60_000
    // Última auto-reanudación por sesión (en memoria: cada instancia cuenta la suya).
    const resumedAt = new Map<string, number>()

    yield* ctx.agent.transform((editor) => {
      for (const role of roles) {
        editor.update(role.id, (agent) => {
          agent.name = role.name as never
          agent.mode = role.mode
          agent.hidden = false
          agent.system = role.mode === "primary" && extra ? `${role.system}\n\n${extra}` : role.system
          const description = ROLE_DESCRIPTIONS[role.id]
          if (description) agent.description = description
          const model = models[role.id]
          if (model) agent.model = model as never
          // Objeto y no texto: al quitarla, OpenCode envía `unselected`; con un texto
          // enviaría «You are no longer the Build agent», que no es lo que pasa.
          if (role.id === "build") {
            const current = agent.instructions as { unselected?: string } | string | undefined
            if (note || quota)
              agent.instructions = { selected: [note, quota].filter(Boolean).join("\n\n"), unselected: doneText(Boolean(note), Boolean(quota)) } as never
            else if (typeof current === "object" && current?.unselected && OWN_DONE.includes(current.unselected)) agent.instructions = undefined as never
          }
        })
      }
      for (const id of HIDDEN) if (editor.get(id)) editor.update(id, (agent) => void (agent.hidden = true))
    })

    // La skill solo existe con el enjambre activo (core/skills.ts la excluye del resto).
    const skill = loadPackagedSkills().find((entry) => entry.id === SKILL_ID)
    if (skill) yield* ctx.skill.transform((editor) => void editor.add(skill as never))

    // Solo los roles activos: uno desactivado vuelve a lo que diga OpenCode.
    const projectDir = ctx.location?.directory ?? process.cwd()
    const allPolicies = rolePolicies(projectDir)
    const policies = Object.fromEntries(roles.map((role) => [role.id, allPolicies[role.id] ?? []]))
    const policyOptions = { projectDir, home: homedir(), autoAllow: config.autoAllow ?? true }
    // Envuelto como en guard.ts: un fallo aquí no debe cortar los hooks de detrás.
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.sync(() => {
        try {
          applyRolePolicy(event as unknown as PermissionEvent, policies, policyOptions)
        } catch (error) {
          console.error(`[apex.swarm] fallo evaluando un permiso, se deja como estaba: ${String(error)}`)
        }
      }),
    )

    const loadCatalog = Effect.gen(function* () {
      const listed = yield* ctx.model.list().pipe(Effect.catch(() => Effect.succeed(null)))
      if (!listed || listed.data.length === 0) return false
      cards = listed.data.map(toCard)
      catalog = new Map(cards.map((card) => [card.ref, card.variants] as const))
      return true
    })

    // Un solo dueño del estado a la vez: apply, la expiración, model.updated, el fallo de cuota
    // y las tools pueden solaparse, y todos leen y escriben tiers, bloqueos y el fichero.
    const lock = yield* Semaphore.make(1)
    const serial = <A, E, R>(effect: Effect.Effect<A, E, R>) => lock.withPermits(1)(effect)

    /** Relee el fichero, aplica el cambio sobre lo que hay ahora y escribe. Falla si no se puede escribir. */
    const save = (change: (disk: SwarmState) => SwarmState) =>
      Effect.try({ try: () => commitState(stateFile, change), catch: (error) => String(error) })

    /** Como `save`, pero un fallo se registra y se sigue con `fallback` (lo que hay en memoria). */
    const persist = (change: (disk: SwarmState) => SwarmState, fallback: SwarmState) =>
      save(change).pipe(
        Effect.catch((error) => Effect.logWarning(`[apex.swarm] no se pudo guardar ${stateFile}: ${error}`).pipe(Effect.as(fallback))),
      )

    /** Como `save`, pero el fallo vuelve como dato: la tool lo dice en su informe y no aplica nada. */
    const trySave = (change: (disk: SwarmState) => SwarmState) =>
      save(change).pipe(
        Effect.map((state) => ({ state })),
        Effect.catch((error) => Effect.succeed({ error })),
      )
    const notSaved = (error: string) => `Not saved: could not write ${stateFile} (${error}). Nothing was applied.`

    /** Recalcula modelos y nota; recarga los agentes solo si algo cambió. Dentro de `serial`. */
    const applyNow = Effect.gen(function* () {
      if (!catalog) return
      if (learned.known.length === 0) {
        // Primera vez: se toma el catálogo de hoy como base, sin revisión. Si otra instancia ya la guardó, vale la suya.
        const known = cards.filter((card) => card.tools).map((card) => card.ref)
        learned = yield* persist((disk) => (disk.known.length === 0 ? { ...disk, known, lastReview: Date.now() } : disk), {
          ...learned,
          known,
          lastReview: Date.now(),
        })
      }
      // Un bloqueo vencido sale del estado, y el fichero se corrige con él.
      const live = liveBlocks(learned.blocked)
      if (Object.keys(live).length < Object.keys(learned.blocked ?? {}).length)
        learned = yield* persist((disk) => disk, { ...learned, blocked: live })
      const next = resolveModels(config, catalog, learned)
      const plain = resolveModels(config, catalog, { ...learned, blocked: {} })
      const moves = roles.flatMap((role) =>
        formatModel(plain[role.id] ?? null) === formatModel(next[role.id] ?? null)
          ? []
          : [{ role: role.id, from: plain[role.id] ?? null, to: next[role.id] ?? null }],
      )
      const assessment = assess(config, learned, catalog, cards.filter((card) => card.tools).map((card) => card.ref), usedTiers)
      const nextNote = maintenanceNote(assessment)
      const handled = new Set(learned.handled ?? [])
      const pending = Object.fromEntries(Object.entries(live).filter(([providerID]) => !handled.has(providerID)))
      quotaMoves = moves
      const nextQuota = quotaNote(pending, moves, config.fallbackProviders ?? [])
      for (const role of roles)
        if (!next[role.id]) yield* Effect.logWarning(`[apex.swarm] ningún candidato de ${role.id} está libre (blocked or not in the catalog); se queda el modelo de la sesión`)
      const changed = JSON.stringify(next) !== JSON.stringify(models) || nextNote !== note || nextQuota !== quota
      if (!changed) return
      if (JSON.stringify(next) !== JSON.stringify(models))
        yield* Effect.logInfo(`[apex.swarm] modelos: ${roles.map((role) => `${role.id}=${formatModel(next[role.id] ?? null)}`).join(" ")}`)
      if (nextNote && nextNote !== note)
        yield* Effect.logInfo(`[apex.swarm] mantenimiento pendiente: ${assessment.degraded.length} niveles degradados, ${assessment.fresh.length} modelos nuevos`)
      if (nextQuota && nextQuota !== quota)
        yield* Effect.logInfo(`[apex.swarm] failover por cuota: ${Object.keys(live).join(", ")} fuera; ${moves.length} roles cambian de modelo`)
      models = next
      note = nextNote
      quota = nextQuota
      yield* ctx.agent.reload()
    })
    const apply = serial(applyNow)

    /**
     * Toma los bloqueos del fichero (otra instancia pudo bloquear o desbloquear un proveedor) y aplica.
     * El fichero manda: si otra instancia desbloqueó un proveedor, no vuelve por la memoria de esta.
     */
    const refresh = serial(
      Effect.gen(function* () {
        // Escribir lo releído también limpia de disco los bloqueos vencidos.
        const disk = readState(stateFile)
        learned = yield* persist((current) => current, { ...learned, blocked: disk.blocked ?? {}, handled: disk.handled ?? [] })
        yield* applyNow
      }),
    )

    // Catálogo inicial en segundo plano (al arrancar puede no estar listo) y después,
    // cada vez que OpenCode lo refresca.
    const boot = Effect.gen(function* () {
      for (let attempt = 0; attempt < 10; attempt++) {
        yield* Effect.sleep(attempt === 0 ? "2 seconds" : "5 seconds")
        if (yield* loadCatalog) return yield* apply
      }
      yield* Effect.logWarning("[apex.swarm] no se pudo leer el catálogo de modelos; se usa el primer candidato de cada nivel")
    })
    yield* Effect.forkScoped(boot)
    yield* ctx.event.subscribe({ types: ["model.updated"] } as never).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          if (yield* loadCatalog) yield* refresh
        }).pipe(Effect.catch((error) => Effect.logWarning(`[apex.swarm] fallo revisando el catálogo: ${String(error)}`))),
      ),
      Effect.forkScoped,
    )

    /** Un fallo se registra y no corta el bucle; una interrupción (apagado) sigue su curso. */
    const logFailure = (what: string) => (cause: Cause.Cause<unknown>) =>
      Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.logWarning(`[apex.swarm] ${what}: ${String(cause)}`)

    // Un error de cuota (QUOTA_ERROR_TYPES) saca al proveedor de la sesión del enjambre. Otros
    // errores se ignoran. Un fallo repetido no acorta un bloqueo que ya dura más.
    /**
     * Sesión raíz de un rol primario del enjambre (build o plan) que falló por cuota: se le cambia
     * el modelo al del rol ya resuelto, o al por defecto de OpenCode si ese proveedor está libre, y
     * se la despierta. Las hijas no se reanudan: build las relanza. Como mucho una vez cada 10 min.
     */
    const resumeRoot = (sessionID: string, session: { parentID?: unknown; agent?: unknown; time?: { archived?: unknown } }, providerID: string) =>
      Effect.gen(function* () {
        const agent = session.agent === undefined ? undefined : String(session.agent)
        const role = roles.find((entry) => entry.id === agent && entry.mode === "primary")
        // Una sesión archivada no se reanuda: nadie la está mirando.
        if (!role || session.parentID != null || session.time?.archived != null) return
        const last = resumedAt.get(sessionID)
        if (last !== undefined && Date.now() - last < RESUME_COOLDOWN_MS) {
          yield* Effect.logInfo(`[apex.swarm] ${sessionID} ya se reanudó hace menos de 10 min; no se vuelve a reanudar`)
          return
        }
        const configured = yield* ctx.model.default().pipe(
          Effect.map((output) => output.data),
          Effect.catch(() => Effect.succeed(undefined)),
        )
        const configuredFree = configured !== undefined && liveBlocks(learned.blocked)[String(configured.providerID)] === undefined
        const fallback: ModelChoice | null = configured && configuredFree ? { providerID: String(configured.providerID), id: String(configured.id) } : null
        // `models` puede ser viejo si el catálogo aún no cargó: si el modelo del rol está en el proveedor bloqueado, se usa el respaldo.
        const own = models[role.id]
        const target = own && !liveBlocks(learned.blocked)[own.providerID] ? own : fallback
        if (!target) {
          yield* Effect.logWarning(`[apex.swarm] ${sessionID} (${role.id}) falló por cuota y no hay modelo al que reanudar (${providerID} bloqueado); se queda como está`)
          return
        }
        resumedAt.set(sessionID, Date.now())
        const model = { providerID: target.providerID, id: target.id, ...(target.variant ? { variant: target.variant } : {}) }
        yield* ctx.session.switchModel({ sessionID: sessionID as never, model: model as never })
        // Solo se pide la mantención si el proveedor afecta a algún nivel; si no, la sesión solo sigue.
        const text = affectsTiers(providerID)
          ? `The provider ${providerID} ran out of quota or balance, so this session was switched to ${formatModel(target)}. Continue the task you were doing; the agents already run on replacement models. Before you end your turn, do the swarm quota maintenance (skill ${SKILL_ID}).`
          : `The provider ${providerID} ran out of quota or balance, so this session was switched to ${formatModel(target)}. Continue the task you were doing.`
        yield* ctx.session.synthetic({
          sessionID: sessionID as never,
          text,
          description: "apex swarm: quota failover",
          resume: true,
        } as never)
        yield* Effect.logInfo(`[apex.swarm] ${sessionID} reanudada en ${formatModel(target)}`)
      })

    const onExecutionFailed = (event: ExecutionFailed) =>
      Effect.gen(function* () {
        if (!isQuotaFailure(event.data.error)) return
        const info = yield* ctx.session.get({ sessionID: event.data.sessionID as never })
        const providerID = info.model?.providerID ?? (info.agent ? models[info.agent]?.providerID : undefined)
        if (!providerID) {
          yield* Effect.logWarning(`[apex.swarm] fallo por cuota en ${event.data.sessionID} sin proveedor conocido`)
          return
        }
        const until = Date.now() + cooldownMs
        yield* serial(
          Effect.gen(function* () {
            learned = yield* persist((disk) => withBlock(disk, providerID, until), withBlock(learned, providerID, until))
            yield* Effect.logWarning(`[apex.swarm] ${providerID} sin cuota; fuera del enjambre hasta ${utcTime(learned.blocked?.[providerID] ?? until)} UTC`)
            yield* applyNow
          }),
        )
        if (config.resumeOnQuota ?? true) yield* resumeRoot(event.data.sessionID, info, providerID)
      }).pipe(Effect.catchCause(logFailure("fallo tratando un error de sesión")))

    yield* ctx.event.subscribe({ types: ["session.execution.failed"] } as never).pipe(
      Stream.runForEach((event) => onExecutionFailed(event as unknown as ExecutionFailed)),
      Effect.forkScoped,
    )

    // Un bloqueo vence por tiempo, sin ningún evento: cada minuto se toman los bloqueos del
    // fichero (también los de otras instancias) y se aplican.
    const expiry = Effect.gen(function* () {
      yield* Effect.sleep("1 minute")
      yield* refresh
    }).pipe(Effect.catchCause(logFailure("fallo revisando las cuotas")), Effect.forever)
    yield* Effect.forkScoped(expiry)

    // --- Tool: estado y guardado de los niveles -------------------------------------
    const changesFrom = (before: Record<string, ModelChoice | null>): string[] =>
      roles
        .filter((role) => formatModel(before[role.id] ?? null) !== formatModel(models[role.id] ?? null))
        .map((role) => `${role.id}: ${formatModel(before[role.id] ?? null)} → ${formatModel(models[role.id] ?? null)}`)

    const status = (): string => {
      const lines: string[] = [`apex swarm · state ${stateFile}${learned.lastReview ? ` · last review ${new Date(learned.lastReview).toISOString().slice(0, 10)}` : ""}`]
      if (note) lines.push("", "PENDING:", ...note.split("\n").filter((line) => line.startsWith("- ")))
      const blocks = liveBlocks(learned.blocked)
      if (Object.keys(blocks).length > 0) {
        const handled = new Set(learned.handled ?? [])
        lines.push(
          "",
          "QUOTA (provider out of rotation; action=unblock once its quota is back; action=ack if the user declines replacements):",
          ...Object.entries(blocks).map(
            ([providerID, until]) =>
              `${providerID} until ${utcTime(until)} UTC · ${handled.has(providerID) ? "handled" : affectsTiers(providerID) ? "waiting for a decision" : "no tier affected"}`,
          ),
        )
      }
      lines.push(`fallback providers (replacements without asking): ${(config.fallbackProviders ?? []).join(", ") || "none"}`)
      lines.push("", "TIERS (candidates in order; ✓ in catalog, ✗ missing; → in use):")
      for (const tier of usedTiers) {
        const who = roles.filter((role) => role.tier === tier && !asList(config.agents?.[role.id]?.model).length).map((role) => role.id)
        const chosen = pickModel(tierCandidates(tier, config, learned), catalog, blockedSet(learned))
        lines.push(`${tier} [${who.join(", ")}] → ${formatModel(chosen)}`)
        for (const spec of tierCandidates(tier, config, learned)) {
          const choice = parseModel(spec)
          const ok = choice && catalog?.has(refOf(choice))
          const origin = learned.tiers[tier]?.includes(spec) ? "learned" : asList(config.tiers?.[tier]).includes(spec) ? "config" : "default"
          const blockedUntil = choice ? blocks[choice.providerID] : undefined
          lines.push(`  ${ok ? "✓" : "✗"} ${spec} (${origin})${blockedUntil ? ` · quota-blocked until ${utcTime(blockedUntil)} UTC` : ""}`)
        }
      }
      const pinned = roles.filter((role) => asList(config.agents?.[role.id]?.model).length > 0)
      for (const role of pinned) lines.push(`${role.id} pinned in config → ${formatModel(models[role.id] ?? null)}`)
      const known = new Set(learned.known)
      lines.push("", "CATALOG (models with tool calling): ref | context | $/M in/out | variants | input | flags")
      for (const card of [...cards].filter((card) => card.tools).sort((a, b) => a.ref.localeCompare(b.ref))) {
        const ctxk = card.context ? `${Math.round(card.context / 1000)}k` : "?"
        const cost = card.costIn === undefined ? "?" : `${card.costIn}/${card.costOut ?? "?"}`
        const flags = [known.has(card.ref) ? "" : "NEW", card.status && card.status !== "active" ? card.status : ""].filter(Boolean).join(" ")
        lines.push(`${card.ref} | ${ctxk} | ${cost} | ${card.variants.join(",") || "-"} | ${card.input.join(",")} | ${flags}`)
      }
      return lines.join("\n")
    }

    /**
     * Cambia el modelo o el esfuerzo de una sesión hija de quien llama, sin tocar el nivel del rol:
     * el orquestador sube el esfuerzo de un subagente que se quedó corto y lo continúa en la misma
     * sesión, con todo su historial, en vez de lanzar otra desde cero.
     */
    const tune = (input: { sessionID?: string; model?: string; variant?: string }, caller: string | undefined) =>
      Effect.gen(function* () {
        const target = input.sessionID?.trim() ?? ""
        if (!target) return { report: "Not tuned: pass sessionID (the child session to adjust)." }
        const info = (yield* ctx.session.get({ sessionID: target as never }).pipe(Effect.catch(() => Effect.succeed(null)))) as {
          parentID?: unknown
          agent?: unknown
          model?: { providerID?: unknown; id?: unknown; variant?: unknown }
        } | null
        if (!info) return { report: `Not tuned: session ${target} does not exist.` }
        if (info.parentID == null || (caller !== undefined && String(info.parentID) !== caller))
          return { report: `Not tuned: ${target} is not a child session you launched. tune only adjusts your own subagent sessions.` }
        const agent = info.agent === undefined ? "?" : String(info.agent)
        const current: ModelChoice | null = info.model?.providerID && info.model.id
          ? { providerID: String(info.model.providerID), id: String(info.model.id), ...(info.model.variant ? { variant: String(info.model.variant) } : {}) }
          : models[agent] ?? null
        let next: ModelChoice | null
        if (input.model?.trim()) {
          next = parseModel(input.model.trim())
          if (!next) return { report: `Not tuned: "${input.model}" is not provider/model#variant.` }
          if (input.variant?.trim()) next = { ...next, variant: input.variant.trim() }
        } else if (input.variant?.trim()) {
          if (!current) return { report: `Not tuned: the model of ${target} is unknown; pass model as provider/model#variant.` }
          next = { providerID: current.providerID, id: current.id, variant: input.variant.trim() }
        } else return { report: "Not tuned: pass model (provider/model#variant) or variant." }
        const variants = catalog!.get(refOf(next))
        if (!variants) return { report: `Not tuned: ${refOf(next)} is not in the catalog (action=status lists it).` }
        if (next.variant && !variants.includes(next.variant))
          return { report: `Not tuned: ${refOf(next)} has no variant "${next.variant}" (has: ${variants.join(", ") || "none"}).` }
        const until = liveBlocks(learned.blocked)[next.providerID]
        if (until) return { report: `Not tuned: ${next.providerID} is out of quota until ${utcTime(until)} UTC.` }
        const model = { providerID: next.providerID, id: next.id, ...(next.variant ? { variant: next.variant } : {}) }
        yield* ctx.session.switchModel({ sessionID: target as never, model: model as never })
        yield* Effect.logInfo(`[apex.swarm] ${target} (${agent}) ajustada: ${formatModel(current)} → ${formatModel(next)}`)
        return {
          report:
            `Tuned ${agent} session ${target}: ${formatModel(current)} → ${formatModel(next)}. Only this session changed; the ${agent} tier is the same. ` +
            `Now continue it with the subagent tool: agent "${agent}", sessionID "${target}", no model parameter, and say what to look at again.`,
        }
      })

    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        description:
          "Model tiers of the apex swarm. action=status shows each tier's candidates, the model catalog " +
          "(context, cost, variants, input, NEW flags) and the providers blocked by quota. action=set saves new candidate " +
          "lists for one or more tiers, in order, as provider/model#variant, reloads the agents and marks the active quota " +
          "blocks handled. action=unblock puts a provider back in rotation after its quota is restored (pass provider). " +
          "action=ack marks the active quota blocks handled without changes, when the user declines replacements. " +
          "action=tune changes the model or the reasoning effort of ONE child session you launched (pass sessionID, and " +
          "model as provider/model#variant or only variant); then continue that same session with the subagent tool. " +
          `Load the ${SKILL_ID} skill before using set.`,
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["status", "set", "unblock", "ack", "tune"] },
            sessionID: { type: "string", description: "action=tune: the child session to adjust (the sessionID the subagent tool returned)" },
            model: { type: "string", description: "action=tune: provider/model#variant for that session; omit to keep its model" },
            variant: { type: "string", description: "action=tune: only change the reasoning effort, e.g. high or xhigh" },
            tiers: {
              type: "object",
              description: "action=set: tier → ordered candidates. Tiers: orchestrator, fast, specialist, deep, vision.",
              additionalProperties: { type: "array", items: { type: "string" } },
            },
            note: { type: "string", description: "action=set: one line on why, kept with the state" },
            provider: { type: "string", description: "action=unblock: provider to put back in rotation, e.g. opencode-go" },
          },
          required: ["action"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { report: { type: "string" } },
          required: ["report"],
          additionalProperties: false,
        },
        execute: (rawInput: unknown, toolCtx?: { sessionID?: string }) =>
          Effect.gen(function* () {
            const input = (rawInput ?? {}) as {
              action?: string
              tiers?: Record<string, unknown>
              note?: string
              provider?: string
              sessionID?: string
              model?: string
              variant?: string
            }
            if (!(yield* loadCatalog)) return { report: "The model catalog is not available right now; try again in a moment." }
            if (input.action === "tune") return yield* tune(input, toolCtx?.sessionID)
            if (input.action === "unblock") {
              const provider = input.provider?.trim() ?? ""
              const blocked = Object.keys(liveBlocks(learned.blocked)).join(", ") || "none"
              if (!liveBlocks(learned.blocked)[provider])
                return { report: `Not unblocked: ${provider || "pass provider"} is not blocked. Blocked: ${blocked}.` }
              return yield* serial(
                Effect.gen(function* () {
                  const before = { ...models }
                  const outcome = yield* trySave((disk) => withoutBlock(disk, provider))
                  if ("error" in outcome) return { report: notSaved(outcome.error) }
                  learned = outcome.state
                  yield* applyNow
                  yield* Effect.logInfo(`[apex.swarm] ${provider} vuelve a la rotación`)
                  const changes = changesFrom(before)
                  return { report: `Unblocked ${provider}. ${changes.length ? `Changes:\n${changes.join("\n")}` : "No agent changed model."}` }
                }),
              )
            }
            if (input.action === "ack") {
              const pending = Object.keys(liveBlocks(learned.blocked)).filter((providerID) => !(learned.handled ?? []).includes(providerID))
              if (pending.length === 0) return { report: "Nothing to acknowledge: no quota block is waiting for a decision." }
              return yield* serial(
                Effect.gen(function* () {
                  const before = { ...models }
                  const outcome = yield* trySave((disk) => withHandled(disk))
                  if ("error" in outcome) return { report: notSaved(outcome.error) }
                  learned = outcome.state
                  yield* applyNow
                  const changes = changesFrom(before)
                  return { report: `Acknowledged ${pending.join(", ")}: marked handled. ${changes.length ? `Changes:\n${changes.join("\n")}` : "No agent changed model."}` }
                }),
              )
            }
            if (input.action !== "set") return { report: status() }
            const entries = Object.entries(input.tiers ?? {}).map(
              ([tier, list]) => [tier, Array.isArray(list) ? list.filter((s): s is string => typeof s === "string") : []] as const,
            )
            if (entries.length === 0) return { report: "Nothing to save: pass tiers, e.g. { fast: [\"provider/model#low\", …] }." }
            const errors = entries.flatMap(([tier, list]) => validateCandidates(tier, list, catalog!))
            if (errors.length > 0) return { report: `Not saved:\n${errors.map((e) => `- ${e}`).join("\n")}` }
            return yield* serial(
              Effect.gen(function* () {
                const before = { ...models }
                // Solo se sobrescriben los niveles que este `set` trae; el resto es lo que hay en el fichero.
                // Guardar un reemplazo resuelve los bloqueos vigentes: ya no se pide la nota.
                const outcome = yield* trySave((disk) => ({
                  ...withHandled(disk),
                  tiers: { ...disk.tiers, ...Object.fromEntries(entries.map(([tier, list]) => [tier, [...list]])) },
                  known: cards.filter((card) => card.tools).map((card) => card.ref),
                  lastReview: Date.now(),
                  ...(input.note ? { note: input.note } : {}),
                }))
                if ("error" in outcome) return { report: notSaved(outcome.error) }
                learned = outcome.state
                yield* applyNow
                const changes = changesFrom(before)
                yield* Effect.logInfo(`[apex.swarm] niveles guardados: ${entries.map(([tier]) => tier).join(", ")}`)
                return {
                  report: `Saved to ${stateFile}. ${changes.length ? `Changes:\n${changes.join("\n")}` : "No agent changed model."}${
                    note ? "\nStill pending:\n" + note.split("\n").filter((l) => l.startsWith("- ")).join("\n") : "\nNothing pending."
                  }`,
                }
              }),
            )
          }).pipe(
            Effect.catch((error) => Effect.succeed({ report: `Failed: ${String(error)}` })),
            // El host exige `{ output }` cuando la tool declara esquema de salida (core/tool/runtime.ts).
            Effect.map((output) => ({ output })),
          ),
      } as never)
    })
  })
}
