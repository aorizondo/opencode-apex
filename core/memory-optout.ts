/**
 * Directorios internos de apex (advisor, bibliotecario) fuera de la memoria del agente: un
 * `.hindsight.json` con `disabled` y `retainSessions: false` hace que Hindsight no inyecte memoria en
 * esas sesiones ni las guarde como conversaciones (gastaban tokens y ensuciaban el banco; decisión
 * del mantenedor, 2026-12-09). Solo lo lee el fork de Hindsight: coding-agents 0.9.1 lo ignora y necesita
 * `paths["/tmp/opencode/apex-<uid>"]` en ~/.hindsight/coding-agent.json (docs/ADVISOR.md, «Keeping
 * Hindsight out of the advisor's sessions»). Sin Hindsight, el fichero no hace nada. Nunca pisa uno existente.
 */

import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const MEMORY_OPT_OUT_FILE = ".hindsight.json"

export function ensureMemoryOptOut(dir: string): void {
  try {
    const file = join(dir, MEMORY_OPT_OUT_FILE)
    if (!existsSync(file)) writeFileSync(file, `${JSON.stringify({ disabled: true, retainSessions: false }, null, 2)}\n`)
  } catch {
    // Sin permiso: la sesión funciona igual, solo con memoria.
  }
}
