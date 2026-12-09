/**
 * Directorios internos de apex (advisor, bibliotecario) fuera de la memoria del agente: un
 * `.hindsight.json` con `disabled` y `retainSessions: false` hace que Hindsight no inyecte memoria en
 * esas sesiones ni las guarde como conversaciones (gastaban tokens y ensuciaban el banco; decisión
 * de Antonio, 2026-12-09). Fuera de las carpetas de confianza, Hindsight solo acepta claves que
 * apagan, que es justo lo que se escribe. Sin Hindsight, el fichero no hace nada. Nunca pisa uno existente.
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
