/**
 * Apex Cred — el único escritor del KDBX de credenciales (credential-use-mcp queda fuera).
 *
 * - Cada operación abre el fichero (otra app puede haberlo escrito entre dos operaciones).
 * - Cola en memoria por ruta real: las operaciones de un mismo fichero van una tras otra.
 * - Cerrojo entre procesos: `<fichero>.apex-lock` (creación exclusiva). Varios servidores de
 *   OpenCode corren apex a la vez; sin esto se pisarían.
 * - Hash de los bytes al abrir; justo antes de renombrar se compara con el fichero actual. Si
 *   cambió (KeePassXC u otro proceso), se reabre, se vuelve a aplicar la operación UNA vez y, si
 *   vuelve a cambiar, se falla sin escribir nada.
 * - Escritura: temporal 0600, fsync del temporal, renombrado, fsync del directorio. Papelera off.
 * - Vigilancia del directorio con 400 ms de rebote: un cambio externo se lee y se notifica.
 * - Las notificaciones son la diferencia de nombres/contenido; los oyentes reciben solo metadatos
 *   públicos (publicMeta), nunca valores.
 */

import { randomBytes } from "node:crypto"
import { existsSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs"
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { openKdbxStore, publicMeta, sha256Hex, type KdbxStore } from "./kdbx.js"

export interface CredFileConfig {
  /** Ruta ya expandida (sin ~). */
  readonly path: string
  /** Contraseña ya resuelta (env/file). "" si no hay. */
  readonly password: string
  readonly keyFile?: string
  /** Crear el fichero en la primera alta. Nunca lo crea la migración. */
  readonly createIfMissing: boolean
  /** Grupo donde se crean las entradas nuevas (cred.group). */
  readonly group: string
  /** Vigilar el directorio y avisar de los cambios hechos fuera. */
  readonly watch: boolean
  /** Motivo para no escribir (p. ej. el MCP credential-use sigue configurado), o null. */
  readonly writeGuard?: () => string | null
  /** Cuánto espera el cerrojo de otro proceso (pruebas: menos). */
  readonly lockWaitMs?: number
}

export type CredChangeAction = "added" | "updated" | "removed"

export interface CredChange {
  readonly action: CredChangeAction
  readonly name: string
  /** Metadatos públicos (ausente al borrar). */
  readonly credential?: Record<string, unknown>
  /** `tool`: escritura de este proceso; `file`: cambio externo. */
  readonly source: "tool" | "file"
}

export type CredChangeListener = (changes: CredChange[]) => void

interface Snapshot {
  readonly stamps: Map<string, string>
  readonly metas: Map<string, Record<string, unknown>>
}

/** Colas en memoria por ruta real: el orden dentro de un mismo proceso. */
const queues = new Map<string, Promise<unknown>>()

/** Un cerrojo más viejo que esto se considera abandonado (proceso caído). */
const LOCK_STALE_MS = 30_000
/** Cuánto espera una operación al cerrojo de otro proceso antes de fallar. */
const LOCK_WAIT_MS = 10_000
const LOCK_POLL_MS = 25
const WATCH_DEBOUNCE_MS = 400

function enqueue<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve()
  const next = previous.then(run)
  queues.set(
    key,
    next.catch(() => undefined),
  )
  return next
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}

/** Ruta real del fichero; si aún no existe, la de su directorio más el nombre. */
export function realPathOf(path: string): string {
  const absolute = resolve(path)
  if (existsSync(absolute)) return realpathSync(absolute)
  const dir = dirname(absolute)
  return existsSync(dir) ? join(realpathSync(dir), basename(absolute)) : absolute
}

async function currentHash(path: string): Promise<string> {
  try {
    return sha256Hex(await readFile(path))
  } catch {
    return ""
  }
}

async function fileStamp(path: string): Promise<string | null> {
  try {
    const info = await stat(path)
    return `${info.mtimeMs}:${info.size}:${info.ino}`
  } catch {
    return null
  }
}

/** Cerrojo entre procesos: creación exclusiva de `<fichero>.apex-lock`. */
async function acquireLock(lockPath: string, waitMs: number): Promise<() => Promise<void>> {
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600)
      await handle.writeFile(`${process.pid} ${Date.now()}\n`)
      await handle.close()
      return async () => {
        await unlink(lockPath).catch(() => undefined)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => undefined)
          continue
        }
      } catch {
        continue
      }
      if (Date.now() > deadline) throw new Error("the credential file is locked by another process; nothing was written, try again")
      await sleep(LOCK_POLL_MS)
    }
  }
}

/** El fichero cambió (otra app guardó) justo antes del renombrado: nada se escribió. */
class ChangedDuringSave extends Error {}

/**
 * Escribe el temporal (0600), fsync, comprueba `unchanged` JUSTO antes de renombrar y renombra; luego
 * fsync del directorio. Así un guardado de KeePassXC (temporal + renombrado) entre la apertura y el
 * renombrado se detecta aunque el fsync haya tardado.
 */
async function writeDurable(path: string, data: Buffer, unchanged: () => Promise<boolean>): Promise<void> {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  try {
    const handle = await open(tmp, "wx", 0o600)
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (!(await unchanged())) throw new ChangedDuringSave("changed during save")
    await rename(tmp, path)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
  await open(dirname(path), "r")
    .then(async (dir) => {
      try {
        await dir.sync()
      } finally {
        await dir.close()
      }
    })
    .catch(() => undefined)
}

function snapshotOf(kdbx: KdbxStore): Snapshot {
  const stamps = new Map<string, string>()
  const metas = new Map<string, Record<string, unknown>>()
  for (const record of kdbx.entries()) {
    // El hash del registro solo vive en memoria para comparar; nunca sale de aquí.
    stamps.set(record.name, sha256Hex(Buffer.from(JSON.stringify(record))))
    metas.set(record.name, publicMeta(record))
  }
  return { stamps, metas }
}

function diff(before: Snapshot, after: Snapshot, source: CredChange["source"]): CredChange[] {
  const changes: CredChange[] = []
  for (const [name, stamp] of after.stamps) {
    const previous = before.stamps.get(name)
    if (previous === undefined) changes.push({ action: "added", name, credential: after.metas.get(name), source })
    else if (previous !== stamp) changes.push({ action: "updated", name, credential: after.metas.get(name), source })
  }
  for (const name of before.stamps.keys()) if (!after.stamps.has(name)) changes.push({ action: "removed", name, source })
  return changes
}

/** The credentials file each plugin registered, by its directory: OpenCode loads one plugin per directory in this process. */
const registeredByDirectory = new Map<string, CredFile>()

/** Called by cred.ts when it opens the credentials file of the plugin of `directory`; null removes that entry (the store is off). */
export function setRegisteredCredFile(directory: string, file: CredFile | null): void {
  if (file) registeredByDirectory.set(directory, file)
  else registeredByDirectory.delete(directory)
}

/** cred.ts's finalizer: removes the entry only while it still holds this file (a reload may have registered a new one). */
export function releaseRegisteredCredFile(directory: string, file: CredFile): void {
  if (registeredByDirectory.get(directory) === file) registeredByDirectory.delete(directory)
}

/** The credentials file registered for `directory`, or null (the store is off, or the plugin was disposed). Read by the machines door's client (core/machines-door-client.ts), not by the daemon. */
export function registeredCredFile(directory: string): CredFile | null {
  return registeredByDirectory.get(directory) ?? null
}

export class CredFile {
  readonly #config: CredFileConfig
  #baseline: Snapshot | null = null
  #listeners = new Set<CredChangeListener>()
  #watcher: FSWatcher | null = null
  #timer: ReturnType<typeof setTimeout> | null = null
  #stamp: string | null = null
  #real: string | null = null
  #closed = false

  constructor(config: CredFileConfig) {
    this.#config = config
  }

  get path(): string {
    return this.#config.path
  }

  get group(): string {
    return this.#config.group
  }

  get createIfMissing(): boolean {
    return this.#config.createIfMissing
  }

  /** Oyentes de cambios (escrituras de este proceso o cambios externos). Devuelve el desuscribir. */
  onChange(listener: CredChangeListener): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Abre el fichero y ejecuta `run` sobre él. No escribe; avisa si cambió desde la última vez. */
  async read<T>(run: (kdbx: KdbxStore) => T | Promise<T>): Promise<T> {
    const real = await this.#realPath()
    const { result, changes } = await enqueue(real, async () => {
      const kdbx = await this.#open()
      const result = await run(kdbx)
      const after = snapshotOf(kdbx)
      const changes = this.#baseline ? diff(this.#baseline, after, "file") : []
      this.#baseline = after
      this.#stamp = await fileStamp(this.path)
      return { result, changes }
    })
    this.#notify(changes)
    return result
  }

  /**
   * Abre, aplica `run`, comprueba el hash y escribe de forma atómica. Con un cambio externo en
   * medio se reabre y se vuelve a aplicar `run` una sola vez; si vuelve a cambiar, falla sin escribir.
   */
  async write<T>(run: (kdbx: KdbxStore) => T | Promise<T>): Promise<T> {
    const refusal = this.#config.writeGuard?.() ?? null
    if (refusal) throw new Error(refusal)
    const real = await this.#realPath()
    const { result, changes } = await enqueue(real, async () => {
      if (this.#config.createIfMissing) await mkdir(dirname(this.path), { recursive: true })
      // Se escribe la ruta REAL: un renombrado sobre un enlace lo sustituiría por un fichero suelto.
      const release = await acquireLock(`${real}.apex-lock`, this.#config.lockWaitMs ?? LOCK_WAIT_MS)
      try {
        for (let attempt = 1; attempt <= 2; attempt++) {
          const kdbx = await this.#open()
          const before = snapshotOf(kdbx)
          const result = await run(kdbx)
          const data = await kdbx.bytes()
          try {
            await writeDurable(real, data, async () => (await currentHash(real)) === kdbx.hash)
          } catch (error) {
            if (!(error instanceof ChangedDuringSave)) throw error
            if (attempt === 1) continue
            throw new Error("the credential file changed while it was being saved; nothing was written, try again")
          }
          const after = snapshotOf(kdbx)
          this.#baseline = after
          this.#stamp = await fileStamp(real)
          return { result, changes: diff(before, after, "tool") }
        }
        throw new Error("the credential file changed while it was being saved; nothing was written, try again")
      } finally {
        await release()
      }
    })
    this.#notify(changes)
    return result
  }

  /** Vigila el directorio: cualquier evento lleva a comparar mtime/tamaño/inodo y, si cambió, a leer. */
  watchFile(): void {
    if (this.#watcher || !this.#config.watch || this.#closed) return
    const dir = dirname(this.path)
    if (!existsSync(dir)) return
    try {
      this.#watcher = watch(dir, () => {
        if (this.#timer) clearTimeout(this.#timer)
        this.#timer = setTimeout(() => {
          this.#timer = null
          void fileStamp(this.path).then((stamp) => {
            if (stamp === null || stamp === this.#stamp) return
            void this.read(() => undefined).catch(() => undefined)
          })
        }, WATCH_DEBOUNCE_MS)
      })
      this.#watcher.on("error", () => undefined)
    } catch {
      // El directorio desaparece o no se puede vigilar: se sigue sin avisos.
    }
  }

  close(): void {
    this.#closed = true
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = null
    this.#watcher?.close()
    this.#watcher = null
    this.#listeners.clear()
  }

  async #realPath(): Promise<string> {
    this.#real ??= realPathOf(this.path)
    return this.#real
  }

  async #open(): Promise<KdbxStore> {
    const { path, password, keyFile, group, createIfMissing } = this.#config
    if (!password && !keyFile) throw new Error("apex cred: the KDBX password does not resolve (cred.kdbx.password: env:VAR or file:/path)")
    return openKdbxStore({
      path,
      password,
      keyFile: keyFile || undefined,
      createIfMissing,
      dbName: "credentials",
      group,
    })
  }

  #notify(changes: CredChange[]): void {
    if (changes.length === 0) return
    for (const listener of [...this.#listeners]) {
      try {
        listener(changes)
      } catch (error) {
        console.warn(`[apex.cred] change listener failed: ${String(error)}`)
      }
    }
  }
}

/** Para los tests y el registro: un stat sin excepciones. */
export function fileExists(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
