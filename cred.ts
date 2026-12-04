/**
 * Apex Cred — comando `/cred` + herramienta `apex_cred` para el agente.
 *
 * Almacén local de credenciales:
 *  - Declaración explícita: `/cred set ...` (sin modelo, siempre disponible).
 *  - Aprendizaje opcional: `/cred learn ...` con modelo local (off por defecto).
 *  - Backing KDBX opcional: interoperable con KeePassXC/KeePass/apps externas.
 *  - Redacción: todo valor secreto se inyecta en el motor de redact vía
 *    `core/cred.ts#getActiveCredStore().patterns()`.
 *  - Acceso del agente sin conocer el secreto: herramienta `apex_cred` que
 *    abre canales temporales (handles) y spawnea herramientas efímeras.
 *
 * Seguridad:
 *  - `list/get/describe` nunca devuelven valores secretos.
 *  - Las herramientas de canal usan el secreto internamente; la salida se
 *    redacta antes de devolverla al agente.
 *  - El TUI no enmascara `/cred set nombre=valor`; usar `--from-env` o
 *    `--from-file` para no dejar el secreto en historial.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import { Tool } from "@opencode/plugin/effect"
import type { Plugin } from "@opencode/plugin/effect"
import { randomBytes } from "node:crypto"
import { readFileSync, watch as fsWatch, type FSWatcher } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname } from "node:path"
import { resolveKey } from "./core/crypto.js"
import {
  createCredStore,
  getActiveCredStore,
  publicEntry,
  secretValuesOf,
  setActiveCredStore,
  type CredEntry,
  type CredStore,
} from "./core/cred.js"
import { openKdbxStore, parseCredentialUri, inferKind, type KdbxStore } from "./core/kdbx.js"
import { channelKind, channelUsage, isSupportedChannel, runChannelAction } from "./core/cred-channel.js"
import type { CredConfig } from "./core/config.js"
import type { CredTarget } from "./daemon/cred-input.js"
import { contentText } from "./core/tools-run.js"
import { MCP_SERVER } from "./endpoints.js"

export type { CredConfig }

const STORAGE_KEY = "apex:cred"
/** Lo que espera `/cred add|edit` a que el usuario rellene el formulario. */
const FORM_TIMEOUT_MS = 10 * 60_000

export function createDefaultCredConfig(): CredConfig & { enabled: boolean } {
  return {
    enabled: true,
    minLength: 6,
    llm: {
      enabled: false,
      endpoint: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:3b",
      timeoutMs: 4000,
      allowRemote: false,
    },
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? p.replace(/^~/, homedir()) : p
}

function resolveSecretSpec(spec: string | undefined): string | undefined {
  const raw = (spec ?? "").trim()
  if (!raw) return undefined
  if (raw.startsWith("env:")) {
    const name = raw.slice(4).trim()
    return process.env[name]
  }
  if (raw.startsWith("file:")) {
    const p = expandHome(raw.slice(5).trim())
    try {
      return readFileSync(p, "utf8").trim()
    } catch {
      return undefined
    }
  }
  return raw
}

/**
 * Redacción defensiva de la salida de un canal: cualquier secreto del almacén
 * (y las cadenas derivadas que se inyectaron, p. ej. el base64 de Basic) se
 * sustituye antes de devolver nada al agente. El hook `context` de redact lo
 * volvería a cazar, pero esta salida también va al log de la sesión.
 */
export function scrubSecrets(value: unknown, store: CredStore, extra: readonly string[] = []): unknown {
  const needles: Array<[string, string]> = []
  for (const entry of store.entries()) {
    for (const secret of secretValuesOf(entry)) {
      if (secret.length >= 4) needles.push([secret, `[REDACTED:${entry.name}]`])
    }
  }
  for (const s of extra) if (s && s.length >= 4) needles.push([s, "[REDACTED]"])
  needles.sort((a, b) => b[0].length - a[0].length)
  const scrub = (text: string): string => {
    let out = text
    for (const [needle, label] of needles) if (out.includes(needle)) out = out.split(needle).join(label)
    return out
  }
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return scrub(v)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [scrub(k), walk(x)]))
    }
    return v
  }
  return walk(value)
}

/**
 * Marca de metadata para las respuestas de `/cred`: son para el USUARIO, no
 * parte de la conversación. El hook `context`/`compaction`/`generate` de este
 * módulo las quita de cada petición (la metadata del mensaje guardado llega al
 * hook y no se envía al modelo), junto con la respuesta que las mostró. Solo la
 * petición del turno que abre la propia respuesta la conserva: es la que la
 * pone en pantalla (ver `notify`).
 */
export const UI_ONLY_KEY = "apexUiOnly"

/**
 * Marca de aviso de acpbridge: en una sesión claude-*, su provider contesta él
 * mismo, sin llamar a Claude y gratis, el turno que abre un mensaje que empieza
 * así, con ese mismo texto, y lo deja fuera de la conversación con Claude. Es un
 * comentario HTML: no se ve al renderizar el markdown.
 */
export const ACP_NOTICE = "<!-- acp-notice -->"

/**
 * Texto del synthetic de una respuesta de `/cred`. La app muestra un synthetic
 * solo por su `description` (una línea), así que lo que el usuario lee es la
 * respuesta del turno que el mensaje despierta: la de acpbridge en una sesión
 * claude-* y, en cualquier otro modelo, el eco que pide el comentario.
 */
export function credNoticeText(text: string): string {
  return [
    ACP_NOTICE,
    "<!-- apex /cred: respuesta para el usuario, no una petición. Repite el bloque siguiente tal cual y no añadas nada. -->",
    "```text",
    text,
    "```",
  ].join("\n")
}

function notify(ctx: Plugin.Context, sessionID: string, text: string): Effect.Effect<void> {
  return ctx.session
    .synthetic({
      sessionID,
      text: credNoticeText(text),
      description: "apex cred",
      metadata: { [UI_ONLY_KEY]: true },
      // Un synthetic solo aparece cuando un turno lo saca de la bandeja: con
      // resume:false esperaba al siguiente prompt y `/cred help` no mostraba
      // nada. "queue": si hay un turno en curso, va como input propio al acabar.
      delivery: "queue",
      resume: true,
    } as never)
    .pipe(Effect.asVoid, Effect.catch(() => Effect.void))
}

type RequestMessageLike = {
  readonly role?: string
  readonly content?: unknown
  readonly metadata?: Record<string, unknown>
}

const isUiOnly = (m: RequestMessageLike | undefined): boolean => m?.metadata?.[UI_ONLY_KEY] === true

/** Respuesta del modelo hecha solo de texto: el eco de una respuesta de `/cred`. */
const isTextOnlyAnswer = (m: RequestMessageLike): boolean =>
  m.role === "assistant" &&
  (typeof m.content === "string" ||
    (Array.isArray(m.content) &&
      m.content.every((p: { type?: string }) => p?.type === "text" || p?.type === "reasoning")))

/**
 * Quita de los mensajes de una petición las respuestas de `/cred` y el eco que
 * las mostró (la respuesta de solo texto que las sigue). Con `keepTrailing`, una
 * respuesta que cierra la petición se conserva: es el turno que la muestra.
 */
export function dropUiOnlyMessages<T extends RequestMessageLike>(
  messages: readonly T[],
  options: { readonly keepTrailing?: boolean } = {},
): T[] {
  const last = messages.findLastIndex((m) => m?.role !== "system")
  const kept: T[] = []
  let echo = false
  messages.forEach((m, i) => {
    if (isUiOnly(m)) {
      if (options.keepTrailing && i === last) kept.push(m)
      echo = true
      return
    }
    if (echo && isTextOnlyAnswer(m)) {
      echo = false
      return
    }
    echo = false
    kept.push(m)
  })
  return kept
}

/** Manual de `/cred`, solo para el usuario (va con la marca UI-only). */
export const CRED_HELP = `apex cred — almacén local de credenciales

Qué hace
  Guarda credenciales en tu máquina y las redacta del contexto del modelo: si
  el valor aparece en un mensaje o en la salida de una herramienta, el modelo
  ve [SECRET:…] en su lugar. El agente puede USAR una credencial (herramienta
  apex_cred) sin llegar a ver el valor. Este manual no queda en el contexto.

Guardar
  /cred set NOMBRE=VALOR               valor literal (queda en el historial del terminal)
  /cred set NOMBRE --from-env VAR      lee la variable de entorno del servidor
  /cred set NOMBRE --from-file RUTA    lee el fichero (sin salto final)
  /cred set NOMBRE ssh://user:pass@host:22
                                       URI: extrae usuario, contraseña, host y tipo
  Opciones de set:
    --url URL  --username U  --password P  --notes TEXTO
    --kind ssh|http-bearer|http-basic|api-key|database|generic
    --secret.CAMPO VALOR                 campo secreto extra (se redacta)
    --field.CAMPO VALOR                  campo público (no se redacta)
  Secretos de menos de 6 caracteres se rechazan (redactarían texto normal).

Por formulario (el secreto no se escribe en el chat; necesita cred.kdbx.enabled=true)
  /cred add [NOMBRE]                   formulario: tipo, secreto, usuario, URL, notas
  /cred edit NOMBRE                    formulario con los datos actuales; secreto vacío = se conserva
  El secreto se ve mientras lo escribes, pero va del formulario al .kdbx sin
  pasar por el modelo ni quedar en el historial. El agente puede abrir los
  mismos formularios (apex_cred_add, apex_cred_edit, apex_cred_remove).

Consultar y borrar (nunca muestran valores)
  /cred list                           nombres, tipo, host y usuario
  /cred get NOMBRE                     metadatos públicos de una entrada
  /cred rm NOMBRE                      la borra (también del .kdbx si está activo)

KeePassXC / KeePass (.kdbx)
  Con cred.kdbx.enabled=true el fichero .kdbx es la fuente de verdad: lo puedes
  abrir y editar con KeePassXC y apex recarga solo.
  /cred kdbx status                    ruta y nº de entradas
  /cred kdbx reload                    recarga a mano
  /cred kdbx save                      fuerza el guardado

Con modelo local (opcional, cred.llm.enabled=true)
  /cred learn FRASE LIBRE              "la contraseña de X es Y": propone nombre y valor
  /cred confirm | /cred discard        guarda o descarta la propuesta

Para el agente
  El agente usa apex_cred: list/get (metadatos), open (canal a la URL de la
  credencial: ssh exec o http request), use, close. El destino lo fija la
  credencial; el agente no puede mandar el secreto a otro host.

Consejos
  - Usa --from-env o --from-file para que el valor no quede en el historial.
  - Para canales, guarda la URL: ssh://host:puerto o https://api.dominio.
  - Más detalle: docs/CRED.md del plugin.`

function parseFlags(rest: string): { positional: string[]; flags: Record<string, string | boolean> } {
  const tokens = rest.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? []
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.startsWith("--")) {
      const key = t.slice(2)
      const eq = key.indexOf("=")
      if (eq >= 0) {
        flags[key.slice(0, eq)] = key.slice(eq + 1).replace(/^['"]|['"]$/g, "")
        continue
      }
      const next = tokens[i + 1]
      if (next && !next.startsWith("--")) {
        flags[key] = next.replace(/^['"]|['"]$/g, "")
        i++
      } else {
        flags[key] = true
      }
    } else {
      positional.push(t.replace(/^['"]|['"]$/g, ""))
    }
  }
  return { positional, flags }
}

function parseSetArgs(rest: string):
  | { name: string; value?: string; fromEnv?: string; fromFile?: string; uri?: string; fields: Record<string, string>; secretFields: Record<string, string>; flags: Record<string, string | boolean> }
  | null {
  const { positional, flags } = parseFlags(rest)
  const first = positional[0]
  if (!first) return null

  let name = first
  let value: string | undefined
  const eq = first.indexOf("=")
  if (eq > 0) {
    name = first.slice(0, eq)
    value = first.slice(eq + 1)
    if (positional.length > 1 && !value) value = positional.slice(1).join(" ")
  } else if (positional.length > 1 && !String(flags["from-env"] ?? flags["from-file"] ?? "")) {
    // /cred set name <value-or-uri>
    value = positional.slice(1).join(" ")
  }

  const fields: Record<string, string> = {}
  const secretFields: Record<string, string> = {}
  for (const [k, v] of Object.entries(flags)) {
    if (k.startsWith("field.")) fields[k.slice(6)] = String(v)
    if (k.startsWith("secret.") || k.startsWith("secret-field.")) {
      const key = k.startsWith("secret-field.") ? k.slice(13) : k.slice(7)
      secretFields[key] = String(v)
    }
  }

  return {
    name,
    value,
    fromEnv: typeof flags["from-env"] === "string" ? flags["from-env"] : undefined,
    fromFile: typeof flags["from-file"] === "string" ? flags["from-file"] : undefined,
    uri: typeof flags["uri"] === "string" ? flags["uri"] : typeof flags["url-cred"] === "string" ? flags["url-cred"] : undefined,
    fields,
    secretFields,
    flags,
  }
}

/** `/cred add` o `/cred add NOMBRE` a secas (sin valor, URI ni flags): se pide por formulario. */
export function isBareName(rest: string): boolean {
  const tokens = rest.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return true
  const name = tokens[0]!
  return tokens.length === 1 && !name.includes("=") && !name.startsWith("--") && !looksLikeUri(name)
}

function looksLikeUri(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/.+/.test(value)
}

function entryFromSet(
  name: string,
  value: string | undefined,
  opts: {
    uri?: string
    username?: string
    password?: string
    url?: string
    kind?: string
    notes?: string
    fields: Record<string, string>
    secretFields: Record<string, string>
  },
): CredEntry {
  let base: Partial<CredEntry> = {}
  const uri = opts.uri ?? (value && looksLikeUri(value) ? value : undefined)
  if (uri) base = parseCredentialUri(uri)

  const password = opts.password ?? (uri ? base.password : value)
  const username = opts.username ?? base.username
  const url = opts.url ?? base.url ?? (uri && !looksLikeUri(uri) ? undefined : uri)
  const kind = opts.kind ?? base.kind ?? inferKind({ url, password, username, fields: opts.fields, protectedFields: Object.keys(opts.secretFields) })

  const fields: Record<string, string> = { ...(opts.fields ?? {}) }
  const protectedFields = new Set<string>(Object.keys(opts.secretFields ?? {}))
  for (const [k, v] of Object.entries(opts.secretFields ?? {})) fields[k] = v

  return {
    name,
    value: password,
    password,
    username,
    url,
    notes: opts.notes,
    kind,
    fields,
    protectedFields: [...protectedFields],
  }
}

// ---------------------------------------------------------------------------
// LLM learn (opcional)
// ---------------------------------------------------------------------------

async function learnWithLocalModel(
  config: CredConfig["llm"],
  freeText: string,
): Promise<{ name: string; value: string } | null> {
  if (!config.enabled) return null
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/.test(config.endpoint)
  if (!isLocal && !config.allowRemote) {
    console.warn(`[apex.cred] endpoint "${config.endpoint}" no local y allowRemote=false: se ignora /cred learn`)
    return null
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs)
  try {
    const response = await fetch(`${config.endpoint.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              "Extrae de la frase del usuario un nombre corto (sin espacios) y el valor literal de una " +
              "credencial. Responde SOLO JSON: {\"name\":\"...\",\"value\":\"...\"}. Si no hay ninguna " +
              "credencial clara, responde {\"name\":null,\"value\":null}.",
          },
          { role: "user", content: freeText },
        ],
      }),
    })
    if (!response.ok) return null
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const content = data.choices?.[0]?.message?.content
    if (!content) return null
    const parsed = JSON.parse(content) as { name?: string | null; value?: string | null }
    if (!parsed.name || !parsed.value) return null
    return { name: parsed.name, value: parsed.value }
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
  }
}

// ---------------------------------------------------------------------------
// KDBX backing
// ---------------------------------------------------------------------------

async function openKdbxFromConfig(config: CredConfig["kdbx"]): Promise<KdbxStore | null> {
  if (!config.enabled) return null
  const path = expandHome(config.path)
  const password = resolveSecretSpec(config.password)
  const keyFile = config.keyFile ? expandHome(config.keyFile) : undefined
  if (!password && !keyFile) {
    console.warn("[apex.cred] KDBX habilitado pero sin password/keyFile resolubles; se usa almacén en memoria")
    return null
  }
  try {
    const store = await openKdbxStore({
      path,
      password,
      keyFile,
      createIfMissing: config.createIfMissing,
      dbName: "apex-creds",
      group: config.group,
    })
    console.info(`[apex.cred] KDBX cargado: ${path} (${store.entries().length} entradas)`)
    return store
  } catch (error) {
    console.warn(`[apex.cred] No se pudo abrir KDBX ${path}: ${String(error)}`)
    return null
  }
}

/**
 * El KDBX de este proyecto tal como lo abre el plugin, para el daemon: sus tools MCP cred_*
 * (formularios) escriben en el mismo fichero. Null sin KDBX o sin clave resoluble.
 */
export function credTargetFromConfig(config: CredConfig & { enabled?: boolean }): CredTarget | null {
  if (config.enabled === false || !config.kdbx?.enabled) return null
  const password = resolveSecretSpec(config.kdbx.password)
  const keyFile = config.kdbx.keyFile ? expandHome(config.kdbx.keyFile) : undefined
  if (!password && !keyFile) return null
  return {
    path: expandHome(config.kdbx.path),
    ...(password ? { password } : {}),
    ...(keyFile ? { keyFile } : {}),
    group: config.kdbx.group,
    createIfMissing: config.kdbx.createIfMissing,
    minLength: config.minLength ?? 6,
  }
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
 * Vuelca el KDBX al índice en memoria. Todo secreto del fichero tiene que
 * acabar en el índice (es lo que se redacta), así que dos entradas con el mismo
 * título, o sin título, NO se pisan: reciben un nombre único.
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

async function persistEntryToKdbx(kdbx: KdbxStore, entry: CredEntry): Promise<void> {
  kdbx.set({
    name: entry.name,
    username: entry.username ?? "",
    password: entry.password ?? entry.value ?? "",
    url: entry.url ?? "",
    notes: entry.notes ?? "",
    fields: { ...(entry.fields ?? {}) },
    protectedFields: [...(entry.protectedFields ?? [])],
    kind: entry.kind ?? inferKind(entry),
  })
  await kdbx.save()
}

async function removeEntryFromKdbx(kdbx: KdbxStore, name: string): Promise<boolean> {
  const removed = kdbx.remove(name)
  if (removed) await kdbx.save()
  return removed
}

// ---------------------------------------------------------------------------
// Handles/canales temporales para el agente (sin exponer secretos)
// ---------------------------------------------------------------------------

interface CredHandle {
  id: string
  credentialName: string
  kind: string
  createdAt: number
  lastUsedAt: number
  uses: number
}

const MAX_HANDLES = 16
const HANDLE_TOOL_PREFIX = "apex_cred_use_"

function makeHandleId(): string {
  return randomBytes(4).toString("hex")
}

function safeUrlForMeta(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}${u.pathname}`
  } catch {
    return url.replace(/:\/\/[^@/\s]*@/, "://***@")
  }
}

// ---------------------------------------------------------------------------
// Registro
// ---------------------------------------------------------------------------

export function register(
  ctx: Plugin.Context,
  config: CredConfig & { enabled?: boolean },
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    if (!config.enabled) return

    const key = resolveKey("").key
    const store: CredStore = createCredStore({ key, minLength: config.minLength })
    let kdbx: KdbxStore | null = null
    let watcher: FSWatcher | null = null

    // Cargar backing store
    if (config.kdbx?.enabled) {
      kdbx = yield* Effect.promise(() => openKdbxFromConfig(config.kdbx))
      if (kdbx) {
        syncKdbxToStore(kdbx, store)
        // Migración suave: si KDBX está vacío y hay secretos en ctx.storage, importarlos.
        if (kdbx.entries().length === 0) {
          const persisted = yield* ctx.storage.get(STORAGE_KEY)
          if (persisted && typeof persisted === "object") {
            const legacy = createCredStore({ key, minLength: config.minLength })
            legacy.load(persisted as Record<string, string>)
            const toMigrate = legacy.entries()
            if (toMigrate.length > 0) {
              for (const entry of toMigrate) {
                try {
                  store.setEntry(entry)
                  yield* Effect.promise(() => persistEntryToKdbx(kdbx!, entry)).pipe(Effect.catch(() => Effect.void))
                } catch {}
              }
              console.info(`[apex.cred] migradas ${toMigrate.length} credencial(es) de ctx.storage a KDBX`)
            }
          }
        }
        if (config.kdbx.watch) {
          const kdbxPath = expandHome(config.kdbx.path)
          try {
            let timer: ReturnType<typeof setTimeout> | null = null
            const file = basename(kdbxPath)
            // Se vigila el DIRECTORIO: KeePassXC (y apex) guardan escribiendo un
            // temporal y renombrando, y un watcher sobre el fichero se queda
            // mirando el inodo viejo tras el primer guardado.
            watcher = fsWatch(dirname(kdbxPath), (_event, changed) => {
              if (changed && String(changed) !== file) return
              if (timer) clearTimeout(timer)
              timer = setTimeout(() => {
                void (async () => {
                  try {
                    if (!kdbx) return
                    await kdbx.reload()
                    if (kdbx) syncKdbxToStore(kdbx, store)
                  } catch (error) {
                    // Guardado a medias o contraseña cambiada: se conserva el último índice válido.
                    console.warn(`[apex.cred] KDBX reload failed, keeping the last good index: ${String(error)}`)
                  }
                })()
              }, 400)
            })
            watcher.on("error", (error) => console.warn(`[apex.cred] KDBX watcher error: ${String(error)}`))
          } catch (error) {
            console.warn(`[apex.cred] no se pudo vigilar KDBX: ${String(error)}`)
          }
        }
      }
    }

    // Fallback: ctx.storage cuando no hay KDBX
    if (!kdbx) {
      const persisted = yield* ctx.storage.get(STORAGE_KEY)
      if (persisted && typeof persisted === "object") {
        store.load(persisted as Record<string, string>)
      }
    }

    setActiveCredStore(store)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (watcher) try { watcher.close() } catch {}
        watcher = null
        if (getActiveCredStore() === store) setActiveCredStore(null)
        kdbx?.close()
        kdbx = null
      }),
    )

    const persist = (): Effect.Effect<void> =>
      kdbx
        ? Effect.void // KDBX se guarda por operación
        : ctx.storage.set(STORAGE_KEY, store.serialize())

    const pending = new Map<string, { name: string; value: string }>()
    const handles = new Map<string, CredHandle>()

    // Respuestas de /cred (manual, listados, avisos): fuera de toda petición al
    // modelo salvo la del turno que las muestra — también de la compactación,
    // para que el resumen no las arrastre al contexto.
    for (const hookName of ["context", "compaction", "generate"] as const) {
      yield* ctx.session.hook(hookName, (event) =>
        Effect.suspend(() => {
          const e = event as unknown as { messages?: Array<RequestMessageLike> }
          if (!Array.isArray(e.messages)) return Effect.void
          const kept = dropUiOnlyMessages(e.messages, { keepTrailing: hookName === "context" })
          const dropped = e.messages.length - kept.length
          e.messages = kept
          // Effect.log (no console.*): es lo único que llega al log del servidor.
          return dropped > 0
            ? Effect.logDebug(`[apex.cred] ${hookName}: ${dropped} respuesta(s) de /cred fuera de la petición`)
            : Effect.void
        }),
      )
    }

    /**
     * `/cred add|edit` por formulario: ejecuta la tool MCP `apex_cred_*` del daemon desde aquí,
     * sin modelo (no queda en el historial de la sesión). El daemon pide los datos por
     * elicitation y escribe el .kdbx; aquí solo llega el resumen público. Luego se recarga el
     * fichero para redactar el secreto nuevo ya, sin esperar al watcher.
     */
    const viaForm = (sessionID: string, tool: "cred_add" | "cred_edit", args: Record<string, unknown>) =>
      Effect.gen(function* () {
        if (!kdbx) {
          yield* notify(ctx, sessionID, "apex cred: el formulario necesita cred.kdbx.enabled=true (el daemon escribe en ese .kdbx). Sin KDBX usa /cred set.")
          return
        }
        const file = kdbx
        const message = yield* Effect.promise(async () => {
          const tools = await Effect.runPromise(ctx.tool.list())
          const found = tools.find((candidate) => candidate.id === `${MCP_SERVER}_${tool}`)
          if (!found)
            return `la herramienta ${MCP_SERVER}_${tool} no está disponible: hace falta el servidor MCP "${MCP_SERVER}" (modules.events y modules.automations) conectado en OpenCode`
          const session = await Effect.runPromise(ctx.session.get({ sessionID: sessionID as never })).catch(() => undefined)
          const agent = (session as { agent?: string } | undefined)?.agent ?? "build"
          const context: Parameters<(typeof found)["execute"]>[1] = {
            sessionID: sessionID as never,
            agent: agent as never,
            messageID: `msg_apexcred${Date.now().toString(36)}` as never,
            id: `apex_cred_form_${Date.now().toString(36)}` as never,
            progress: () => Effect.void,
            tool: { call: () => Effect.fail(new Tool.Error({ message: "nested tool calls are not available here" })) },
          }
          try {
            // El usuario rellena el formulario dentro de esta llamada: margen amplio.
            const result = await Effect.runPromise(found.execute(args, context), { signal: AbortSignal.timeout(FORM_TIMEOUT_MS) })
            await file.reload().then(() => syncKdbxToStore(file, store)).catch(() => undefined)
            return contentText(result.content) ?? JSON.stringify(result.output)
          } catch (error) {
            return `el formulario no se completó (${String((error as { message?: unknown })?.message ?? error)})`
          }
        })
        yield* notify(ctx, sessionID, `apex cred: ${message}`)
      })

    // ---------------------------------------------------------------------
    // /cred command
    // ---------------------------------------------------------------------
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "cred",
        description:
          "Credenciales locales redactadas del contexto del modelo (set, list, get, rm, kdbx, learn). " +
          "`/cred help` muestra el manual.",
        execute: (input) =>
          Effect.gen(function* () {
            const text = String(input.prompt.text ?? "").trim()
            const [sub, ...restParts] = text.split(/\s+/)
            const rest = text.slice(sub?.length ?? 0).trim()

            if (!sub || sub === "help" || sub === "--help" || sub === "-h" || sub === "ayuda") {
              yield* notify(ctx, input.sessionID, CRED_HELP)
              return
            }

            if (sub === "list") {
              const names = store.list()
              if (names.length === 0) {
                yield* notify(ctx, input.sessionID, "apex cred: no hay secretos guardados")
                return
              }
              const lines = names.map((n) => {
                const e = store.get(n)
                if (!e) return n
                const kind = e.kind ?? inferKind(e)
                const host = safeUrlForMeta(e.url)
                return `${n}${kind ? ` [${kind}]` : ""}${host ? ` ${host}` : ""}${e.username ? ` user=${e.username}` : ""}`
              })
              yield* notify(ctx, input.sessionID, `apex cred: ${names.length} entrada(s)\n${lines.join("\n")}`)
              return
            }

            if (sub === "get" || sub === "show" || sub === "describe") {
              const name = restParts[0]
              if (!name) { yield* notify(ctx, input.sessionID, "apex cred: uso: /cred get <nombre>"); return }
              const entry = store.get(name)
              if (!entry) { yield* notify(ctx, input.sessionID, `apex cred: "${name}" no existe`); return }
              yield* notify(ctx, input.sessionID, `apex cred: ${JSON.stringify(publicEntry(entry), null, 2)}`)
              return
            }

            if (sub === "rm" || sub === "remove" || sub === "del") {
              const name = restParts[0]
              if (!name) { yield* notify(ctx, input.sessionID, "apex cred: uso: /cred rm <nombre>"); return }
              let removed = store.remove(name)
              if (removed) {
                if (kdbx) {
                  // El fichero manda: si allí no se pudo borrar (título duplicado o
                  // fallo al guardar), se resincroniza para no dejar de redactar.
                  const inFile = yield* Effect.promise(() => removeEntryFromKdbx(kdbx!, name).catch(() => false))
                  if (!inFile) {
                    syncKdbxToStore(kdbx, store)
                    removed = !store.has(name)
                  }
                } else yield* persist()
              }
              yield* notify(ctx, input.sessionID, removed ? `apex cred: "${name}" eliminado` : `apex cred: "${name}" no existía`)
              return
            }

            // Por formulario: el secreto va del formulario al daemon y al .kdbx, nunca al chat.
            if (sub === "edit") {
              const name = restParts[0]
              if (!name) { yield* notify(ctx, input.sessionID, "apex cred: uso: /cred edit <nombre>"); return }
              yield* viaForm(input.sessionID, "cred_edit", { name })
              return
            }
            if ((sub === "set" || sub === "add" || sub === "new") && isBareName(rest)) {
              yield* viaForm(input.sessionID, "cred_add", rest ? { name: rest } : {})
              return
            }

            if (sub === "set" || sub === "add") {
              const parsed = parseSetArgs(rest)
              if (!parsed) {
                yield* notify(ctx, input.sessionID, "apex cred: uso: /cred set <nombre>=<valor>|<uri> [--from-env VAR] [--from-file RUTA] [--username U] [--password P] [--url URL] [--kind K] [--secret.FIELD V]")
                return
              }

              let value = parsed.value
              if (parsed.fromEnv) value = process.env[parsed.fromEnv]
              if (parsed.fromFile) {
                try { value = readFileSync(expandHome(parsed.fromFile), "utf8").trim() }
                catch (error) { yield* notify(ctx, input.sessionID, `apex cred: no se pudo leer fichero (${String(error)})`); return }
              }

              const entry = entryFromSet(parsed.name, value, {
                uri: parsed.uri,
                username: typeof parsed.flags.username === "string" ? parsed.flags.username : undefined,
                password: typeof parsed.flags.password === "string" ? parsed.flags.password : undefined,
                url: typeof parsed.flags.url === "string" ? parsed.flags.url : undefined,
                kind: typeof parsed.flags.kind === "string" ? parsed.flags.kind : undefined,
                notes: typeof parsed.flags.notes === "string" ? parsed.flags.notes : undefined,
                fields: parsed.fields,
                secretFields: parsed.secretFields,
              })

              const secrets = secretValuesOf(entry)
              if (secrets.length === 0) {
                yield* notify(ctx, input.sessionID, `apex cred: "${parsed.name}" no tiene ningún valor secreto`)
                return
              }
              try {
                store.setEntry(entry)
              } catch (error) {
                yield* notify(ctx, input.sessionID, `apex cred: ${(error as Error).message}`)
                return
              }
              if (kdbx) {
                const saveError = yield* Effect.promise(() =>
                  persistEntryToKdbx(kdbx!, entry).then(() => null, (e) => String((e as Error)?.message ?? e)),
                )
                if (saveError) {
                  yield* notify(ctx, input.sessionID, `apex cred: "${entry.name}" is redacted for this session but could NOT be saved to the KDBX file (${saveError})`)
                  return
                }
              } else {
                yield* persist()
              }
              yield* notify(ctx, input.sessionID, `apex cred: "${entry.name}" guardado (${entry.kind ?? inferKind(entry)}) y redactado desde ahora`)
              return
            }

            if (sub === "kdbx") {
              const action = restParts[0]
              if (action === "status") {
                if (!kdbx) { yield* notify(ctx, input.sessionID, "apex cred: KDBX no habilitado"); return }
                yield* notify(ctx, input.sessionID, `apex cred: KDBX activo en ${kdbx.path} (${kdbx.entries().length} entradas)`)
                return
              }
              if (action === "reload") {
                if (!kdbx) { yield* notify(ctx, input.sessionID, "apex cred: KDBX no habilitado"); return }
                yield* Effect.promise(() => kdbx!.reload()).pipe(
                  Effect.tap(() => Effect.sync(() => syncKdbxToStore(kdbx!, store))),
                  Effect.tap(() => notify(ctx, input.sessionID, `apex cred: KDBX recargado (${kdbx!.entries().length} entradas)`)),
                  Effect.catch((e) => notify(ctx, input.sessionID, `apex cred: recarga KDBX falló (${String(e)})`)),
                )
                return
              }
              if (action === "save") {
                if (!kdbx) { yield* notify(ctx, input.sessionID, "apex cred: KDBX no habilitado"); return }
                yield* Effect.promise(() => kdbx!.save()).pipe(
                  Effect.tap(() => notify(ctx, input.sessionID, `apex cred: KDBX guardado en ${kdbx!.path}`)),
                  Effect.catch((e) => notify(ctx, input.sessionID, `apex cred: guardado KDBX falló (${String(e)})`)),
                )
                return
              }
              yield* notify(ctx, input.sessionID, "apex cred: uso: /cred kdbx status|reload|save")
              return
            }

            if (sub === "learn") {
              if (!config.llm.enabled) {
                yield* notify(ctx, input.sessionID, "apex cred: /cred learn necesita cred.llm.enabled=true y modelo local. Usa /cred set.")
                return
              }
              const guess = yield* Effect.promise(() => learnWithLocalModel(config.llm, rest))
              if (!guess) { yield* notify(ctx, input.sessionID, "apex cred: no se identificó secreto. Usa /cred set."); return }
              pending.set(input.sessionID, guess)
              yield* notify(ctx, input.sessionID, `apex cred: detecté "${guess.name}" (${guess.value.length} caracteres). /cred confirm | /cred discard`)
              return
            }

            if (sub === "confirm") {
              const guess = pending.get(input.sessionID)
              if (!guess) { yield* notify(ctx, input.sessionID, "apex cred: no hay candidato pendiente"); return }
              pending.delete(input.sessionID)
              try { store.set(guess.name, guess.value) }
              catch (error) { yield* notify(ctx, input.sessionID, `apex cred: ${(error as Error).message}`); return }
              if (kdbx) {
                const entry = store.get(guess.name)
                if (entry) yield* Effect.promise(() => persistEntryToKdbx(kdbx!, entry)).pipe(Effect.catch(() => Effect.void))
              } else {
                yield* persist()
              }
              yield* notify(ctx, input.sessionID, `apex cred: "${guess.name}" guardado y redactado desde ahora`)
              return
            }

            if (sub === "discard") {
              const had = pending.delete(input.sessionID)
              yield* notify(ctx, input.sessionID, had ? "apex cred: candidato descartado" : "apex cred: no había nada pendiente")
              return
            }

            yield* notify(ctx, input.sessionID, `apex cred: subcomando desconocido "${sub}".\n\n${CRED_HELP}`)
          }),
      })
    })

    // ---------------------------------------------------------------------
    // Herramienta del agente: apex_cred (+ herramientas efímeras por canal)
    // ---------------------------------------------------------------------
    // Cada canal abierto publica su propia herramienta `apex_cred_use_<id>`:
    // el transform se vuelve a ejecutar con `ctx.tool.reload()` al abrir/cerrar.
    // `apex_cred action=use` hace lo mismo sin depender de que el host haya
    // refrescado ya la lista de herramientas del turno en curso.
    const reloadTools = (): Promise<void> =>
      Effect.runPromise(ctx.tool.reload().pipe(Effect.catch(() => Effect.void))).catch(() => undefined)

    const useHandle = async (
      id: string,
      action: string,
      params: Record<string, unknown>,
    ): Promise<{ ok: boolean; output: unknown }> => {
      const handle = handles.get(id)
      if (!handle) return { ok: false, output: "channel closed or unknown: open it again with apex_cred action=open" }
      const entry = store.get(handle.credentialName)
      if (!entry) {
        handles.delete(id)
        await reloadTools()
        return { ok: false, output: `credential "${handle.credentialName}" no longer exists; channel closed` }
      }
      if (action === "describe") return { ok: true, output: { ...publicEntry(entry), channel: handle.kind } }
      handle.lastUsedAt = Date.now()
      handle.uses += 1
      try {
        const result = await runChannelAction(handle.kind, entry, action, params)
        return { ok: result.ok, output: scrubSecrets(result.output, store, result.injected) }
      } catch (error) {
        return { ok: false, output: scrubSecrets(`channel error: ${String((error as Error)?.message ?? error)}`, store) }
      }
    }

    const useParams = {
      type: "object",
      description:
        "ssh exec: { command, stdin?, timeoutMs? }. http request: { method?, path? (or url on the same origin), headers?, body?, timeoutMs? }.",
      additionalProperties: true,
    } as const
    const useOutput = {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        output: { description: "Result with every known secret removed" },
      },
      required: ["ok"],
      additionalProperties: true,
    } as const

    const handleTool = (handle: CredHandle) => ({
      name: `${HANDLE_TOOL_PREFIX}${handle.id}`,
      description:
        `Temporary channel to the resource of credential "${handle.credentialName}" (${handle.kind}). apex injects the ` +
        `secret; you never see it. ` +
        (handle.kind === "ssh"
          ? `action="exec" runs params.command on the credential's host.`
          : `action="request" sends an HTTP request to the credential's own origin (params.path).`) +
        ` action="describe" returns public metadata. Close with apex_cred action=close handle=${handle.id}.`,
      input: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["describe", "exec", "request"] },
          params: useParams,
        },
        required: ["action"],
        additionalProperties: false,
      },
      output: useOutput,
      execute: (rawInput: unknown) =>
        Effect.promise(async () => {
          const input = (rawInput ?? {}) as { action?: string; params?: Record<string, unknown> }
          return { output: await useHandle(handle.id, String(input.action ?? ""), input.params ?? {}) }
        }),
    })

    yield* Effect.addFinalizer(() => Effect.sync(() => handles.clear()))

    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "apex_cred",
        description:
          "Use stored credentials without ever seeing the secret. list/get return public metadata only (name, kind, " +
          "host, username). open creates a temporary channel bound to the credential's own host and returns a handle " +
          "plus a dedicated tool apex_cred_use_<handle>; reuse it as many times as needed. use runs an action on an " +
          "open channel (same as calling its dedicated tool). close ends it; handles lists open channels.",
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["list", "get", "open", "use", "close", "handles"] },
            name: { type: "string", description: "Credential name (get, open)" },
            handle: { type: "string", description: "Channel handle (use, close)" },
            mode: {
              type: "string",
              enum: ["auto", "ssh", "http-bearer", "http-basic", "api-key"],
              description: "open: how to present the secret. auto (default) follows the credential's kind/URL",
            },
            do: { type: "string", enum: ["describe", "exec", "request"], description: "use: channel action" },
            params: useParams,
          },
          required: ["action"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            result: { description: "Public metadata, channel info or the scrubbed result" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        execute: (rawInput: unknown) =>
          Effect.promise(async () => {
            const input = (rawInput ?? {}) as {
              action?: string; name?: string; handle?: string; mode?: string; do?: string; params?: Record<string, unknown>
            }
            const reply = (ok: boolean, result: unknown) => ({ output: { ok, result } })

            switch (input.action) {
              case "list":
                return reply(true, store.entries().map((e) => publicEntry(e)))

              case "get": {
                if (!input.name) return reply(false, "missing name")
                const entry = store.get(input.name)
                return entry ? reply(true, publicEntry(entry)) : reply(false, "credential not found")
              }

              case "handles":
                return reply(
                  true,
                  [...handles.values()].map((h) => ({
                    handle: h.id, tool: `${HANDLE_TOOL_PREFIX}${h.id}`, credential: h.credentialName, kind: h.kind, uses: h.uses,
                  })),
                )

              case "open": {
                if (!input.name) return reply(false, "missing name")
                const entry = store.get(input.name)
                if (!entry) return reply(false, "credential not found")
                const kind = channelKind(entry, input.mode)
                if (!isSupportedChannel(kind)) {
                  return reply(
                    false,
                    `no channel for kind "${kind}". Supported: ssh (URL ssh://host[:port]) and http(s) with mode ` +
                      `http-bearer | http-basic | api-key. Ask the user to add a URL to the credential.`,
                  )
                }
                if (!entry.url) return reply(false, "credential has no URL, so there is no host to bind the channel to")
                // Reutiliza el canal ya abierto para la misma credencial y modo.
                const existing = [...handles.values()].find((h) => h.credentialName === entry.name && h.kind === kind)
                const handle: CredHandle = existing ?? {
                  id: makeHandleId(), credentialName: entry.name, kind, createdAt: Date.now(), lastUsedAt: Date.now(), uses: 0,
                }
                if (!existing) {
                  if (handles.size >= MAX_HANDLES) return reply(false, `too many open channels (${MAX_HANDLES}): close one first`)
                  handles.set(handle.id, handle)
                  await reloadTools()
                }
                return reply(true, {
                  handle: handle.id,
                  tool: `${HANDLE_TOOL_PREFIX}${handle.id}`,
                  credential: entry.name,
                  kind,
                  target: safeUrlForMeta(entry.url),
                  usage: channelUsage(kind),
                  fallback: `apex_cred { action: "use", handle: "${handle.id}", do, params } works too`,
                })
              }

              case "use": {
                if (!input.handle) return reply(false, "missing handle")
                const r = await useHandle(input.handle, String(input.do ?? ""), input.params ?? {})
                return reply(r.ok, r.output)
              }

              case "close": {
                if (!input.handle) return reply(false, "missing handle")
                const existed = handles.delete(input.handle)
                if (existed) await reloadTools()
                return reply(existed, existed ? "closed" : "handle not found")
              }

              default:
                return reply(false, `unknown action: ${String(input.action)}`)
            }
          }),
      })

      for (const handle of handles.values()) editor.add(handleTool(handle) as never)
    })
  })
}
