/**
 * Apex learn — uso, estado y fijado de las skills aprendidas (docs/design/LEARN.md, «Pasada
 * nocturna»). Sin modelo: todo es código.
 *
 *   - `usage.json` (bajo `<stateDirectory>/apex/learn/`): por skill, usos, último uso, estado
 *     (`active` | `stale` | `archived`) y `pinned`.
 *   - Uso: `recordSkillUse` (el hook `execute.after` de la herramienta `skill`).
 *   - Edad: desde el último uso o, si nunca se usó, desde la última escritura del SKILL.md.
 *     Sin uso `staleDays` → `stale`; `archiveDays` → `archived` (sale de la carga; el fichero queda).
 *   - Nunca se borra nada. Las fijadas (`pinned`) se saltan en la pasada.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { withFileLock } from "./registry.js"
import { learnedSkillPath, writeAtomic } from "./learn-store.js"
import { isRetired } from "./memory-home.js"
import { isLearnedSkillId } from "./learn-proposals.js"

export type SkillState = "active" | "stale" | "archived"

export interface SkillUsage {
  readonly uses: number
  readonly lastUsedAt?: number
  readonly state: SkillState
  readonly pinned?: boolean
  /** Cuándo cambió de estado por última vez. */
  readonly stateAt?: number
}

export type UsageMap = Record<string, SkillUsage>

export interface UsageThresholds {
  readonly staleDays: number
  readonly archiveDays: number
}

export const USAGE_THRESHOLDS: UsageThresholds = { staleDays: 14, archiveDays: 30 }

const USAGE_FILE = "usage.json"
const DAY_MS = 86_400_000

function usageFile(dir: string): string {
  return join(dir, USAGE_FILE)
}

/** Mapa de uso; vacío si no hay fichero o está corrupto. */
export function readUsage(dir: string): UsageMap {
  try {
    const raw = JSON.parse(readFileSync(usageFile(dir), "utf8")) as unknown
    return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as UsageMap) : {}
  } catch {
    return {}
  }
}

/** Aplica un cambio al mapa de uso bajo bloqueo y lo guarda. */
function mutateUsage(dir: string, change: (map: UsageMap) => UsageMap): UsageMap {
  const file = usageFile(dir)
  return withFileLock(file, () => {
    const next = change(readUsage(dir))
    writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
    return next
  })
}

const fresh = (): SkillUsage => ({ uses: 0, state: "active" })

/** Cuenta un uso de la skill y la devuelve al estado activo. */
export function recordSkillUse(dir: string, id: string, now: number): void {
  mutateUsage(dir, (map) => {
    const current = map[id] ?? fresh()
    return { ...map, [id]: { ...current, uses: current.uses + 1, lastUsedAt: now, state: "active", stateAt: current.state === "active" ? current.stateAt : now } }
  })
}

/** Estado que corresponde a una edad de inactividad. Función pura. */
export function stateForIdle(lastActiveAt: number, now: number, thresholds: UsageThresholds = USAGE_THRESHOLDS): SkillState {
  const idle = now - lastActiveAt
  if (idle >= thresholds.archiveDays * DAY_MS) return "archived"
  if (idle >= thresholds.staleDays * DAY_MS) return "stale"
  return "active"
}

/** Skills aprendidas en disco con la fecha de su última escritura. */
export function learnedSkillFiles(dir: string): { id: string; mtimeMs: number }[] {
  const root = join(dir, "skills")
  // After a move this folder is a backup: its dates say nothing about use.
  if (!existsSync(root) || isRetired(join(root, "learned-x"))) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isLearnedSkillId(entry.name) && existsSync(learnedSkillPath(dir, entry.name)))
    .map((entry) => ({ id: entry.name, mtimeMs: statSync(learnedSkillPath(dir, entry.name)).mtimeMs }))
}

/** Ids archivados: no se cargan (`loadLearnedSkills` los salta). */
export function archivedSkillIds(dir: string): Set<string> {
  return new Set(Object.entries(readUsage(dir)).filter(([, usage]) => usage.state === "archived").map(([id]) => id))
}

export interface UsagePassResult {
  readonly changed: { readonly id: string; readonly from: SkillState; readonly to: SkillState }[]
}

/**
 * Pasada de uso (sin modelo): marca `stale` o `archived` según la edad, salta las fijadas y no
 * borra nada. Devuelve los cambios de estado para que la capa de arriba recargue las skills.
 */
export function runUsagePass(dir: string, now: number, thresholds: UsageThresholds = USAGE_THRESHOLDS): UsagePassResult {
  const changed: { id: string; from: SkillState; to: SkillState }[] = []
  const files = learnedSkillFiles(dir)
  mutateUsage(dir, (map) => {
    const next: UsageMap = { ...map }
    for (const file of files) {
      const current = map[file.id] ?? fresh()
      if (current.pinned) continue
      const lastActive = Math.max(current.lastUsedAt ?? 0, file.mtimeMs)
      const to = stateForIdle(lastActive, now, thresholds)
      if (to === current.state) continue
      changed.push({ id: file.id, from: current.state, to })
      next[file.id] = { ...current, state: to, stateAt: now }
    }
    return next
  })
  return { changed }
}

/**
 * Fija o desfija una skill. Fijar la devuelve al estado activo (vuelve a cargarse) y la protege de
 * la pasada; desfijar solo quita la protección: la siguiente pasada aplica la edad.
 */
export function setPinned(dir: string, id: string, pinned: boolean, now: number): void {
  mutateUsage(dir, (map) => {
    const current = map[id] ?? fresh()
    const state: SkillState = pinned ? "active" : current.state
    return { ...map, [id]: { ...current, pinned, state, stateAt: state !== current.state ? now : current.stateAt } }
  })
}
