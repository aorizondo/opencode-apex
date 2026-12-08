/**
 * Apex Cred (1.0): redacción de las credenciales guardadas, en solo lectura.
 *
 * Desde 1.0 la gestión de credenciales vive en el MCP `credential-use-mcp` (formularios para
 * altas y cambios, proxies autenticados con aprobación, eventos); apex lo inyecta con el
 * módulo `extras`. Aquí solo queda lo que necesita el proceso de OpenCode: conocer el LITERAL
 * de cada secreto para que `redact` lo tape si aparece en un mensaje o una salida.
 *
 * - Fuente: el mismo .kdbx (`cred.kdbx`), abierto en solo lectura y recargado cuando cambia
 *   en disco. Se compara fecha/tamaño/inodo del fichero: Bun, al vigilar el directorio, solo
 *   informa del nombre del temporal con el que se guarda (no del .kdbx).
 * - Sin KDBX: lo que quedara de `/cred` (< 1.0) en `ctx.storage["apex:cred"]`, también en solo
 *   lectura, para no dejar de redactarlo.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { readFileSync, statSync, watch as fsWatch, type FSWatcher } from "node:fs"
import { homedir } from "node:os"
import { dirname } from "node:path"
import { resolveKey } from "./core/crypto.js"
import { createCredStore, getActiveCredStore, secretValuesOf, setActiveCredStore, type CredEntry, type CredStore } from "./core/cred.js"
import { inferKind, openKdbxStore, type KdbxStore } from "./core/kdbx.js"
import type { CredConfig } from "./core/config.js"
import { gaugeStat } from "./core/tour-stats.js"

export type { CredConfig }

const STORAGE_KEY = "apex:cred"

export function createDefaultCredConfig(): CredConfig & { enabled: boolean } {
  return {
    enabled: true,
    minLength: 6,
    kdbx: {
      enabled: false,
      path: "~/.config/opencode/apex-creds.kdbx",
      password: "env:APEX_CRED_KDBX_PASSWORD",
      keyFile: "",
      createIfMissing: true,
      watch: true,
      group: "apex",
    },
  }
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? p.replace(/^~/, homedir()) : p
}

/** `env:VAR` | `file:/ruta` | literal → valor (undefined si no resuelve). */
export function resolveSecretSpec(spec: string | undefined): string | undefined {
  const raw = (spec ?? "").trim()
  if (!raw) return undefined
  if (raw.startsWith("env:")) return process.env[raw.slice(4).trim()]
  if (raw.startsWith("file:")) {
    try {
      return readFileSync(expandHome(raw.slice(5).trim()), "utf8").trim()
    } catch {
      return undefined
    }
  }
  return raw
}

function credEntryFromKdbx(rec: ReturnType<KdbxStore["entries"]>[number]): CredEntry {
  return {
    name: rec.name,
    value: rec.password || undefined,
    username: rec.username || undefined,
    password: rec.password || undefined,
    url: rec.url || undefined,
    notes: rec.notes || undefined,
    kind: rec.kind || inferKind(rec),
    fields: { ...(rec.fields ?? {}) },
    protectedFields: [...(rec.protectedFields ?? [])],
  }
}

/**
 * Vuelca el KDBX al índice en memoria. Todo secreto del fichero tiene que acabar en el índice
 * (es lo que se redacta), así que dos entradas con el mismo título, o sin título, NO se pisan:
 * reciben un nombre único.
 */
export function syncKdbxToStore(kdbx: KdbxStore, store: CredStore): void {
  for (const name of store.list()) store.remove(name)
  const used = new Set<string>()
  for (const rec of kdbx.entries()) {
    const entry = credEntryFromKdbx(rec)
    if (secretValuesOf(entry).length === 0) continue
    const base = entry.name.trim() || `entry-${(rec.uuid ?? "").replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "untitled"}`
    let name = base
    for (let n = 2; used.has(name); n++) name = `${base}#${n}`
    used.add(name)
    try {
      store.setEntry({ ...entry, name })
    } catch {
      // todos sus secretos son más cortos que minLength: no se indexa
    }
  }
}

function fileStamp(path: string): string | null {
  try {
    const stat = statSync(path)
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`
  } catch {
    return null
  }
}

export function register(ctx: Plugin.Context, config: CredConfig & { enabled?: boolean }): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    if (!config.enabled) return
    const store = createCredStore({ key: resolveKey("").key, minLength: config.minLength })
    const source = config.kdbx?.enabled ? kdbxSource(config.kdbx, store) : null

    if (source) {
      yield* Effect.promise(() => source.load())
    } else {
      // Secretos de /cred (< 1.0) sin KDBX: se siguen redactando.
      const persisted = yield* ctx.storage.get(STORAGE_KEY)
      if (persisted && typeof persisted === "object") store.load(persisted as Record<string, string>)
    }

    setActiveCredStore(store)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        source?.close()
        if (getActiveCredStore() === store) setActiveCredStore(null)
      }),
    )
  })
}

/**
 * El .kdbx abierto en solo lectura (nunca se crea ni se guarda desde apex) y, con `watch`,
 * recargado cuando cambia. Si aún no existe (lo crea credential-use-mcp con su primera alta),
 * se abre en cuanto aparezca.
 */
function kdbxSource(config: CredConfig["kdbx"], store: CredStore): { load(): Promise<void>; close(): void } {
  const path = expandHome(config.path)
  const password = resolveSecretSpec(config.password)
  const keyFile = config.keyFile ? expandHome(config.keyFile) : undefined
  let kdbx: KdbxStore | null = null
  let stamp: string | null = null
  let watcher: FSWatcher | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false

  const load = async (): Promise<void> => {
    if (!password && !keyFile) return
    const now = fileStamp(path)
    if (now === null || now === stamp) return
    stamp = now
    try {
      if (kdbx) await kdbx.reload()
      else kdbx = await openKdbxStore({ path, password, keyFile, createIfMissing: false })
      if (!closed) {
        syncKdbxToStore(kdbx, store)
        gaugeStat("cred", "watched", Array.from(kdbx.entries()).length)
      }
    } catch (error) {
      // Guardado a medias o contraseña cambiada: se conserva el último índice válido.
      console.warn(`[apex.cred] cannot read the KDBX ${path}, keeping the last good index: ${String(error)}`)
    }
  }

  if (!password && !keyFile) {
    console.warn("[apex.cred] KDBX enabled but its password/keyFile does not resolve; nothing to redact from it")
  } else if (config.watch) {
    try {
      // Se vigila el DIRECTORIO: los guardados escriben un temporal y renombran.
      watcher = fsWatch(dirname(path), () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => void load(), 400)
      })
      watcher.on("error", (error) => console.warn(`[apex.cred] KDBX watcher error: ${String(error)}`))
    } catch (error) {
      console.warn(`[apex.cred] cannot watch the KDBX directory: ${String(error)}`)
    }
  }

  return {
    load,
    close: () => {
      closed = true
      if (timer) clearTimeout(timer)
      watcher?.close()
      kdbx?.close()
      kdbx = null
    },
  }
}
