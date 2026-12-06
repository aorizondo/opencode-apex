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
 * - Permisos: los roles de solo lectura no pueden editar y ningún subagente lanza otros.
 *   Va como hook de `permission.evaluate` y no como reglas en el agente: las reglas
 *   globales del usuario (p. ej. `edit: allow`) se añaden después de las del plugin y
 *   las anularían. El hook solo endurece (allow → ask → deny), nunca abre.
 */

import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { stateDirectory } from "./core/server-endpoint.js"
import { loadPackagedSkills } from "./core/skills.js"
import {
  EXPLORE_PROMPT,
  FIXER_PROMPT,
  GIT_OPS_PROMPT,
  OBSERVER_PROMPT,
  ORACLE_PROMPT,
  ORCHESTRATOR_PROMPT,
  PLAN_PROMPT,
  RESEARCHER_PROMPT,
  ROLE_DESCRIPTIONS,
  apexToolsSection,
} from "./swarm-prompts.js"

export type Tier = "orchestrator" | "fast" | "specialist" | "deep" | "vision"
export const TIERS: readonly Tier[] = ["orchestrator", "fast", "specialist", "deep", "vision"]
type Effect3 = "allow" | "ask" | "deny"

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
  /** Fichero con lo aprendido; por defecto `<XDG_STATE_HOME>/opencode/apex-swarm.json`. */
  readonly stateFile?: string
}

/** Lo que guarda el orquestador, más lo necesario para saber qué es nuevo. */
export interface SwarmState {
  tiers: Partial<Record<Tier, string[]>>
  /** Modelos del catálogo en la última revisión, para detectar los nuevos. */
  known: string[]
  lastReview?: number
  note?: string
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
  /** Endurecimiento de permisos para este agente (ver tighten). */
  readonly limits: Record<string, Effect3>
}

/** Ningún subagente delega ni toca los modelos del enjambre. */
const NO_NESTING: Record<string, Effect3> = { subagent: "deny", [TOOL_NAME]: "deny" }
const READ_ONLY: Record<string, Effect3> = { ...NO_NESTING, edit: "deny", write: "deny", patch: "deny", apply_patch: "deny" }
/** Solo lectura y sin shell: con `shell` también se edita (sed -i). oracle lo conserva para git log/diff. */
const READ_ONLY_NO_SHELL: Record<string, Effect3> = { ...READ_ONLY, shell: "deny" }

export const ROLES: readonly Role[] = [
  { id: "build", name: "Build", mode: "primary", tier: "orchestrator", system: ORCHESTRATOR_PROMPT, limits: {} },
  { id: "plan", name: "Plan", mode: "primary", tier: "deep", system: PLAN_PROMPT, limits: {} },
  { id: "explore", name: "Explore", mode: "subagent", tier: "fast", system: EXPLORE_PROMPT, limits: READ_ONLY_NO_SHELL },
  { id: "researcher", name: "Researcher", mode: "subagent", tier: "specialist", system: RESEARCHER_PROMPT, limits: READ_ONLY_NO_SHELL },
  { id: "fixer", name: "Fixer", mode: "subagent", tier: "specialist", system: FIXER_PROMPT, limits: NO_NESTING },
  { id: "oracle", name: "Oracle", mode: "subagent", tier: "deep", system: ORACLE_PROMPT, limits: READ_ONLY },
  { id: "git-ops", name: "Git-ops", mode: "subagent", tier: "fast", system: GIT_OPS_PROMPT, limits: { ...NO_NESTING, edit: "ask", write: "ask", patch: "ask", apply_patch: "ask" } },
  { id: "observer", name: "Observer", mode: "subagent", tier: "vision", system: OBSERVER_PROMPT, limits: READ_ONLY_NO_SHELL },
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
 * Primer candidato que está en el catálogo, sin variantes que no tenga. Sin catálogo
 * (todavía no cargado) se toma el primero tal cual.
 */
export function pickModel(candidates: readonly string[], catalog: Catalog | null): ModelChoice | null {
  const parsed = candidates.map(parseModel).filter((choice): choice is ModelChoice => choice !== null)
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

export function resolveModels(
  config: SwarmConfig,
  catalog: Catalog | null,
  learned?: SwarmState | null,
): Record<string, ModelChoice | null> {
  return Object.fromEntries(ROLES.map((role) => [role.id, pickModel(candidatesFor(role, config, learned), catalog)]))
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
  const degraded = tiers.flatMap((tier) => {
    const first = tierCandidates(tier, config, learned).map(parseModel).find((choice) => choice !== null)
    if (!first || catalog.has(refOf(first))) return []
    return [{ tier, lost: formatModel(first), now: pickModel(tierCandidates(tier, config, learned), catalog) }]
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

const NOTE_DONE =
  "Swarm model maintenance is complete: the saved tiers resolved it. Nothing else to do about it; just report the change if you have not yet."

export function defaultStateFile(): string {
  return join(stateDirectory(), "apex-swarm.json")
}

export function readState(file: string): SwarmState {
  try {
    if (!existsSync(file)) return { tiers: {}, known: [] }
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<SwarmState>
    const tiers: Partial<Record<Tier, string[]>> = {}
    for (const tier of TIERS) {
      const list = raw.tiers?.[tier]
      if (Array.isArray(list)) tiers[tier] = list.filter((spec): spec is string => typeof spec === "string")
    }
    return {
      tiers,
      known: Array.isArray(raw.known) ? raw.known.filter((ref): ref is string => typeof ref === "string") : [],
      ...(typeof raw.lastReview === "number" ? { lastReview: raw.lastReview } : {}),
      ...(typeof raw.note === "string" ? { note: raw.note } : {}),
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

const RANK: Record<Effect3, number> = { allow: 0, ask: 1, deny: 2 }

interface PermissionEvent {
  readonly agent?: string
  readonly action: string
  effect: Effect3
  message?: string
}

/** Endurece el permiso según el rol del agente. Devuelve true si lo cambió. */
export function tighten(event: PermissionEvent, limits: ReadonlyMap<string, Record<string, Effect3>>): boolean {
  const limit = event.agent ? limits.get(event.agent)?.[event.action] : undefined
  if (!limit || RANK[limit] <= RANK[event.effect]) return false
  event.effect = limit
  if (limit === "deny") event.message = `The ${event.agent} role may not use ${event.action}. Report back to the orchestrator instead.`
  return true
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

export function register(
  ctx: Plugin.Context,
  options: { config: SwarmConfig; modules: { events: boolean; endpoints: boolean; guard: boolean; advisor: boolean } },
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const { config } = options
    const roles = ROLES.filter((role) => !config.agents?.[role.id]?.disabled)
    const usedTiers = [...new Set(roles.map((role) => role.tier))]
    const tools = apexToolsSection(options.modules)
    const extra = [tools, config.house?.trim() ?? ""].filter(Boolean).join("\n\n")
    const stateFile = config.stateFile ?? defaultStateFile()
    let learned = readState(stateFile)
    let catalog: Catalog | null = null
    let cards: ModelCard[] = []
    let models = resolveModels(config, catalog, learned)
    let note = ""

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
            if (note) agent.instructions = { selected: note, unselected: NOTE_DONE } as never
            else if (typeof current === "object" && current?.unselected === NOTE_DONE) agent.instructions = undefined as never
          }
        })
      }
      for (const id of HIDDEN) if (editor.get(id)) editor.update(id, (agent) => void (agent.hidden = true))
    })

    // La skill solo existe con el enjambre activo (core/skills.ts la excluye del resto).
    const skill = loadPackagedSkills().find((entry) => entry.id === SKILL_ID)
    if (skill) yield* ctx.skill.transform((editor) => void editor.add(skill as never))

    const limits = new Map(roles.map((role) => [role.id, role.limits]))
    // Envuelto como en guard.ts: un fallo aquí no debe cortar los hooks de detrás.
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.sync(() => {
        try {
          tighten(event as unknown as PermissionEvent, limits)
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

    /** Recalcula modelos y nota; recarga los agentes solo si algo cambió. */
    const apply = Effect.gen(function* () {
      if (!catalog) return
      if (learned.known.length === 0) {
        // Primera vez: se toma el catálogo de hoy como base, sin revisión.
        learned = { ...learned, known: cards.filter((card) => card.tools).map((card) => card.ref), lastReview: Date.now() }
        yield* Effect.sync(() => writeState(stateFile, learned)).pipe(
          Effect.catch((error) => Effect.logWarning(`[apex.swarm] no se pudo guardar ${stateFile}: ${String(error)}`)),
        )
      }
      const next = resolveModels(config, catalog, learned)
      const assessment = assess(config, learned, catalog, cards.filter((card) => card.tools).map((card) => card.ref), usedTiers)
      const nextNote = maintenanceNote(assessment)
      for (const role of roles)
        if (!next[role.id]) yield* Effect.logWarning(`[apex.swarm] ningún candidato de ${role.id} está en el catálogo; se queda el modelo de la sesión`)
      const changed = JSON.stringify(next) !== JSON.stringify(models) || nextNote !== note
      if (!changed) return
      if (JSON.stringify(next) !== JSON.stringify(models))
        yield* Effect.logInfo(`[apex.swarm] modelos: ${roles.map((role) => `${role.id}=${formatModel(next[role.id] ?? null)}`).join(" ")}`)
      if (nextNote && nextNote !== note)
        yield* Effect.logInfo(`[apex.swarm] mantenimiento pendiente: ${assessment.degraded.length} niveles degradados, ${assessment.fresh.length} modelos nuevos`)
      models = next
      note = nextNote
      yield* ctx.agent.reload()
    })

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
          if (yield* loadCatalog) yield* apply
        }).pipe(Effect.catch((error) => Effect.logWarning(`[apex.swarm] fallo revisando el catálogo: ${String(error)}`))),
      ),
      Effect.forkScoped,
    )

    // --- Tool: estado y guardado de los niveles -------------------------------------
    const status = (): string => {
      const lines: string[] = [`apex swarm · state ${stateFile}${learned.lastReview ? ` · last review ${new Date(learned.lastReview).toISOString().slice(0, 10)}` : ""}`]
      if (note) lines.push("", "PENDING:", ...note.split("\n").filter((line) => line.startsWith("- ")))
      lines.push("", "TIERS (candidates in order; ✓ in catalog, ✗ missing; → in use):")
      for (const tier of usedTiers) {
        const who = roles.filter((role) => role.tier === tier && !asList(config.agents?.[role.id]?.model).length).map((role) => role.id)
        const chosen = pickModel(tierCandidates(tier, config, learned), catalog)
        lines.push(`${tier} [${who.join(", ")}] → ${formatModel(chosen)}`)
        for (const spec of tierCandidates(tier, config, learned)) {
          const choice = parseModel(spec)
          const ok = choice && catalog?.has(refOf(choice))
          const origin = learned.tiers[tier]?.includes(spec) ? "learned" : asList(config.tiers?.[tier]).includes(spec) ? "config" : "default"
          lines.push(`  ${ok ? "✓" : "✗"} ${spec} (${origin})`)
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

    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        description:
          "Model tiers of the apex swarm. action=status shows each tier's candidates and the model catalog " +
          "(context, cost, variants, input, NEW flags). action=set saves new candidate lists for one or more tiers, " +
          `in order, as provider/model#variant, and reloads the agents. Load the ${SKILL_ID} skill before using set.`,
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["status", "set"] },
            tiers: {
              type: "object",
              description: "action=set: tier → ordered candidates. Tiers: orchestrator, fast, specialist, deep, vision.",
              additionalProperties: { type: "array", items: { type: "string" } },
            },
            note: { type: "string", description: "action=set: one line on why, kept with the state" },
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
        execute: (rawInput: unknown) =>
          Effect.gen(function* () {
            const input = (rawInput ?? {}) as { action?: string; tiers?: Record<string, unknown>; note?: string }
            if (!(yield* loadCatalog)) return { report: "The model catalog is not available right now; try again in a moment." }
            if (input.action !== "set") return { report: status() }
            const entries = Object.entries(input.tiers ?? {}).map(
              ([tier, list]) => [tier, Array.isArray(list) ? list.filter((s): s is string => typeof s === "string") : []] as const,
            )
            if (entries.length === 0) return { report: "Nothing to save: pass tiers, e.g. { fast: [\"provider/model#low\", …] }." }
            const errors = entries.flatMap(([tier, list]) => validateCandidates(tier, list, catalog!))
            if (errors.length > 0) return { report: `Not saved:\n${errors.map((e) => `- ${e}`).join("\n")}` }
            const before = { ...models }
            learned = {
              tiers: { ...learned.tiers, ...Object.fromEntries(entries.map(([tier, list]) => [tier, [...list]])) },
              known: cards.filter((card) => card.tools).map((card) => card.ref),
              lastReview: Date.now(),
              ...(input.note ? { note: input.note } : learned.note ? { note: learned.note } : {}),
            }
            yield* Effect.sync(() => writeState(stateFile, learned))
            yield* apply
            const changes = roles
              .filter((role) => formatModel(before[role.id] ?? null) !== formatModel(models[role.id] ?? null))
              .map((role) => `${role.id}: ${formatModel(before[role.id] ?? null)} → ${formatModel(models[role.id] ?? null)}`)
            yield* Effect.logInfo(`[apex.swarm] niveles guardados: ${entries.map(([tier]) => tier).join(", ")}`)
            return {
              report: `Saved to ${stateFile}. ${changes.length ? `Changes:\n${changes.join("\n")}` : "No agent changed model."}${
                note ? "\nStill pending:\n" + note.split("\n").filter((l) => l.startsWith("- ")).join("\n") : "\nNothing pending."
              }`,
            }
          }).pipe(
            Effect.catch((error) => Effect.succeed({ report: `Failed: ${String(error)}` })),
            // El host exige `{ output }` cuando la tool declara esquema de salida (core/tool/runtime.ts).
            Effect.map((output) => ({ output })),
          ),
      } as never)
    })
  })
}
