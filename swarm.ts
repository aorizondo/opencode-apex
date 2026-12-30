/**
 * Apex Swarm: build como orquestador y un equipo de subagentes, cada uno con su modelo y
 * su esfuerzo. Activado por defecto desde 1.6.0 (`modules.swarm`; `false` lo apaga).
 * Los niveles, el estado común y los bloqueos viven en core/model-tiers.ts.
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
import {
  asList,
  blockedSet,
  commitState,
  defaultStateFile,
  formatModel,
  isQuotaFailure,
  liveBlocks,
  parseModel,
  pickModel,
  readState,
  refOf,
  resolveSpeed,
  tierCandidatesOf,
  TIERS,
  withBlock,
  withHandled,
  withoutBlock,
  type Catalog,
  type ModelChoice,
  type SwarmState,
  type Tier,
} from "./core/model-tiers.js"
import { loadPackagedSkills, skippedApexSkills } from "./core/skills.js"
import { ADVICE_TOOL, decideRole, denyMessage, rolePolicies } from "./core/swarm-policy.js"
import { createSafeDefaults, mcpNamespace, type SafeDefaults } from "./core/safe-defaults.js"
import { NO_PERSON_RULES, type PersonRules } from "./core/person-rules.js"
import { opencodeTempDir } from "./core/temp-access.js"
import { hostHas, isolate } from "./core/compat.js"
import { resolveFanout, type FanoutConfig } from "./core/fanout-core.js"
import { registerFanout } from "./core/fanout.js"
import { permissionReport } from "./core/permission-report.js"
import { recordDecision } from "./guard.js"
import { ruleLabel, type GuardEffect } from "./core/guard.js"
import { claimForInstance } from "./core/event-claim.js"
import { notePermissionReason } from "./core/permission-record.js"
import { advisorCandidates, providerOf, specIsTiered } from "./core/advisor-failover.js"
import { hiddenSessionModel } from "./core/hidden-agent.js"
import { ADVISOR_AGENT_ID } from "./core/advisor-agent.js"
import { sharedTracker, setRoleFingerprints } from "./core/metrics-attempts.js"
import { countStat } from "./core/tour-stats.js"
import { TASK_CLASSES, fingerprint12 } from "./core/metrics-ledger.js"
import { effectivePrompt } from "./core/agent-append.js"
import { decideExplore, setLinkHook } from "./core/explore.js"
import { adviceReport, proposalItems, sharedLedgerCache, swarmCommand, type Done } from "./core/metrics-stats.js"
import { proposalText, tierProposals } from "./core/metrics-proposals.js"
import { describePromotion, promotionNote, promotionOf, promotionState, watchPromotions, type Promotion } from "./core/model-promotions.js"
import { sendNote } from "./core/notes.js"
import { sayHidden } from "./core/hidden-messages.js"
import { isForeignEvent } from "./events.js"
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
import { commandText, speaking } from "./core/language.js"


// Los niveles y el estado viven en core/model-tiers.ts (compartidos con advisor y bibliotecario).
export * from "./core/model-tiers.js"

export const TOOL_NAME = "apex_swarm_models"
export const SKILL_ID = "apex-swarm-models"


export interface SwarmConfig {
  readonly tiers?: Partial<Record<Tier, string | readonly string[]>>
  readonly agents?: Record<string, { readonly model?: string | readonly string[]; readonly disabled?: boolean }>
  /** Texto de casa: se añade al final de build y plan desde el hook de cola (core/agent-append.ts). */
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
  /** Carriles estrictos (por defecto no): oracle sin web y la shell de git-ops solo con git, gh, consultas de paquetes e inspección. */
  readonly strictLanes?: boolean
  /** Safe defaults (core/safe-defaults.ts): external_directory, destructive shell and MCP writers ask. Opt-in in 2.4.8. */
  readonly safeDefaults?: boolean
  /**
   * OpenCode's `compaction` agent (the one that writes the summaries OpenCode itself decides on) runs on the `fast` tier, unless
   * the person gave it a model. Opt-in, its own key: `safeDefaults` is about permissions and is on by default from 2.5.0, while this
   * is a cost choice (a fast model summarizes the whole history, and the summary no longer reads the session's prompt cache).
   */
  readonly compactionAgent?: boolean
  /** Low-risk exploration (METRICS §7, F4). Off by default. */
  readonly explore?: { readonly enabled?: boolean; readonly rate?: number }
  /** 2.4.13, opt-in and global only: Code Mode scripts fan work out to swarm subagents (core/fanout.ts). */
  readonly fanout?: FanoutConfig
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


/** Candidatos de un nivel: lo aprendido, luego `swarm.tiers`, luego los de fábrica; sin repetir. */
export function tierCandidates(tier: Tier, config: SwarmConfig, learned?: SwarmState | null): readonly string[] {
  return tierCandidatesOf(tier, config.tiers, learned)
}

/** Candidatos de un rol: los fijados para ese agente en la config, o los de su nivel. */
export function candidatesFor(role: Role, config: SwarmConfig, learned?: SwarmState | null): readonly string[] {
  const own = asList(config.agents?.[role.id]?.model)
  return own.length > 0 ? own : tierCandidates(role.tier, config, learned)
}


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

/** Lista de candidatos de un agente técnico de apex (advisor, bibliotecario): no es un rol del enjambre. */
export interface TechnicalList {
  readonly name: "advisor" | "librarian"
  readonly candidates: readonly string[]
  /** La configuración empieza por un nivel (`tier:X`): un cambio de nivel lo arregla. Si no, es un modelo fijado. */
  readonly tiered: boolean
}

/** Clave de configuración de cada lista técnica (para la nota de mantenimiento). */
const TECHNICAL_KEY: Record<TechnicalList["name"], string> = { advisor: "advisor.model", librarian: "advisor.librarian.model" }

/**
 * Lista técnica degradada: su primer candidato falta en el catálogo (la misma prueba que los niveles del
 * enjambre). Un bloqueo temporal por cuota no cuenta: vence solo y `apex_swarm_models status` ya lo muestra.
 * `blocked` solo decide lo que corre ahora. Devuelve ese primer candidato y lo que corre ahora; undefined si
 * está sana o vacía.
 */
export function technicalDegraded(
  list: TechnicalList,
  catalog: Catalog,
  blocked: ReadonlySet<string>,
): { lost: string; now: ModelChoice | null } | undefined {
  const first = list.candidates.map(parseModel).find((choice) => choice !== null)
  if (!first || catalog.has(refOf(first))) return undefined
  return { lost: formatModel(first), now: pickModel(list.candidates, catalog, blocked) }
}

export interface Assessment {
  /** Niveles cuyo primer candidato ya no está en el catálogo. */
  readonly degraded: ReadonlyArray<{ tier: Tier; lost: string; now: ModelChoice | null }>
  /** Listas técnicas (advisor, bibliotecario) cuyo primer candidato falta en el catálogo (un bloqueo por cuota no cuenta). */
  readonly degradedTechnical: ReadonlyArray<{ name: TechnicalList["name"]; tiered: boolean; lost: string; now: ModelChoice | null }>
  /** Modelos con tools que no estaban en la última revisión (solo si toca revisar). */
  readonly fresh: readonly string[]
  /** Propuestas de niveles desde los datos (METRICS §10), solo en una revisión. Nunca se aplican solas. */
  readonly proposals: readonly string[]
}

/**
 * ¿Hay que pedirle al orquestador que revise los modelos? Solo cuenta los niveles que usa
 * algún rol activo. Los modelos nuevos se agrupan: como mucho una revisión cada
 * `reviewDays`. Sin `known` (primera vez) no hay nada que comparar. En una revisión,
 * `items` (intentos cerrados) dan las propuestas de niveles.
 */
export function assess(
  config: SwarmConfig,
  learned: SwarmState,
  catalog: Catalog,
  withTools: readonly string[],
  tiers: readonly Tier[],
  now = Date.now(),
  items: readonly Done[] = [],
  technical: readonly TechnicalList[] = [],
): Assessment {
  const blocked = blockedSet(learned, now)
  const degraded = tiers.flatMap((tier) => {
    const first = tierCandidates(tier, config, learned).map(parseModel).find((choice) => choice !== null)
    if (!first || catalog.has(refOf(first))) return []
    return [{ tier, lost: formatModel(first), now: pickModel(tierCandidates(tier, config, learned), catalog, blocked) }]
  })
  const degradedTechnical = technical.flatMap((list) => {
    const lost = technicalDegraded(list, catalog, blocked)
    return lost ? [{ name: list.name, tiered: list.tiered, ...lost }] : []
  })
  const reviewDays = config.reviewDays ?? 7
  const due = learned.known.length > 0 && (!learned.lastReview || now - learned.lastReview >= reviewDays * DAY)
  const known = new Set(learned.known)
  const fresh = due ? withTools.filter((ref) => !known.has(ref)) : []
  const proposals = due ? tierProposals(items, tiers.map((tier) => ({ tier, candidates: tierCandidates(tier, config, learned) }))) : []
  return { degraded, degradedTechnical, fresh, proposals }
}

/** Nota para build; vacía si no hay nada pendiente. */
export function maintenanceNote(assessment: Assessment): string {
  const reasons: string[] = []
  for (const d of assessment.degraded)
    reasons.push(`- tier \`${d.tier}\` lost its first choice \`${d.lost}\`; it now runs on \`${formatModel(d.now)}\`.`)
  // Un modelo fijado en la configuración no lo arregla un cambio de nivel: se nombra la clave que hay que cambiar.
  const pinned: string[] = []
  for (const d of assessment.degradedTechnical ?? []) {
    if (d.tiered) reasons.push(`- ${d.name} model lost its first choice \`${d.lost}\`; it now runs on \`${formatModel(d.now)}\`.`)
    else pinned.push(`- ${d.name} model \`${d.lost}\` is pinned in config and degraded; change \`${TECHNICAL_KEY[d.name]}\` in your config (a tier save cannot fix it).`)
  }
  if (assessment.fresh.length > 0) {
    const shown = assessment.fresh.slice(0, 12).map((ref) => `\`${ref}\``).join(", ")
    const more = assessment.fresh.length > 12 ? ` and ${assessment.fresh.length - 12} more` : ""
    reasons.push(`- new models in the catalog: ${shown}${more}.`)
  }
  if (reasons.length === 0 && pinned.length === 0) return ""
  if (reasons.length === 0)
    return `# Swarm model config needs a change
These pinned models are degraded and no tier change fixes them:
${pinned.join("\n")}
Do not save tiers for them. Tell the user the key to change, then continue the task you were doing.`
  reasons.push(...pinned)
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


const NOTE_DONE =
  "Swarm model maintenance is complete: the saved tiers resolved it. Nothing else to do about it; just report the change if you have not yet."
const QUOTA_DONE = "The quota maintenance is finished: the swarm uses its usual models again once the provider's block ends."
/** Auto-reanudación: como mucho una vez cada 10 minutos por sesión. */
const RESUME_COOLDOWN_MS = 10 * 60_000

/** Texto de `unselected` según qué nota estaba activa: OpenCode lo muestra cuando la nota deja de aplicar. */
const doneText = (maintenance: boolean, quota: boolean): string =>
  [maintenance ? NOTE_DONE : "", quota ? QUOTA_DONE : ""].filter(Boolean).join("\n\n")
const OWN_DONE = [doneText(true, false), doneText(false, true), doneText(true, true)]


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
  /** `experimental.model_promotions` (OpenCode): the price now as a share of the regular one, and the first UTC day at the regular price. */
  readonly promotion?: Promotion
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
    ...(promotionOf(info) ? { promotion: promotionOf(info)! } : {}),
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
  /** The call that asked (`source.id`): only to match the request in the permission record. */
  readonly source?: unknown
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
    agent: event.agent ?? "(no agent)",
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

/**
 * `swarm.safeDefaults`: raises an `allow` to `ask` for what the safe defaults list (core/safe-defaults.ts). Runs after the
 * role policy, so an `autoAllow` lift cannot undo it, and never lowers anything. Returns the effect it replaced, or null.
 */
export function applySafeDefaults(event: PermissionEvent, safe: SafeDefaults): GuardEffect | null {
  const resources = event.resources ?? []
  const verdict = safe.decide({ agent: event.agent, action: event.action, resources, incoming: event.effect })
  if (!verdict) return null
  const before = event.effect
  event.effect = verdict.effect
  if (verdict.effect === "ask") notePermissionReason(event, "safe-default")
  recordDecision({
    at: Date.now(),
    agent: event.agent ?? "(no agent)",
    action: event.action,
    resources,
    incoming: before,
    effect: verdict.effect,
    applied: verdict.effect,
    reason: verdict.reason,
    rule: `swarm: ${verdict.rule}`,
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

/**
 * Prompt de apex de un rol del enjambre: su texto y, solo en primarios, las reglas extra (herramientas y
 * PLAN_LIST_RULES). `swarm.house` y `promptAppend` no van aquí: los añade el hook de cola
 * (core/agent-append.ts), también sobre un `system` nativo. Puro, para test sin contexto.
 */
export function composeRoleSystem(role: { readonly system: string; readonly mode: string }, extra: string): string {
  return role.mode === "primary" && extra ? `${role.system}\n\n${extra}` : role.system
}

/**
 * `catalogFP` (METRICS §2): fingerprint of the catalog the swarm picked from, as refs with their variants, sorted.
 * Same catalog, same value; a model or variant added or removed changes it.
 */
export function catalogFingerprint(catalog: Catalog): string {
  const lines = [...catalog].map(([ref, variants]) => `${ref}:${[...variants].sort().join(",")}`).sort()
  return fingerprint12(lines.join("\n"))
}

/** Set by the running swarm's register (its `refresh`): re-reads the state file and reloads the agents. */
let reloadHook: (() => Promise<void>) | undefined
/** The tiers of the running swarm, set with reloadHook and cleared with it. */
let liveTiers: readonly Tier[] | undefined

/** The tiers the running swarm uses (roles not disabled). Undefined while the swarm is off or not registered. */
export function swarmUsedTiers(): readonly Tier[] | undefined {
  return liveTiers
}

/**
 * Re-reads the swarm state file and reloads the agents, as the swarm does when the file changes on disk. The workbench
 * route proposals call it after an apply or a revert. A no-op while the swarm is off.
 */
export function reloadSwarmModels(): Promise<void> {
  return reloadHook?.() ?? Promise.resolve()
}

export function register(
  ctx: Plugin.Context,
  options: {
    config: SwarmConfig
    modules: { events: boolean; endpoints: boolean; guard: boolean; advisor: boolean; plan?: boolean }
    /** `plan.projectDir`: el rol plan también escribe en `<proyecto>/.opencode/plan` (por defecto sí). */
    planProjectDir?: boolean
    /** `advisor.model` y `advisor.librarian.model` (la configuración cruda): su mantenimiento va con el del enjambre. */
    technical?: { advisor?: string | readonly string[]; librarian?: string | readonly string[] }
    /** Safe defaults: the rules the person wrote in their own config, and the MCP servers apex itself injects. */
    safe?: { person?: PersonRules; ownServers?: readonly string[] }
  },
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const { config } = options
    const roles = ROLES.filter((role) => !config.agents?.[role.id]?.disabled)
    const usedTiers = [...new Set(roles.map((role) => role.tier))]
    const tools = apexToolsSection(options.modules)
    const extra = [tools, options.modules.plan ? PLAN_LIST_RULES : "", ].filter(Boolean).join("\n\n")
    const stateFile = config.stateFile ?? defaultStateFile()
    let learned = readState(stateFile)
    let catalog: Catalog | null = null
    let cards: ModelCard[] = []
    // Panel fingerprints of each open (METRICS §2): the role's prompt as sent (+ agent-append), and the catalog now.
    // Read at each open, so a catalog loaded later is picked up and an append edited at runtime changes the hash.
    setRoleFingerprints((role) => {
      const found = ROLES.find((item) => item.id === role)
      if (!found) return {}
      return {
        promptHash: fingerprint12(effectivePrompt(found.id, composeRoleSystem(found, extra))),
        ...(catalog ? { catalogFP: catalogFingerprint(catalog) } : {}),
      }
    })
    let models = resolveModels(config, catalog, learned)
    /** `fast` tier pick for OpenCode's `compaction` agent (`swarm.compactionAgent`); null when off or nothing is free. */
    /** What this swarm last wrote into the compaction agent: only that is replaced on a reload, never a model of the person. */
    let compactionSet: ModelChoice | null = null
    // Like the roles' models, until the catalog loads it is the first candidate of the tier.
    let compactionModel: ModelChoice | null = config.compactionAgent ? pickModel(tierCandidates("fast", config, learned), null, blockedSet(learned, Date.now())) : null
    let note = ""
    let quota = ""
    // Propuesta de niveles (METRICS §10): se entrega a build en su próximo turno, sin despertarla.
    let pendingProposal = ""
    let lastProposal = ""
    let lastPromotion = ""
    const seenPromotions = new Map<string, Promotion>()
    // Candidatos del advisor y del bibliotecario, calculados en cada apply (mismos niveles que el enjambre).
    let technical: TechnicalList[] = []
    const technicalListsOf = (state: SwarmState): TechnicalList[] => [
      { name: "advisor", candidates: advisorCandidates(options.technical?.advisor, state, config.tiers), tiered: specIsTiered(options.technical?.advisor) },
      { name: "librarian", candidates: advisorCandidates(options.technical?.librarian, state, config.tiers), tiered: specIsTiered(options.technical?.librarian) },
    ]
    // Movimientos del último apply: qué roles cambiaron por un bloqueo.
    let quotaMoves: readonly QuotaMove[] = []
    const affectsTiers = (providerID: string): boolean => quotaMoves.some((move) => move.from?.providerID === providerID)
    const cooldownMs = (config.quotaCooldownMinutes ?? 60) * 60_000
    // Última auto-reanudación por sesión (en memoria: cada instancia cuenta la suya).
    const resumedAt = new Map<string, number>()

    // Low-risk exploration (METRICS §7, F4): off by default. When on, a `low` delegation may get the
    // next candidate of its role; the draw and its propensity go to the ledger.
    setLinkHook(
      config.explore?.enabled
        ? async ({ ref, childSessionID, requested }) => {
            const role = ROLES.find((entry) => entry.id === ref.role)
            if (!role) return
            const blocked = liveBlocks(learned.blocked)
            const candidates = candidatesFor(role, config, learned)
              .map((spec) => parseModel(spec))
              .filter((choice): choice is ModelChoice => choice !== null && !blocked[choice.providerID] && catalog?.get(refOf(choice)) !== undefined)
              .map((choice) => formatModel(choice))
            const draw = decideExplore({ rate: config.explore?.rate ?? 0.05, roll: Math.random(), risk: ref.risk, requested, candidates })
            if (!draw) return
            if (draw.explored && draw.model) {
              const next = parseModel(draw.model)
              if (!next) return
              const model = resolveSpeed(next, catalog)
              await Effect.runPromise(ctx.session.switchModel({ sessionID: childSessionID as never, model: model as never }))
            }
            sharedTracker().explore(childSessionID, {
              explored: draw.explored,
              propensity: draw.propensity,
              ...(draw.explored && draw.model ? { model: draw.model } : {}),
            })
          }
        : undefined,
    )

    yield* ctx.agent.transform((editor) => {
      for (const role of roles) {
        editor.update(role.id, (agent) => {
          agent.name = role.name as never
          agent.mode = role.mode
          agent.hidden = false
          // Las reglas de herramientas van en el prompt de apex; `swarm.house` y `promptAppend` en el hook de cola.
          agent.system = composeRoleSystem(role, extra)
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
      // OpenCode's `compaction` agent: a model of the fast tier only when nothing set one (the person's own wins, and an
      // agent that does not exist is not created).
      if (config.compactionAgent && compactionModel && editor.get("compaction"))
        editor.update("compaction", (agent) => {
          // Unset, or the one this swarm put there itself before (a reload may keep the agent as it was left).
          const current = agent.model as { providerID?: unknown; id?: unknown; variant?: unknown } | undefined
          const ours = current && compactionSet && current.providerID === compactionSet.providerID && current.id === compactionSet.id && current.variant === compactionSet.variant
          if (!current || ours) {
            agent.model = { providerID: compactionModel!.providerID, id: compactionModel!.id, ...(compactionModel!.variant ? { variant: compactionModel!.variant } : {}) } as never
            compactionSet = compactionModel
          }
        })
    })

    // La skill solo existe con el enjambre activo (core/skills.ts la excluye del resto).
    const skill = loadPackagedSkills().find((entry) => entry.id === SKILL_ID)
    if (skill) yield* ctx.skill.transform((editor) => {
      // Not over a skill of the same id: the person's own (or OpenCode's) wins, see core/skills.ts.
      if (editor.get(skill.id)) skippedApexSkills([skill.id])
      else editor.add(skill as never)
    })

    // Solo los roles activos: uno desactivado vuelve a lo que diga OpenCode.
    const projectDir = ctx.location?.directory ?? process.cwd()
    const allPolicies = rolePolicies(projectDir, { planProjectDir: options.planProjectDir ?? true, strictLanes: config.strictLanes ?? false })
    const policies = Object.fromEntries(roles.map((role) => [role.id, allPolicies[role.id] ?? []]))
    const policyOptions = { projectDir, home: homedir(), autoAllow: config.autoAllow ?? true }
    // Safe defaults. The MCP servers are read from the transform each time the MCP config is rebuilt (the same place
    // extras.ts sees the person's own servers), so a server added later is covered.
    let mcpServers: readonly string[] = []
    if (config.safeDefaults && hostHas(ctx, "mcp.transform")) {
      yield* ctx.mcp.transform((editor) => {
        mcpServers = editor.list().map(([name]) => mcpNamespace(name))
      })
    }
    const safe = config.safeDefaults
      ? createSafeDefaults({
          roles: new Set(Object.keys(policies)),
          person: options.safe?.person ?? NO_PERSON_RULES,
          servers: () => mcpServers,
          ownServers: options.safe?.ownServers ?? [],
          tempDir: opencodeTempDir(),
        })
      : undefined
    // Envuelto como en guard.ts: un fallo aquí no debe cortar los hooks de detrás.
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.sync(() => {
        try {
          applyRolePolicy(event as unknown as PermissionEvent, policies, policyOptions)
          if (safe) applySafeDefaults(event as unknown as PermissionEvent, safe)
        } catch (error) {
          console.error(`[apex.swarm] permission evaluation failed, left as it was: ${String(error)}`)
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
        Effect.catch((error) => Effect.logWarning(`[apex.swarm] could not save ${stateFile}: ${error}`).pipe(Effect.as(fallback))),
      )

    /** Como `save`, pero el fallo vuelve como dato: la tool lo dice en su informe y no aplica nada. */
    const trySave = (change: (disk: SwarmState) => SwarmState) =>
      save(change).pipe(
        Effect.map((state) => ({ state })),
        Effect.catch((error) => Effect.succeed({ error })),
      )
    const notSaved = (error: string) => `Not saved: could not write ${stateFile} (${error}). Nothing was applied.`

    /** Intentos cerrados para las propuestas (METRICS §10). Si el registro no se lee, no hay propuestas. */
    const ledgerItems = (): Done[] => {
      try {
        return proposalItems(sharedLedgerCache().get(), Date.now())
      } catch (error) {
        console.error(`[apex.swarm] ledger unreadable, no tier proposals: ${String(error)}`)
        return []
      }
    }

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
      technical = technicalListsOf(learned)
      const assessment = assess(config, learned, catalog, cards.filter((card) => card.tools).map((card) => card.ref), usedTiers, Date.now(), ledgerItems(), technical)
      const nextNote = maintenanceNote(assessment)
      const proposal = proposalText(assessment.proposals, TOOL_NAME)
      if (proposal && proposal !== lastProposal) {
        lastProposal = proposal
        pendingProposal = proposal
      }
      // Promotions (2.4.13): a warning only, never a change. Sent once per state, through the same channel as the proposals.
      const promos = new Map(cards.flatMap((card) => (card.promotion ? [[card.ref, card.promotion] as const] : [])))
      const promoText = promotionNote(
        watchPromotions({ tiers: usedTiers.map((tier) => ({ tier, candidates: tierCandidates(tier, config, learned) })), promotions: promos, catalog, seen: seenPromotions, now: Date.now() }),
        TOOL_NAME,
      )
      if (!promoText) lastPromotion = ""
      if (promoText && promoText !== lastPromotion) {
        lastPromotion = promoText
        pendingProposal = pendingProposal ? `${pendingProposal}\n\n${promoText}` : promoText
      }
      const handled = new Set(learned.handled ?? [])
      const pending = Object.fromEntries(Object.entries(live).filter(([providerID]) => !handled.has(providerID)))
      quotaMoves = moves
      const nextQuota = quotaNote(pending, moves, config.fallbackProviders ?? [])
      for (const role of roles)
        if (!next[role.id]) yield* Effect.logWarning(`[apex.swarm] no free candidate for ${role.id} (blocked or not in the catalog); session model kept`)
      const nextCompaction = config.compactionAgent ? pickModel(tierCandidates("fast", config, learned), catalog, blockedSet(learned, Date.now())) : null
      const compactionChanged = formatModel(nextCompaction) !== formatModel(compactionModel)
      const changed = JSON.stringify(next) !== JSON.stringify(models) || nextNote !== note || nextQuota !== quota || compactionChanged
      if (!changed) return
      if (compactionChanged) yield* Effect.logInfo(`[apex.swarm] compaction agent: ${formatModel(nextCompaction)} (fast tier)`)
      compactionModel = nextCompaction
      // 2.5.2: no "repicks" or "tierSwitches" counter any more. `models` and `note` start empty in every plugin instance,
      // so both counted plugin loads, not changes against the saved state (metrics audit M6).
      if (JSON.stringify(next) !== JSON.stringify(models)) {
        yield* Effect.logInfo(`[apex.swarm] modelos: ${roles.map((role) => `${role.id}=${formatModel(next[role.id] ?? null)}`).join(" ")}`)
      }
      if (nextNote && nextNote !== note) {
        yield* Effect.logInfo(`[apex.swarm] maintenance pending: ${assessment.degraded.length} degraded tiers, ${assessment.fresh.length} new models`)
      }
      if (nextQuota && nextQuota !== quota)
        yield* Effect.logInfo(`[apex.swarm] quota failover: ${Object.keys(live).join(", ")} out; ${moves.length} roles change model`)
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
    reloadHook = () => Effect.runPromise(refresh)
    liveTiers = usedTiers
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        reloadHook = undefined
        liveTiers = undefined
      }),
    )

    // Catálogo inicial en segundo plano (al arrancar puede no estar listo) y después,
    // cada vez que OpenCode lo refresca.
    const boot = Effect.gen(function* () {
      for (let attempt = 0; attempt < 10; attempt++) {
        yield* Effect.sleep(attempt === 0 ? "2 seconds" : "5 seconds")
        if (yield* loadCatalog) return yield* apply
      }
      yield* Effect.logWarning("[apex.swarm] could not read the model catalog; using the first candidate of each tier")
    })
    yield* Effect.forkScoped(boot)
    yield* ctx.event.subscribe({ types: ["model.updated"] } as never).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          if (yield* loadCatalog) yield* refresh
        }).pipe(Effect.catch((error) => Effect.logWarning(`[apex.swarm] catalog check failed: ${String(error)}`))),
      ),
      Effect.forkScoped,
    )

    // La propuesta va a la sesión build que queda ociosa, como nota de su próximo turno (`next-turn`):
    // no la despierta. Solo build y solo sesión raíz.
    yield* ctx.session.hook("experimental.idle", (idle) =>
      Effect.promise(async () => {
        if (!pendingProposal) return
        const sid = String(idle.sessionID)
        try {
          const info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never }))) as { parentID?: unknown; agent?: unknown } | undefined
          if (info?.parentID != null || String(info?.agent) !== "build") return
          const text = pendingProposal
          pendingProposal = ""
          await sendNote(ctx, sid, { kind: "swarm-proposal", text, mode: "next-turn" })
        } catch (error) {
          console.error(`[apex.swarm] tier proposal not delivered, ignored: ${String(error)}`)
        }
      }),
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
          yield* Effect.logInfo(`[apex.swarm] ${sessionID} already resumed less than 10 min ago; not resumed again`)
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
          yield* Effect.logWarning(`[apex.swarm] ${sessionID} (${role.id}) failed on quota and no model to resume on (${providerID} blocked); left as is`)
          return
        }
        resumedAt.set(sessionID, Date.now())
        const model = { providerID: target.providerID, id: target.id, ...(target.variant ? { variant: target.variant } : {}) }
        yield* ctx.session.switchModel({ sessionID: sessionID as never, model: model as never })
        countStat("swarm", "failovers")
        // Solo se pide la mantención si el proveedor afecta a algún nivel; si no, la sesión solo sigue.
        const text = affectsTiers(providerID)
          ? `The provider ${providerID} ran out of quota or balance, so this session was switched to ${formatModel(target)}. Continue the task you were doing; the agents already run on replacement models. Before you end your turn, do the swarm quota maintenance (skill ${SKILL_ID}).`
          : `The provider ${providerID} ran out of quota or balance, so this session was switched to ${formatModel(target)}. Continue the task you were doing.`
        yield* ctx.session.synthetic({
          sessionID: sessionID as never,
          text,
          resume: true,
        } as never)
        yield* Effect.logInfo(`[apex.swarm] ${sessionID} reanudada en ${formatModel(target)}`)
      })

    const onExecutionFailed = (event: ExecutionFailed) =>
      Effect.gen(function* () {
        if (!isQuotaFailure(event.data.error)) return
        const info = yield* ctx.session.get({ sessionID: event.data.sessionID as never })
        // Las sesiones del advisor las bloquea advisor.ts (su turno, una sola vez): aquí no se cuentan dos veces.
        if (info.agent === ADVISOR_AGENT_ID) return
        // Modelo de la sesión: el que OpenCode le tiene (session.get, packages/core/src/session/info.ts:27; el evento
        // de fallo no lo trae, packages/schema/src/session-event.ts:251). Luego el del rol del enjambre, y por último
        // la nota del bibliotecario (su modelo elegido en el pase, learn-librarian.ts applyLibrarianModel).
        const agent = info.agent ? String(info.agent) : undefined
        const noted = agent ? hiddenSessionModel(agent, event.data.sessionID) : undefined
        const providerID = info.model?.providerID ?? (agent ? models[agent]?.providerID : undefined) ?? (noted ? providerOf(noted) : undefined)
        if (!providerID) {
          yield* Effect.logWarning(`[apex.swarm] quota failure in ${event.data.sessionID} with no known provider`)
          return
        }
        const until = Date.now() + cooldownMs
        yield* serial(
          Effect.gen(function* () {
            learned = yield* persist((disk) => withBlock(disk, providerID, until), withBlock(learned, providerID, until))
            yield* Effect.logWarning(`[apex.swarm] ${providerID} out of quota; out of the swarm until ${utcTime(learned.blocked?.[providerID] ?? until)} UTC`)
            yield* applyNow
          }),
        )
        if (config.resumeOnQuota ?? true) yield* resumeRoot(event.data.sessionID, info, providerID)
      }).pipe(Effect.catchCause(logFailure("failed handling a session error")))

    // Un fallo lo trata la instancia de su directorio, una sola vez por proceso (core/event-claim.ts).
    yield* ctx.event.subscribe({ types: ["session.execution.failed"] } as never).pipe(
      Stream.runForEach((event) =>
        claimForInstance(event, "swarm.failed", { skip: isForeignEvent(event as { location?: { directory?: string } | null }, ctx.location.directory) })
          ? onExecutionFailed(event as unknown as ExecutionFailed)
          : Effect.void,
      ),
      Effect.forkScoped,
    )

    // Un bloqueo vence por tiempo, sin ningún evento: cada minuto se toman los bloqueos del
    // fichero (también los de otras instancias) y se aplican.
    const expiry = Effect.gen(function* () {
      yield* Effect.sleep("1 minute")
      yield* refresh
    }).pipe(Effect.catchCause(logFailure("quota check failed")), Effect.forever)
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
      for (const list of technical.filter((entry) => entry.candidates.length > 0)) {
        const degraded = catalog && technicalDegraded(list, catalog, blockedSet(learned))
        // A quota block is not "degraded" (maintenance ignores it) but status still shows it.
        const firstChoice = list.candidates.map(parseModel).find((choice) => choice !== null)
        const quotaBlocked = !degraded && firstChoice !== undefined && blockedSet(learned).has(firstChoice.providerID)
        lines.push(`${list.name} model → ${formatModel(pickModel(list.candidates, catalog, blockedSet(learned)))}${degraded ? " · first choice missing" : quotaBlocked ? " · first choice quota-blocked" : ""}`)
      }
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
          const promo = choice ? cards.find((card) => card.ref === refOf(choice))?.promotion : undefined
          const promoText = promo ? ` · promotion: ${describePromotion(promo)}${promotionState(promo, Date.now()) === "active" ? "" : " ⚠"}` : ""
          lines.push(`  ${ok ? "✓" : "✗"} ${spec} (${origin})${blockedUntil ? ` · quota-blocked until ${utcTime(blockedUntil)} UTC` : ""}${promoText}`)
        }
      }
      const pinned = roles.filter((role) => asList(config.agents?.[role.id]?.model).length > 0)
      for (const role of pinned) lines.push(`${role.id} pinned in config → ${formatModel(models[role.id] ?? null)}`)
      const known = new Set(learned.known)
      lines.push("", "CATALOG (models with tool calling): ref | context | $/M in/out | variants | input | flags")
      for (const card of [...cards].filter((card) => card.tools).sort((a, b) => a.ref.localeCompare(b.ref))) {
        const ctxk = card.context ? `${Math.round(card.context / 1000)}k` : "?"
        const cost = card.costIn === undefined ? "?" : `${card.costIn}/${card.costOut ?? "?"}`
        const flags = [known.has(card.ref) ? "" : "NEW", card.status && card.status !== "active" ? card.status : "", card.promotion ? `PROMO ${describePromotion(card.promotion)}` : ""].filter(Boolean).join(" ")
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
          next = resolveSpeed(next, catalog)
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
        // Escalado = fallo objetivo del integrante inicial (METRICS.md §5): línea `tune` del intento.
        sharedTracker().tune(target, formatModel(current), formatModel(next), "build")
        countStat("swarm", "tunes")
        yield* Effect.logInfo(`[apex.swarm] ${target} (${agent}) ajustada: ${formatModel(current)} → ${formatModel(next)}`)
        return {
          report:
            `Tuned ${agent} session ${target}: ${formatModel(current)} → ${formatModel(next)}. Only this session changed; the ${agent} tier is the same. ` +
            `Now continue it with the subagent tool: agent "${agent}", sessionID "${target}", no model parameter, and say what to look at again.`,
        }
      })

    // Consulta de solo lectura de build y plan (METRICS §8): desde la caché del registro, sin modelo.
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: ADVICE_TOOL,
        description: "Read-only. Past swarm first-try k of n and minutes by member for a task class and size. Call before delegating M or L steps.",
        input: {
          type: "object",
          properties: {
            class: { type: "string", enum: [...TASK_CLASSES] },
            size: { type: "string", enum: ["S", "M", "L"] },
            keywords: { type: "string", description: "title and goal of the step, max 500 chars" },
          },
          required: ["class"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { report: { type: "string" } },
          required: ["report"],
          additionalProperties: false,
        },
        execute: (rawInput: unknown) =>
          Effect.sync(() => {
            try {
              return { output: { report: adviceReport(rawInput, sharedLedgerCache(), Date.now()) } }
            } catch (error) {
              return { output: { report: `Advice unavailable: ${String(error)}` } }
            }
          }),
      } as never)
    })

    // /apex-swarm stats | baseline <integrante>: respuesta solo para la persona (sayHidden), sin turno del modelo.
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-swarm",
        description: commandText(ctx, "apex-swarm"),
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            const argument = typeof input.prompt === "string" ? input.prompt : String((input.prompt as { text?: unknown } | undefined)?.text ?? "")
            const text = yield* Effect.sync(() => speaking(ctx, sessionID, () =>
              /^\s*permissions\b/.test(argument)
                ? permissionReport({ policies, safe, person: options.safe?.person ?? NO_PERSON_RULES, servers: mcpServers, projectDir, home: homedir(), autoAllow: policyOptions.autoAllow, tempDir: opencodeTempDir() }, argument)
                : swarmCommand(argument, sharedLedgerCache(), Date.now()),
            ))
            yield* Effect.promise(() => sayHidden(ctx, sessionID, text))
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => console.error(`[apex.swarm] /apex-swarm failed: ${String(cause)}`)),
            ),
          ),
      })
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
                  yield* Effect.logInfo(`[apex.swarm] ${provider} back in rotation`)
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
                // A baseline row (METRICS §7, 2.5.2): the advice counts each member's attempts since this save.
                sharedTracker().baseline(entries.map(([tier]) => tier))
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

    // 2.4.13, opt-in: apex_agent, apex_llm and apex_worker for Code Mode scripts (core/fanout.ts). Its own isolation: a host that
    // lacks one of the pieces it needs turns off the fan-out with one log line, never the swarm.
    const fanout = resolveFanout(config.fanout)
    if (fanout.enabled) {
      // The skill exists only with the fan-out on (core/skills.ts keeps it out of the rest).
      const fanoutSkill = loadPackagedSkills().find((entry) => entry.id === "apex-fanout")
      if (fanoutSkill) yield* ctx.skill.transform((editor) => {
        if (editor.get(fanoutSkill.id)) skippedApexSkills([fanoutSkill.id])
        else editor.add(fanoutSkill as never)
      })
      yield* isolate(
        "swarm.fanout",
        registerFanout(ctx, {
          settings: fanout,
          roles: roles.filter((role) => role.mode === "subagent").map((role) => role.id),
          roleModel: (role) => models[role] ?? null,
          catalog: () => catalog,
          blocks: () => liveBlocks(learned.blocked),
          fastModel: () => pickModel(tierCandidates("fast", config, learned), catalog, blockedSet(learned, Date.now())),
        }),
      )
    }
  })
}
