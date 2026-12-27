/**
 * Apex learn — `/learn-promote <id>`: copia una skill aprendida a un directorio configurable
 * (`learn.promote.dir`, por defecto `<configDir>/skills`), como `<dir>/<id>/SKILL.md`.
 *
 * Sin pisar nada en silencio: si el destino ya existe, no se escribe salvo `--force`, y entonces
 * la copia previa se guarda antes en `backups/promote-<id>/<ts>/SKILL.md`. Queda en el registro
 * como `promote` (no es deshacible con `/learn-rollback`: el destino está fuera del almacén).
 * El id se conserva (`learned-…`), así no choca con una skill propia.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { appendLedger, learnedSkillPath, writeAtomic } from "./learn-store.js"
import { isLearnedSkillId } from "./learn-proposals.js"
import { personSay } from "./speaking.js"
import { EN, ES } from "./text/learn-text.js"

const say = personSay(EN, ES)

export interface PromoteInput {
  /** Almacén de apex (`learnDirectory()`): de aquí sale la skill. */
  readonly learnDir: string
  /** Carpeta donde están ahora las skills aprendidas (core/memory-home.ts liveSkills). Sin valor, la del almacén de apex. */
  readonly skillsDir?: string
  /** Directorio de destino: se escribe `<promoteDir>/<id>/SKILL.md`. */
  readonly promoteDir: string
  readonly id: string
  /** Reemplazar el destino si ya existe (con copia previa). */
  readonly force: boolean
  readonly now: number
}

export type PromoteResult =
  | { readonly ok: true; readonly path: string; readonly created: boolean; readonly backup?: string }
  | { readonly ok: false; readonly error: string; readonly path?: string }

export function promoteSkill(input: PromoteInput): PromoteResult {
  const { learnDir, id, now } = input
  if (!isLearnedSkillId(id)) return { ok: false, error: say("promoteNotLearned", { id: id || say("empty") }) }
  // From the folder the memory is in now: after a move the one in apex's store is an old backup.
  const source = input.skillsDir ? join(input.skillsDir, id, "SKILL.md") : learnedSkillPath(learnDir, id)
  if (!existsSync(source)) return { ok: false, error: say("promoteMissing", { id }) }
  const target = join(input.promoteDir, id, "SKILL.md")
  // Nunca sobre la propia skill (un `promote.dir` que apunte al almacén la pisaría).
  if (resolve(target) === resolve(source)) return { ok: false, error: say("promoteSelf", { path: target }) }
  const exists = existsSync(target)
  if (exists && !input.force) {
    return { ok: false, path: target, error: say("promoteExists", { path: target, id }) }
  }
  let backup: string | undefined
  if (exists) {
    backup = join(learnDir, "backups", `promote-${id}`, String(now), "SKILL.md")
    mkdirSync(dirname(backup), { recursive: true })
    copyFileSync(target, backup)
  }
  writeAtomic(target, readFileSync(source, "utf8"))
  appendLedger(learnDir, { ts: now, op: "promote", skillID: id, path: target, created: !exists, ...(backup ? { backup } : {}) })
  return { ok: true, path: target, created: !exists, ...(backup ? { backup } : {}) }
}
