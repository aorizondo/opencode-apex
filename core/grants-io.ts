/**
 * Escritura y bloqueo de los ficheros de grants (store por proyecto y contador). Compartido por
 * core/grants.ts y core/grants-stats.ts: un solo sitio para que el bloqueo se comporte igual.
 *
 * Bloqueo por mkdir con espera acotada. Si no se consigue, la escritura se SALTA (nunca se escribe
 * sin bloqueo): así un grant revocado no vuelve por una copia vieja de otra instancia.
 */

import { randomUUID } from "node:crypto"
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const LOCK_STALE_MS = 10000

/** Escritura atómica (tmp + rename) en el mismo directorio. */
export function writeAtomic(file: string, content: string): void {
  mkdirSync(join(file, ".."), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, content)
  renameSync(tmp, file)
}

/** Devuelve la función que libera el bloqueo, o undefined si no se consigue en `waitMs`. */
export function acquireLock(file: string, waitMs: number): (() => void) | undefined {
  mkdirSync(join(file, ".."), { recursive: true })
  const lock = `${file}.lock`
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      mkdirSync(lock)
      return () => rmSync(lock, { recursive: true, force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined
    }
    let stale = false
    try {
      stale = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS
    } catch {
      stale = false
    }
    if (stale) {
      rmSync(lock, { recursive: true, force: true })
      continue
    }
    if (Date.now() >= deadline) return undefined
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 + Math.floor(Math.random() * 6))
  }
}
