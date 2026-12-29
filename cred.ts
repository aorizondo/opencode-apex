/**
 * Apex Cred (2.1): apex gestiona las credenciales. Es el ÚNICO escritor del .kdbx (credential-use-mcp
 * sale del paquete: extras.ts ya no lo inyecta).
 *
 * - Almacén: core/cred-store.ts (cerrojo entre procesos, hash antes de renombrar, fsync, 0600).
 * - Índice de redacción: core/cred.ts. Cada cambio del fichero (escritura propia o externa) reconstruye
 *   el índice y emite `credentials.changed` en el bus de apex (solo metadatos públicos).
 * - Herramientas `apex_cred_*` (core/cred-tools.ts) y captura sin interfaz en el hook `prompt`
 *   (core/cred-capture.ts). La interfaz (formularios, panel, aprobaciones) y los proxies llegan por
 *   los puertos `CredUiPort` y `CredProxyPort`; sin ellos, las herramientas fallan con "not wired".
 * - Sin `cred.kdbx.enabled`, solo se redacta lo que quedó en `ctx.storage["apex:cred"]` (1.x).
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolveKey } from "./core/crypto.js"
import { addActiveCredStore, addProjectDirectory, createCredStore, getCredRedactor, removeActiveCredStore, secretValuesOf, type CredEntry, type CredStore } from "./core/cred.js"
import { CredFile, realPathOf, releaseRegisteredCredFile, setRegisteredCredFile, type CredChange } from "./core/cred-store.js"
import { credentialUseWriteRefusal, type CredentialUseMapping } from "./core/cred-migrate.js"
import { registerCredCapture } from "./core/cred-capture.js"
import { credToolSpecs, type CredProxyPort, type CredUiPort } from "./core/cred-tools.js"
import { inferKind, type KdbxEntryRecord, type KdbxStore } from "./core/kdbx.js"
import { emit as busEmit } from "./core/bus.js"
import type { CredConfig } from "./core/config.js"
import { gaugeStat } from "./core/tour-stats.js"
import { isolate } from "./core/compat.js"
import { registerEnvInject, setStoredSecretSource } from "./core/env-inject.js"
import { hostHas } from "./core/compat.js"
import { ENV_FIELD } from "./core/env-secrets.js"
import { redactProtects } from "./redact.js"
import { createHostFlag } from "./core/host-flag.js"

export type { CredConfig }

const STORAGE_KEY = "apex:cred"
/** Ruta por defecto de apex (sin migración). */
const DEFAULT_KDBX_PATH = "~/.config/opencode/apex-creds.kdbx"

export type CredConfigInput = CredConfig & { enabled: boolean }

export function createDefaultCredConfig(): CredConfigInput {
  return {
    enabled: true,
    minLength: 6,
    group: "credential-use",
    approval: { minutes: 15, uses: 0 },
    mobile: { enabled: true, mode: "fallback", showSeconds: 60 },
    env: { inject: true, mirror: false, machines: {} },
    kdbx: {
      enabled: false,
      path: DEFAULT_KDBX_PATH,
      password: "env:APEX_CRED_KDBX_PASSWORD",
      keyFile: "",
      createIfMissing: true,
      watch: true,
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

function credEntryFromKdbx(rec: KdbxEntryRecord): CredEntry {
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
    uuid: rec.uuid,
  }
}

/**
 * Pone el índice al día con el KDBX. Un nombre que ya no está, o cuyo secreto cambió, retira sus
 * valores antiguos (siguen redactados: M5). Dos entradas con el mismo título reciben nombres únicos
 * para que ninguna secreto quede sin indexar. Devuelve cuántas entradas quedaron indexadas.
 */
export function syncKdbxToStore(kdbx: KdbxStore, store: CredStore): number {
  const wanted = new Map<string, CredEntry>()
  const used = new Set<string>()
  for (const rec of kdbx.entries()) {
    const entry = credEntryFromKdbx(rec)
    if (secretValuesOf(entry).length === 0) continue
    const base = entry.name.trim() || `entry-${(rec.uuid ?? "").replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "untitled"}`
    let name = base
    for (let n = 2; used.has(name); n++) name = `${base}#${n}`
    used.add(name)
    wanted.set(name, { ...entry, name })
  }
  for (const name of store.list()) if (!wanted.has(name)) store.remove(name)
  for (const [name, entry] of wanted) {
    try {
      store.setEntry(entry)
    } catch {
      // Todos sus secretos son más cortos que minLength: no se indexa (y lo anterior queda retirado).
      store.remove(name)
    }
  }
  return wanted.size
}

/** Puertos sin implementar: las herramientas fallan con un mensaje claro en vez de improvisar. */
export const UNWIRED_UI: CredUiPort = {
  requestEntry: async () => {
    throw new Error("UI not wired: the credential form is not available in this build")
  },
  showValues: async () => {
    throw new Error("UI not wired: showing secrets to the person is not available in this build")
  },
  askApproval: async () => {
    throw new Error("UI not wired: the person cannot be asked for approval in this build (nothing was allowed)")
  },
}

export const UNWIRED_PROXY: CredProxyPort = {
  open: async () => {
    throw new Error("proxy not wired: local credential proxies are not available in this build")
  },
  list: async () => {
    throw new Error("proxy not wired: local credential proxies are not available in this build")
  },
  close: async () => {
    throw new Error("proxy not wired: local credential proxies are not available in this build")
  },
  revoke: async () => ({ closed: 0 }),
}

export interface CredOptions {
  /** Puertos de interfaz y proxy (los implementan s3-ui y s3-proxy; Build los conecta). */
  readonly ui?: CredUiPort
  readonly proxy?: CredProxyPort
  /** Migración desde credential-use (core/cred-migrate.ts); undefined si no hay nada que mapear. */
  readonly credentialUse?: CredentialUseMapping
  /** `usage.dbPath` (config). Nothing reads it since 2.5: the env mirror with OpenCode's database is retired (OpenCode 2.7.0). */
  readonly dbPath?: string
}

/** Ruta, contraseña y opciones del fichero, con la migración de credential-use si aplica (M6). */
export function fileConfigOf(config: CredConfigInput, mapping?: CredentialUseMapping) {
  let path = expandHome(config.kdbx.path)
  let password = resolveSecretSpec(config.kdbx.password)
  let keyFile = config.kdbx.keyFile ? expandHome(config.kdbx.keyFile) : ""
  let createIfMissing = config.kdbx.createIfMissing
  // Con la ruta por defecto de apex, la de credential-use manda si su fichero existe. Nunca se crea.
  if (mapping?.path && config.kdbx.path === DEFAULT_KDBX_PATH && existsSync(mapping.path)) {
    path = mapping.path
    password = password ?? resolveSecretSpec(mapping.password)
    keyFile = keyFile || (mapping.keyFile ?? "")
    createIfMissing = false
    console.info("[apex.cred] using the KDBX of credential-use (migrated): cred.kdbx.path can set it explicitly")
  }
  if (!password && !keyFile) console.warn("[apex.cred] cred.kdbx enabled but its password/keyFile does not resolve: the credential file cannot be opened")
  return {
    path,
    password: password ?? "",
    keyFile: keyFile || undefined,
    createIfMissing,
    group: config.group,
    watch: config.kdbx.watch,
    // M6: aunque extras esté apagado, un credential-use configurado (extras.mcp o la config de OpenCode) bloquea la escritura.
    writeGuard: () => credentialUseWriteRefusal(mapping),
  }
}

export function register(ctx: Plugin.Context, config: CredConfigInput, options: CredOptions = {}): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    if (!config.enabled) return
    // The project's own directory names are not secrets either (core/cred.ts notSecretReason).
    addProjectDirectory(ctx.location?.directory ?? process.cwd())
    const store = createCredStore({ key: resolveKey("").key, minLength: config.minLength })
    const file = config.kdbx?.enabled ? new CredFile(fileConfigOf(config, options.credentialUse)) : null
    // The machines door keeps its token in this file, for this directory (core/machines-door-client.ts).
    const directory = ctx.location?.directory ?? process.cwd()
    setRegisteredCredFile(directory, file)
    // The file was read and its password resolves: the store is "unlocked" for the env injection (2.4.14).
    let unlocked = false
    // Entries that name an environment variable, read from the file itself: the store's index leaves out an entry whose
    // secrets are all shorter than `minLength`, and an injected short value must still be injected (and then redacted).
    let envEntries: CredEntry[] = []
    const refresh = (kdbx: KdbxStore): number => {
      envEntries = kdbx.entries().filter((rec) => (rec.fields?.[ENV_FIELD] ?? "").trim() !== "").map(credEntryFromKdbx)
      return syncKdbxToStore(kdbx, store)
    }

    if (file) {
      // Primera carga del índice; un fallo (fichero ausente, contraseña mal) deja el índice vacío y avisa.
      yield* Effect.promise(async () => {
        try {
          const count = await file.read(refresh)
          unlocked = true
          gaugeStat("cred", "watched", count)
        } catch (error) {
          console.warn(`[apex.cred] cannot read the credential file ${file.path}: ${String((error as Error)?.message ?? error)}`)
        }
      })
      // Cada cambio (escritura propia o externa): índice al día y aviso en el bus, sin valores.
      file.onChange((changes) => {
        // Antes de reindexar: el valor y los datos que tenía cada entrada cambiada o borrada.
        const previous = new Map<string, CredEntry | undefined>()
        for (const change of changes) if (change.action !== "added") previous.set(change.name, store.get(change.name))
        void file
          .read(refresh)
          .then(() => {
            unlocked = true
            return revokeChangedProxies(previous, store, realPathOf(file.path), options.proxy ?? UNWIRED_PROXY)
          })
          .catch((error) => {
            unlocked = false
            console.warn(`[apex.cred] could not refresh the index: ${String((error as Error)?.message ?? error)}`)
          })
        emitChanges(changes)
      })
      file.watchFile()
      yield* registerCredCapture(ctx, { store, file, minLength: config.minLength })
      const tools = credToolSpecs({
        store,
        file,
        ui: options.ui ?? UNWIRED_UI,
        proxy: options.proxy ?? UNWIRED_PROXY,
        directory,
        minLength: config.minLength,
        approval: config.approval,
        redact: (text: string) => getCredRedactor()?.(text) ?? text,
      })
      yield* ctx.tool.transform((editor) => {
        for (const spec of tools) editor.add(spec as never)
      })
    } else {
      // Secretos de /cred (< 1.0) sin KDBX: se siguen redactando, en solo lectura.
      const persisted = yield* ctx.storage.get(STORAGE_KEY)
      if (persisted && typeof persisted === "object") store.load(persisted as Record<string, string>)
    }

    // The machines' {{cred.NAME}} read the same entries, from the unlocked store only (core/env-inject.ts storedSecret).
    setStoredSecretSource(file ? { entries: () => envEntries, unlocked: () => unlocked } : undefined)
    // 2.4.14, opt-in: entries with an `apex:env` field in the agent's shell commands (core/env-inject.ts).
    if (file && config.env?.inject) {
      yield* isolate(
        "cred.env.inject",
        registerEnvInject(ctx, {
          source: { entries: () => envEntries, unlocked: () => unlocked },
          machinesFlag: createHostFlag(ctx, "machines"),
          machines: () => config.env?.machines ?? {},
          redactProtects,
        }),
      )
    }

    // Varias ubicaciones pueden vivir en el mismo proceso: cada una aporta su almacén (H2).
    addActiveCredStore(store)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (file) releaseRegisteredCredFile(directory, file)
        file?.close()
        removeActiveCredStore(store)
      }),
    )
  })
}

/**
 * Un cambio externo (KeePassXC u otra app) que cambia URL, tipo, secreto o nombre de una entrada, o la
 * borra, revoca sus proxies (review cred.ts:195). Un cambio de nombre llega como borrado del nombre viejo.
 */
export async function revokeChangedProxies(
  previous: Map<string, CredEntry | undefined>,
  store: CredStore,
  kdbxRealpath: string,
  proxy: CredProxyPort,
): Promise<void> {
  const revokes: Promise<unknown>[] = []
  for (const [name, old] of previous) {
    if (!old?.uuid) continue
    const now = store.get(name)
    const changed =
      !now ||
      now.url !== old.url ||
      (now.kind ?? "") !== (old.kind ?? "") ||
      secretValuesOf(now).join("\0") !== secretValuesOf(old).join("\0")
    if (!changed) continue
    revokes.push(proxy.revoke({ kdbxRealpath, entryUuid: old.uuid }).catch(() => undefined))
  }
  await Promise.all(revokes)
}

function emitChanges(changes: CredChange[]): void {
  void busEmit(
    "credentials.changed",
    { changes: changes.map((change) => ({ action: change.action, name: change.name, source: change.source, ...(change.credential ? { credential: change.credential } : {}) })) },
    "apex",
  ).catch(() => undefined)
}
