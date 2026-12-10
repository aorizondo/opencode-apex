/**
 * Estado del tour y aviso de bienvenida (docs/design/TOUR.md, «Aviso de bienvenida»).
 *
 * `<stateDirectory>/apex-tour.json`: última versión vista. El aviso sale una vez por
 * máquina y versión: el reclamo es un fichero creado con `wx` (atómico), así que con
 * varias instancias o servidores solo una gana y el aviso no sale duplicado.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { stateDirectory } from "./server-endpoint.js"

export interface TourState {
  /** Última versión de apex vista en esta máquina. */
  version: string
  /** Última vez que se ejecutó `/apex-tour` (ISO). */
  lastRunAt?: string
}

export type NoticeKind = "install" | "update"

export function tourStateFile(base: string = stateDirectory()): string {
  return join(base, "apex-tour.json")
}

/** Lee el estado; ausente o corrupto → undefined (cuenta como instalación nueva). */
export function readTourState(file: string = tourStateFile()): TourState | undefined {
  try {
    if (!existsSync(file)) return undefined
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<TourState>
    if (typeof raw !== "object" || raw === null || typeof raw.version !== "string") return undefined
    return { version: raw.version, ...(typeof raw.lastRunAt === "string" ? { lastRunAt: raw.lastRunAt } : {}) }
  } catch {
    return undefined
  }
}

export function writeTourState(file: string, state: TourState): void {
  mkdirSync(join(file, ".."), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`)
  renameSync(tmp, file)
}

/**
 * Qué aviso toca: instalación (nunca vista), actualización (vista otra versión) o nada
 * (esta versión ya es la vista). El reclamo de `claimNotice` decide quién lo muestra.
 */
export function noticeKind(state: TourState | undefined, version: string): NoticeKind | null {
  if (!state) return "install"
  if (state.version !== version) return "update"
  return null
}

/**
 * Reclama el aviso de esta versión: crea `apex-tour-notice-<version>` con `wx`.
 * Devuelve true solo a quien lo crea; el resto (u otra instancia) no lo muestra.
 */
export function claimNotice(dir: string, version: string): boolean {
  mkdirSync(dir, { recursive: true })
  const safe = version.replace(/[^A-Za-z0-9._-]/g, "_")
  try {
    closeSync(openSync(join(dir, `apex-tour-notice-${safe}`), "wx"))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
}

/**
 * Sesión en la que cabe el aviso: raíz, no advisor, no runner, no sesión del propio
 * tour. `info` es lo que devuelve `session.get` (parentID, agent, metadata).
 */
export function isNoticeSession(
  info: { parentID?: string | null; agent?: string; metadata?: Record<string, unknown> } | undefined,
  excludedAgents: readonly string[] = ["apex-advisor", "apex-runner"],
): boolean {
  if (!info) return false
  if (info.parentID) return false
  if (info.agent && excludedAgents.includes(info.agent)) return false
  const meta = info.metadata ?? {}
  if (meta.apexAdvisorFor !== undefined || meta.apexTour !== undefined) return false
  return true
}

// Step names are English. The Spanish names are silent aliases: they work, but are not listed.
const STEP_ALIASES = new Map([
  ["novedades", "news"],
  ["cifras", "stats"],
])

/** Step named in `/apex-tour <step>`; "" when there is none or it is not a plain name. */
export function tourStep(requested: string): string {
  if (!/^[a-z-]{1,30}$/.test(requested)) return ""
  return STEP_ALIASES.get(requested) ?? requested
}

/** Texto del aviso, según sea instalación o actualización (docs/design/TOUR.md). */
export function noticeText(kind: NoticeKind, version: string): string {
  if (kind === "install") {
    return "apex is active. `/apex-tour` shows you in 3 minutes what it does in your setup."
  }
  // The top default changes of this version, with the way back; the full list is in docs/MIGRATION-2.0.md.
  return (
    `apex ${version} changed some defaults (docs/MIGRATION-2.0.md):\n` +
    "- plan is on: `\"modules\": { \"plan\": false }` turns it off\n" +
    "- config event subscriptions are silent notes: `\"deliverAs\": \"prompt\"` wakes the agent\n" +
    "- the daemon starts on first use, not at load\n" +
    "- the memory nudge is off; the dump before compacting is the main save path\n" +
    "- lessons go to the wiki without approval when clean: `\"advisor\": { \"learn\": { \"autoApply\": false } }` restores approval\n" +
    "`/apex-tour news` (1 min)."
  )
}
