/**
 * Apex Advisor — modelo del advisor con candidatos, cortacircuitos y bloqueos por cuota.
 *
 * Diseño (docs/design/LEARN.md, «Fallos de modelo», fase 1, puntos 1–4):
 *   - `advisor.model` admite un nivel (`tier:fast`), un modelo («proveedor/modelo») o una
 *     lista de candidatos en orden. Los niveles salen de `core/model-tiers.ts`, igual que
 *     en el swarm.
 *   - Un fallo de cuota o saldo bloquea el proveedor en el fichero de estado común
 *     (`apex-swarm.json`, vía `withBlock`) y pasa al siguiente candidato.
 *   - Tras `breakerAfterFailures` fallos seguidos (timeouts, turnos sin respuesta, errores
 *     de red o de modelo) el cortacircuitos se abre `breakerMinutes`: mientras tanto los
 *     permisos llegan a la persona sin la espera del plazo. Al vencer, la siguiente
 *     activación hace de prueba; un acierto lo cierra.
 *
 * El estado del cortacircuitos vive en la celda de proceso (`Symbol.for`, como el resto
 * del advisor): cada instancia del plugin ve el mismo. Los bloqueos por cuota van al
 * fichero común, así que los ven también el swarm y el resto de servidores.
 */

import {
  asList,
  blockedSet,
  commitState,
  defaultStateFile,
  isQuotaFailure,
  liveBlocks,
  pickModel,
  readState,
  refOf,
  tierCandidatesOf,
  TIERS,
  withBlock,
  type SwarmState,
  type Tier,
} from "./model-tiers.js"

/** Modelo del bibliotecario sin configurar: el nivel `fast`. */
export const LIBRARIAN_DEFAULT_SPEC = "tier:fast"

/**
 * Modelos técnicos que el mantenimiento del enjambre revisa (index.ts): solo los de los módulos encendidos.
 * Sin advisor no hay advisor.model que revisar; sin aprendizaje no hay bibliotecario.
 */
export function technicalSpecs(flags: {
  readonly advisorOn: boolean
  readonly learnOn: boolean
  readonly advisorModel?: string | readonly string[]
  readonly librarianModel?: string | readonly string[]
}): { advisor?: string | readonly string[]; librarian?: string | readonly string[] } {
  return {
    advisor: flags.advisorOn ? flags.advisorModel : undefined,
    librarian: flags.advisorOn && flags.learnOn ? (flags.librarianModel ?? LIBRARIAN_DEFAULT_SPEC) : undefined,
  }
}

/** ¿La primera entrada de la configuración es un nivel (`tier:X`)? Si no, es un modelo fijado: un cambio de nivel no lo arregla. */
export function specIsTiered(spec: string | readonly string[] | undefined): boolean {
  return asList(spec)[0]?.trim().startsWith("tier:") ?? false
}

export interface FailoverConfig {
  /** Fallos seguidos que abren el cortacircuitos. */
  readonly breakerAfterFailures: number
  /** Minutos que el advisor se salta con el cortacircuitos abierto. */
  readonly breakerMinutes: number
}

export const DEFAULT_FAILOVER: FailoverConfig = { breakerAfterFailures: 3, breakerMinutes: 10 }

/** Enfriamiento de un proveedor sin cuota (igual que `swarm.quotaCooldownMinutes` por defecto). */
export const ADVISOR_QUOTA_COOLDOWN_MS = 60 * 60_000

/**
 * Expande la configuración de `advisor.model` en candidatos "proveedor/modelo[#variante]",
 * en orden y sin repetir. `tier:<nivel>` usa los candidatos del nivel (lo aprendido, luego
 * `swarm.tiers`, luego los de fábrica). Un nivel desconocido se descarta. Sin configuración,
 * lista vacía: el advisor usa el modelo por defecto de OpenCode.
 */
export function advisorCandidates(
  spec: string | readonly string[] | undefined,
  learned?: SwarmState | null,
  tiers?: Partial<Record<Tier, string | readonly string[]>>,
): string[] {
  if (spec === undefined) return []
  const entries = typeof spec === "string" ? [spec] : [...spec]
  const out: string[] = []
  for (const entry of entries) {
    const raw = entry.trim()
    if (raw.length === 0) continue
    if (raw.startsWith("tier:")) {
      const tier = raw.slice("tier:".length) as Tier
      if (!TIERS.includes(tier)) continue
      // Igual que el swarm: lo aprendido, `swarm.tiers` y los de fábrica.
      out.push(...tierCandidatesOf(tier, tiers, learned))
    } else {
      out.push(raw)
    }
  }
  return [...new Set(out)]
}

/**
 * Primer candidato disponible, empezando en `start` (el que toca tras los cortes) y dando la
 * vuelta. Los proveedores bloqueados por cuota quedan fuera. Devuelve "proveedor/modelo"
 * sin variante (el advisor no usa variantes), o undefined si todos están bloqueados.
 */
export function chooseAdvisorModel(
  candidates: readonly string[],
  learned: SwarmState | null | undefined,
  start: number,
  now = Date.now(),
): string | undefined {
  if (candidates.length === 0) return undefined
  const offset = ((start % candidates.length) + candidates.length) % candidates.length
  const rotated = [...candidates.slice(offset), ...candidates.slice(0, offset)]
  const choice = pickModel(rotated, null, blockedSet(learned, now))
  return choice ? refOf(choice) : undefined
}

// ---------------------------------------------------------------------------
// Estado del proceso: cortacircuitos, candidato actual y modelo en uso
// ---------------------------------------------------------------------------

interface FailoverCell {
  /** Fallos seguidos desde el último acierto o el último corte. */
  failures: number
  /** Hasta cuándo está abierto el cortacircuitos (epoch ms); 0 = cerrado. */
  openUntil: number
  /** Veces que se ha abierto. */
  trips: number
  /** Índice del candidato que toca (sube con cada corte y cada cuota). */
  candidate: number
  /** Modelo "proveedor/modelo" que se pidió por última vez al advisor. */
  model?: string
  lastFailure?: string
  lastFailureAt?: number
  /** Raíces con el advisor apagado por la persona (formulario del cortacircuitos). Solo en este proceso. */
  muted?: string[]
}

const CELL_KEY = Symbol.for("apex.advisor.failover.v1")

function cell(): FailoverCell {
  const holder = globalThis as Record<symbol, FailoverCell | undefined>
  return (holder[CELL_KEY] ??= { failures: 0, openUntil: 0, trips: 0, candidate: 0 })
}

/** Hasta cuándo está abierto el cortacircuitos; undefined si está cerrado. */
export function advisorBreakerUntil(now = Date.now()): number | undefined {
  const openUntil = cell().openUntil
  return openUntil > now ? openUntil : undefined
}

/**
 * Registra un fallo del advisor (timeout, turno sin respuesta, error de red o de modelo).
 * Devuelve true si con él se abre el cortacircuitos; en ese caso el candidato avanza.
 */
export function recordAdvisorFailure(reason: string, config: FailoverConfig = DEFAULT_FAILOVER, now = Date.now()): boolean {
  const state = cell()
  state.failures++
  state.lastFailure = reason
  state.lastFailureAt = now
  if (state.failures < config.breakerAfterFailures) return false
  state.failures = 0
  state.openUntil = now + config.breakerMinutes * 60_000
  state.trips++
  state.candidate++
  return true
}

/** Un acierto cierra el cortacircuitos y borra la cuenta de fallos seguidos. */
export function recordAdvisorSuccess(): void {
  const state = cell()
  state.failures = 0
  state.openUntil = 0
}

/** Cierra el cortacircuitos ya (formulario: «probar otra vez»). El candidato no cambia. */
export function resetAdvisorBreaker(): void {
  const state = cell()
  state.failures = 0
  state.openUntil = 0
}

/** Apaga el advisor para esta raíz: sus permisos los decide la persona (formulario del cortacircuitos). */
export function muteAdvisorFor(rootID: string): void {
  const state = cell()
  state.muted = [...new Set([...(state.muted ?? []), rootID])]
}

export function advisorMutedFor(rootID: string): boolean {
  return cell().muted?.includes(rootID) ?? false
}

/** Pasa al siguiente candidato sin abrir el cortacircuitos (cuota: el proveedor ya está bloqueado). */
export function advanceAdvisorCandidate(): void {
  cell().candidate++
}

export function advisorCandidateIndex(): number {
  return cell().candidate
}

export function noteAdvisorModel(spec: string): void {
  cell().model = spec
}

export function advisorModelInUse(): string | undefined {
  return cell().model
}

/** Proveedor de un "proveedor/modelo". */
export function providerOf(spec: string): string {
  const slash = spec.indexOf("/")
  return slash > 0 ? spec.slice(0, slash) : spec
}

export interface AdvisorQuotaDeps {
  /** Bloquea el proveedor en el fichero común (`blockAdvisorProvider`). */
  readonly block: (providerID: string) => void
  /** Pasa al siguiente candidato (`advanceAdvisorCandidate`). */
  readonly advance: () => void
}

/**
 * Fallo de cuota en una sesión del advisor (advisor.ts, `session.execution.failed`). Bloquea el proveedor
 * del modelo de ESA sesión: su nota (`noted`, la de applyAdvisorModel), o el del advisor en uso (`inUse`)
 * si no hay nota. Devuelve el proveedor bloqueado; undefined si no es cuota o no hay modelo conocido, y
 * entonces el llamador lo cuenta como fallo de modelo. Un evento se trata una sola vez: lo garantiza el
 * reclamo de advisor.turn (core/event-claim.ts), antes de llamar aquí.
 */
export function handleAdvisorQuotaFailure(
  input: { readonly error: { readonly type: string; readonly status?: number }; readonly noted?: string; readonly inUse?: string },
  deps: AdvisorQuotaDeps,
): string | undefined {
  const model = input.noted ?? input.inUse
  if (!model || !isQuotaFailure(input.error)) return undefined
  const provider = providerOf(model)
  deps.block(provider)
  deps.advance()
  return provider
}

/**
 * Quota failure in a librarian session (advisor.ts, `session.execution.failed`). One owner per failure: the swarm
 * (swarm.ts, onExecutionFailed) blocks it when the module is on; with `modules.swarm: false` nobody would, so
 * advisor.ts does. Blocks the provider of THAT session's model (its note, `applyLibrarianModel`). Returns the
 * blocked provider; undefined if the swarm owns it, it is not a quota failure or no model is known. The event is
 * handled once per process: the caller claims `advisor.librarianFailed` (core/event-claim.ts) first.
 */
export function handleLibrarianQuotaFailure(
  input: { readonly swarmOn: boolean; readonly error: { readonly type: string; readonly status?: number }; readonly noted?: string },
  deps: { readonly block: (providerID: string) => void },
): string | undefined {
  if (input.swarmOn || !input.noted || !isQuotaFailure(input.error)) return undefined
  const provider = providerOf(input.noted)
  deps.block(provider)
  return provider
}

/**
 * "provider/model" of a librarian session that failed: its model note while it is valid, else what OpenCode has
 * for the session (`session.get`, as swarm.ts does) when that session runs the librarian agent. undefined when
 * neither knows (the session is not the librarian's, or no model).
 */
export function librarianSessionModel(
  noted: string | undefined,
  info: { readonly agent?: unknown; readonly model?: { readonly providerID?: string; readonly id?: string } | null } | undefined,
  librarianAgentID: string,
): string | undefined {
  if (noted) return noted
  const providerID = info?.model?.providerID
  if (!info || String(info.agent ?? "") !== librarianAgentID || !providerID) return undefined
  return `${providerID}/${info.model?.id ?? ""}`
}

/** Estado para `/advisor-stats` y los tests. */
export interface FailoverSnapshot {
  readonly failures: number
  readonly openUntil: number
  readonly trips: number
  readonly candidate: number
  readonly model?: string
  readonly lastFailure?: string
  readonly lastFailureAt?: number
}

export function advisorFailoverSnapshot(): FailoverSnapshot {
  const state = cell()
  return { ...state }
}

// ---------------------------------------------------------------------------
// Bloqueos por cuota en el fichero común
// ---------------------------------------------------------------------------

/**
 * Bloquea un proveedor sin cuota en el fichero de estado común. Lo ven el swarm, el propio
 * advisor y el resto de servidores de la máquina.
 */
export function blockAdvisorProvider(
  providerID: string,
  now = Date.now(),
  file: string = defaultStateFile(),
  cooldownMs: number = ADVISOR_QUOTA_COOLDOWN_MS,
): SwarmState {
  return commitState(file, (disk) => withBlock(disk, providerID, now + cooldownMs))
}

/** Proveedores bloqueados por cuota ahora mismo, con su vencimiento. */
export function advisorBlockedProviders(now = Date.now(), file: string = defaultStateFile()): Record<string, number> {
  return liveBlocks(readState(file, now).blocked, now)
}
