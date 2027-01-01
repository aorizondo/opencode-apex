/**
 * Registro de la máquina — un fichero JSON por árbol de sesiones.
 *
 * Diseño (docs/design/LEARN.md y ROADMAP.md, fase 0 del 2026-12-08):
 *   - La clave de todo es el ID de la sesión RAÍZ, nunca el directorio:
 *     `session.move` conserva el ID, así que mover una sesión de proyecto no
 *     rompe nada de lo guardado.
 *   - Vive en `<XDG_STATE_HOME>/opencode/apex/sessions/<rootID>.json`, fuera de
 *     `ctx.storage`: el storage de OpenCode es global por SERVIDOR (comprobado),
 *     pero este registro lo comparten todos los servidores de la máquina.
 *   - Escrituras releer-cambiar-escribir con volcado atómico (tmp + rename),
 *     como `commitState` del swarm: varias instancias y varios servidores
 *     pueden escribir el mismo árbol.
 *
 * Cada módulo guarda su parcela bajo su propia clave (`plan`, más adelante
 * `card`, `queue`…); este módulo no conoce sus formas.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { stateDirectory } from "./server-endpoint.js"

/** Ficha de un árbol. `updatedAt` lo mantiene `commitRecord`. */
export interface RootRecord {
  rootID: string
  updatedAt: number
  /** Proyectos por los que ha pasado la raíz, el último al final. */
  projects?: { directory: string; projectID?: string; at: number }[]
  /** Parcela de cada módulo (plan.ts guarda aquí su lista). */
  [key: string]: unknown
}

/** Directorio del registro; inyectable en tests. */
export function registryDirectory(base: string = stateDirectory()): string {
  return join(base, "apex", "sessions")
}

/** Solo IDs de sesión como nombre de fichero: nada de rutas ni metacaracteres. */
function fileFor(dir: string, rootID: string): string {
  const safe = rootID.replace(/[^A-Za-z0-9_-]/g, "_")
  return join(dir, `${safe}.json`)
}

/** Lee la ficha; si no existe o está corrupta devuelve una vacía (y no revienta). */
export function readRecord(rootID: string, dir: string = registryDirectory()): RootRecord {
  const file = fileFor(dir, rootID)
  try {
    if (!existsSync(file)) return { rootID, updatedAt: 0 }
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<RootRecord>
    if (typeof raw !== "object" || raw === null) return { rootID, updatedAt: 0 }
    return { ...raw, rootID, updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0 }
  } catch (error) {
    console.error(`[apex.registry] no se pudo leer ${file}, se ignora: ${String(error)}`)
    return { rootID, updatedAt: 0 }
  }
}

/** Escritura atómica (tmp + rename), como `writeState` del swarm. */
function writeRecord(dir: string, record: RootRecord): void {
  mkdirSync(dir, { recursive: true })
  const file = fileFor(dir, record.rootID)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`)
  renameSync(tmp, file)
}

/** Pausa síncrona corta (sin ocupar la CPU) para esperar el bloqueo. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Quita un bloqueo caducado. Se mira la edad ANTES de tocar nada: si el bloqueo es fresco
 * (lo tiene un proceso vivo) se devuelve "busy" y no se mueve. Solo un bloqueo caducado se
 * aparta con `rename` a un nombre único y se borra.
 *
 * Por qué NO se devuelve nunca lo apartado: en Linux `rename(2)` reemplaza un directorio vacío
 * que ya exista en el destino. Si se devolviera el bloqueo apartado con `rename(grave, lock)`,
 * podría pisar en silencio el bloqueo que otro proceso acaba de crear en ese hueco, y los dos
 * entrarían en la sección crítica a la vez. Por eso el bloqueo caducado se borra y punto.
 *
 * Devuelve "retry" (seguir intentando) o "busy" (hay un bloqueo vivo).
 * Residuo conocido: dos procesos que retiran el MISMO bloqueo caducado a la vez pueden
 * apartar un bloqueo fresco que el primero acaba de crear entre su `statSync` y su `renameSync`.
 * Es una ventana de microsegundos que solo aparece con dos retiradas simultáneas de un bloqueo
 * ya caducado; no se cubre aquí para no volver a devolver nada a su sitio.
 */
export function removeStaleLock(lock: string, staleMs: number): "retry" | "busy" {
  let age: number
  try {
    age = Date.now() - statSync(lock).mtimeMs
  } catch {
    return "retry" // ya no estaba: alguien lo soltó
  }
  if (age <= staleMs) return "busy" // bloqueo vivo: no se toca
  const grave = `${lock}.stale-${process.pid}-${randomUUID()}`
  try {
    renameSync(lock, grave)
  } catch {
    return "retry" // lo retiró otro entre medias
  }
  rmSync(grave, { recursive: true, force: true })
  return "retry"
}

/**
 * Bloqueo por ficha entre procesos: `mkdir` es atómico. Medido en la fase 0
 * (4 procesos × 200 escrituras): releer-cambiar-escribir SIN bloqueo perdía
 * 560 de 800 actualizaciones. Un bloqueo más viejo que `staleMs` es de un
 * proceso muerto y se retira. Si no se consigue en `waitMs`, se sigue sin él
 * (mejor una posible pérdida que dejar sin plan a la sesión) y se avisa.
 *
 * `waitMs` por defecto (15 s) es MAYOR que `staleMs` (10 s): un bloqueo de un proceso muerto
 * caduca antes de que se acabe la espera, así que se retira y se escribe con bloqueo. Con la
 * espera más corta (5 s) los que esperaban a un bloqueo fantasma escribían SIN bloqueo.
 */
export function withFileLock<T>(file: string, run: () => T, waitMs = 15_000, staleMs = 10_000): T {
  const done = lockedRun(file, run, waitMs, staleMs, true)
  return (done as { readonly value: T }).value
}

/** As `withFileLock`, but never without the lock: `undefined`, and `run` not called, when it cannot be had within `waitMs`. */
export function tryFileLock<T>(file: string, run: () => T, waitMs: number, staleMs = 10_000): T | undefined {
  return lockedRun(file, run, waitMs, staleMs, false)?.value
}

function lockedRun<T>(file: string, run: () => T, waitMs: number, staleMs: number, without: boolean): { readonly value: T } | undefined {
  mkdirSync(dirname(file), { recursive: true })
  const lock = `${file}.lock`
  const rootID = file
  const deadline = Date.now() + waitMs
  let held = false
  while (!held) {
    try {
      mkdirSync(lock)
      held = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") break
      if (removeStaleLock(lock, staleMs) === "retry") continue
      if (Date.now() >= deadline) {
        if (without) console.error(`[apex.registry] could not get the lock on ${rootID} within ${waitMs} ms; writing without it`)
        break
      }
      sleepSync(2 + Math.floor(Math.random() * 6))
    }
  }
  if (!held && !without) return undefined
  try {
    return { value: run() }
  } finally {
    if (held) rmSync(lock, { recursive: true, force: true })
  }
}

/**
 * Relee la ficha, aplica el cambio sobre lo que hay AHORA y escribe, todo bajo
 * el bloqueo de la ficha. Devuelve lo escrito. `now` inyectable para tests.
 */
export function commitRecord(
  rootID: string,
  change: (record: RootRecord) => RootRecord,
  dir: string = registryDirectory(),
  now: number = Date.now(),
): RootRecord {
  return withFileLock(fileFor(dir, rootID), () => {
    const next = { ...change(readRecord(rootID, dir)), rootID, updatedAt: now }
    writeRecord(dir, next)
    return next
  })
}

/** Apunta un cambio de proyecto (session.moved) sin duplicar el último. */
export function notePlace(
  record: RootRecord,
  place: { directory: string; projectID?: string },
  at: number = Date.now(),
): RootRecord {
  const projects = Array.isArray(record.projects) ? [...record.projects] : []
  const last = projects[projects.length - 1]
  if (last?.directory === place.directory) return record
  projects.push({ directory: place.directory, ...(place.projectID ? { projectID: place.projectID } : {}), at })
  return { ...record, projects }
}

/** IDs con ficha, las más recientes primero. */
export function listRecords(dir: string = registryDirectory(), limit = 100): RootRecord[] {
  try {
    if (!existsSync(dir)) return []
    const records: RootRecord[] = []
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue
      const rootID = name.slice(0, -5)
      records.push(readRecord(rootID, dir))
    }
    return records.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit)
  } catch {
    return []
  }
}
