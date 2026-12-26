/**
 * Apex Cred — almacén de secretos declarados explícitamente por el usuario.
 *
 * Diferencia con `core/redact.ts`: ese motor detecta POR FORMA (regex con
 * prefijo conocido: `ghp_…`, `AKIA…`); este almacén conoce el LITERAL exacto
 * porque está guardado en el .kdbx del usuario (cred.ts). Recall 100%, cero falsos
 * positivos — no hay heurística ni modelo en el camino caliente.
 *
 * Cada entrada se expone a `core/redact.ts` como `PatternDefinition`(s) vía
 * `patterns()` — un GETTER que `createRedactEngine` llama en cada `redactText`,
 * así que una alta nueva se aplica sin recompilar el motor ni reiniciar el plugin.
 *
 * Variantes cubiertas además del literal (las codificadas, solo si tienen al menos
 * 4 caracteres): URL-encoded, base64 (con y sin relleno), base64url (con y sin relleno),
 * hex (minúsculas y mayúsculas) y JSON-escaped.
 *
 * Reglas de vida (M5):
 * - Los secretos más cortos que `minLength` no se indexan del fichero; un valor que
 *   el usuario revela (reveal) se registra SIEMPRE, sea cual sea su longitud.
 * - Un valor que se quita o se reemplaza (remove, edit) queda redactado durante toda
 *   la vida del proceso.
 *
 * Persistencia (solo para el modo sin KDBX): `ctx.storage["apex:cred"]`, cada valor
 * cifrado con la misma clave de apex (`core/crypto.ts`).
 */

import { decryptSecret, encryptMarkerPayload, encryptSecret, escapeRegExp } from "./crypto.js"
import { homedir, hostname, userInfo } from "node:os"
import type { PatternDefinition } from "./patterns.js"
import { looksHighEntropy } from "./redact.js"
import { pluginLog } from "./plugin-log.js"

export interface CredEntry {
  name: string
  /** Secreto genérico/legacy (equivale a password si no hay password). */
  value?: string
  username?: string
  password?: string
  url?: string
  notes?: string
  kind?: string
  /** Campos personalizados. */
  fields?: Record<string, string>
  /** Nombres de campos personalizados que son secretos. */
  protectedFields?: string[]
  /** UUID de la entrada KDBX, si viene del fichero. */
  uuid?: string
}

export interface CredStore {
  /** Guarda o sobreescribe. Lanza si ningún valor secreto cumple `minLength`. */
  readonly set: (name: string, value: string) => void
  /** Guarda entrada rica. */
  readonly setEntry: (entry: CredEntry) => void
  readonly get: (name: string) => CredEntry | undefined
  readonly remove: (name: string) => boolean
  readonly has: (name: string) => boolean
  readonly list: () => string[]
  readonly entries: () => CredEntry[]
  /** Registra un valor para redactarlo, sea cual sea su longitud (reveal). */
  readonly register: (value: string) => void
  /** Patrones vivos para `RedactEngineOptions.patterns` (llamar perezosamente): los de este almacén y los del proceso. */
  readonly patterns: () => PatternDefinition[]
  /** Solo los literales de este almacén (activeCredPatterns suma los del proceso una sola vez). */
  readonly entryPatterns: () => PatternDefinition[]
  /** Retira todos los valores de este almacén: siguen redactados toda la vida del proceso. */
  readonly retireAll: () => void
  /** Payload cifrado por nombre, listo para `ctx.storage.set("apex:cred", …)`. */
  readonly serialize: () => Record<string, string>
  /** Carga un payload cifrado previamente persistido (ignora entradas no descifrables). */
  readonly load: (serialized: Record<string, string>) => void
}

/** Un valor secreto de una entrada y el campo del que sale (`password`, `value` o el nombre del campo protegido). */
export function secretFieldsOf(entry: CredEntry): Array<{ field: string; value: string }> {
  const out: Array<{ field: string; value: string }> = []
  const seen = new Set<string>()
  const push = (field: string, v?: string) => {
    if (v && typeof v === "string" && !seen.has(v)) {
      seen.add(v)
      out.push({ field, value: v })
    }
  }
  push("password", entry.password)
  push("value", entry.value)
  for (const [k, v] of Object.entries(entry.fields ?? {})) {
    if ((entry.protectedFields ?? []).includes(k)) push(k, v)
  }
  // Si no hay protectedFields explícito pero hay fields, no asumir — solo los marcados.
  return out
}

/** Valores secretos de una entrada que deben redactarse. */
export function secretValuesOf(entry: CredEntry): string[] {
  return secretFieldsOf(entry).map((f) => f.value)
}

// ---------------------------------------------------------------------------
// Valores que no son secretos aunque estén en un campo protegido
// ---------------------------------------------------------------------------

/**
 * Names of this machine and project: the OS user, the host, and every segment of the home and project directories.
 * A protected field that holds one of them (the real case: a .kdbx entry whose protected "user" field equals the OS
 * username) is not a secret: masking it turned `/home/<user>/x` into `/home/[SECRET:…]/x` in everything the model
 * saw, and a tool given the miscopied marker got a broken path. The value stays usable as a credential; only its
 * masking is skipped.
 */
const projectNames = new Set<string>()

/** Registers a project directory: its segments count as machine names (cred.ts register). */
export function addProjectDirectory(directory: string): void {
  for (const segment of pathSegments(directory)) projectNames.add(segment.toLowerCase())
}

function pathSegments(path: string): string[] {
  return path.split(/[\\/]+/).filter((segment) => segment.length > 0)
}

/** The OS user, the host and the home directory's segments: read once (the getter runs on every redaction call). */
let staticNames: Set<string> | undefined
function machineNames(): Set<string> {
  if (staticNames) return staticNames
  const names = new Set<string>()
  const add = (value: string | undefined) => {
    if (value) names.add(value.toLowerCase())
  }
  try {
    add(userInfo().username)
  } catch {
    // sin entrada de usuario en el sistema (contenedor raro): se sigue con el resto
  }
  try {
    add(hostname())
  } catch {
    // idem
  }
  try {
    for (const segment of pathSegments(homedir())) add(segment)
  } catch {
    // idem
  }
  return (staticNames = names)
}

/** Why a value must not be masked (it names this machine or project), or undefined when it may be a secret. */
export function notSecretReason(value: string): string | undefined {
  const lower = value.toLowerCase()
  return machineNames().has(lower) || projectNames.has(lower) ? "equals the OS username, the hostname or a home/project path segment" : undefined
}

/**
 * Words that ship as a default password or name a product. As a password they protect nothing, and masking them everywhere broke
 * ordinary text (the real case: a pgAdmin entry whose password is `postgres` turned "010_postgres" into "010_[SECRET:…]").
 */
const COMMON_WORDS: ReadonlySet<string> = new Set(
  (
    "postgres postgresql pgadmin mysql mariadb mongodb mongo redis rabbitmq memcached elastic elasticsearch kibana grafana prometheus " +
    "influxdb clickhouse minio nginx apache traefik caddy docker portainer easypanel jenkins gitlab gitea keycloak wordpress nextcloud " +
    "ubuntu debian alpine centos fedora raspberry oracle sqlserver tomcat manager webmaster support operator superuser superadmin admin " +
    "administrator administrador usuario user users guest invitado public private default example ejemplo localhost server servidor " +
    "service servicio database password passwd contrasena contraseña changeme changeit letmein welcome bienvenido secret secreto " +
    "testing tester prueba pruebas master production produccion development staging system sistema access login qwerty dragon monkey " +
    "football friend friends iloveyou sunshine princess hello123 admin123 password1 password123 test1234 root1234 qwerty123 123456 1234567 12345678 " +
    "123456789 1234567890 111111 000000 654321 abc123"
  ).split(" "),
)

/** Values found equal to their own entry's user name, which is not secret: the user name would be masked everywhere. */
const sameAsUser = new Set<string>()

/** A value that is also ordinary text: masked only where a password goes (see `patternFor`). */
export function isCommonValue(value: string): boolean {
  return COMMON_WORDS.has(value.toLowerCase()) || sameAsUser.has(value)
}

/** entry+field already warned about: once per process, never the value. */
const warnedNotSecret = new Set<string>()

function warnNotSecret(entryName: string, field: string, reason: string): void {
  const id = `${entryName}\u0000${field}`
  if (warnedNotSecret.has(id)) return
  warnedNotSecret.add(id)
  pluginLog("warn", `[apex.cred] entry "${entryName}", field "${field}": ${reason}; not masked (it would break paths). It still works as a credential.`)
}

function warnCommon(entryName: string, field: string): void {
  const id = `${entryName}\u0000${field}`
  if (warnedNotSecret.has(id)) return
  warnedNotSecret.add(id)
  pluginLog("warn", `[apex.cred] entry "${entryName}", field "${field}" holds a default password or its own user name: masked only where a password goes, not in ordinary text. Change it for a strong one.`)
}

/** Metadatos públicos (seguros para el agente/modelo). */
export function publicEntry(entry: CredEntry): Record<string, unknown> {
  const out: Record<string, unknown> = { name: entry.name }
  if (entry.kind) out.kind = entry.kind
  if (entry.username) out.username = entry.username
  out.hasPassword = !!(entry.password || entry.value)
  if (entry.url) {
    try {
      const u = new URL(entry.url)
      // Sin query: ahí suelen viajar tokens (?api_key=…).
      out.url = `${u.protocol}//${u.host}${u.pathname}`
      out.host = u.hostname
      out.protocol = u.protocol.replace(/:$/, "")
      if (u.port) out.port = Number(u.port)
    } catch {
      out.url = entry.url.replace(/:\/\/[^@/\s]*@/, "://***@").replace(/[?#].*$/, "")
    }
  }
  const publicFields = Object.keys(entry.fields ?? {}).filter((k) => !(entry.protectedFields ?? []).includes(k))
  if (publicFields.length > 0) out.publicFields = publicFields
  const secretFields = (entry.protectedFields ?? []).filter((k) => entry.fields?.[k])
  if (secretFields.length > 0) out.secretFields = secretFields
  return out
}

/** Longitud mínima de una forma codificada: más corta, coincide con texto normal. */
const ENCODED_FLOOR = 4

/** Variantes del literal que también deben redactarse. El literal siempre; las codificadas, desde 4 caracteres. */
export function variantsOf(value: string): string[] {
  const variants = new Set<string>([value])
  const bytes = Buffer.from(value, "utf8")
  const encoded: string[] = []
  try {
    encoded.push(encodeURIComponent(value))
  } catch {
    // valor no codificable como URI (raro) → se ignora la variante
  }
  const base64 = bytes.toString("base64")
  const base64url = base64.replace(/\+/g, "-").replace(/\//g, "_")
  encoded.push(base64, base64.replace(/=+$/, ""), base64url, base64url.replace(/=+$/, ""))
  const hex = bytes.toString("hex")
  encoded.push(hex, hex.toUpperCase())
  // JSON.stringify añade comillas envolventes; solo interesa el cuerpo escapado.
  encoded.push(JSON.stringify(value).slice(1, -1))
  for (const form of encoded) if (form.length >= ENCODED_FLOOR) variants.add(form)
  return [...variants].filter((v) => v.length > 0)
}

// ---------------------------------------------------------------------------
// Marcadores: la forma en que el modelo ve un secreto revelado.
// ---------------------------------------------------------------------------

export interface CredMarkerSource {
  readonly key: Buffer
  readonly prefix: string
  readonly suffix: string
}

let markerSource: CredMarkerSource | null = null

/** Redactor de apex (el motor de redact.ts): lo usan las herramientas antes de enviar texto a la UI. */
let redactor: ((text: string) => string) | null = null

export function setCredRedactor(fn: ((text: string) => string) | null): void {
  redactor = fn
}

export function getCredRedactor(): ((text: string) => string) | null {
  return redactor
}

/** Lo fija el registro de redact.ts: la misma clave, prefijo y sufijo que el motor. */
export function setCredMarkerSource(source: CredMarkerSource | null): void {
  markerSource = source
}

/**
 * `[SECRET:<label>:<payload>]` tal como lo genera el motor de redacción, para un valor concreto.
 * Lo construye apex (reveal) y registra el valor; el motor lo restaura en los argumentos de las herramientas.
 */
export function markerFor(label: string, value: string): string | null {
  if (!markerSource) return null
  const safe = label.replace(/[^A-Za-z0-9_.-]/g, "-") || "secret"
  return `${markerSource.prefix}${safe}:${encryptMarkerPayload(value, markerSource.key)}${markerSource.suffix}`
}

/**
 * Almacenes vivos del PROCESO: uno por ubicación con cred.kdbx. Sus literales redactan a la vez; cerrar
 * una ubicación no apaga la redacción de las demás (H2). `redact.ts` los recoge con `activeCredPatterns()`.
 */
const liveStores = new Set<CredStore>()
let lastStore: CredStore | null = null
/** Valores revelados y valores retirados: duran toda la vida del proceso, sea cual sea su almacén (B5, M5). */
const processRevealed = new Set<string>()
const processRetired = new Set<string>()

/**
 * Makes `value` a known secret of this process, whatever its length (2.4.14: a value apex injects into a command's
 * environment). It then redacts like a revealed value: every variant, for the life of the process.
 */
export function registerKnownSecret(value: string): void {
  if (value.length > 0) processRevealed.add(value)
}

export function addActiveCredStore(store: CredStore): void {
  liveStores.add(store)
  lastStore = store
}

/** Cierra un almacén: sus valores siguen redactados toda la vida del proceso (el fichero los conserva). */
export function removeActiveCredStore(store: CredStore): void {
  if (!liveStores.delete(store)) return
  store.retireAll()
  if (lastStore === store) lastStore = [...liveStores].at(-1) ?? null
}

/** El almacén añadido más reciente y aún vivo (compatibilidad y pruebas). */
export function getActiveCredStore(): CredStore | null {
  return lastStore
}

/** Patrones de redacción del proceso: los literales de cada almacén vivo más los valores revelados y retirados. */
export function activeCredPatterns(): PatternDefinition[] {
  return [...liveStores].flatMap((store) => store.entryPatterns()).concat(processValuePatterns())
}

/**
 * Where a password goes: after `password=`, `"pass": "`, `--password `, `PGPASSWORD=`, `IDENTIFIED BY '`; or between `user:` and `@host`
 * in a URL. `-p` glued to the value is the mysql form.
 */
const BEFORE_PASSWORD =
  "(?:(?:pass(?:word|wd|phrase)?|pwd|contrase(?:ñ|n)a|clave|secret|token|api_?key)[\\w-]*[\"'`]?(?:\\s*(?::=|=>|[:=])\\s*|\\s+)[\"'`]?|identified by\\s+[\"'`]|(?:^|\\s)-p[\"']?|:\\/\\/[^\\s:/@]*:)"

function patternFor(name: string, value: string): PatternDefinition {
  if (isCommonValue(value)) {
    return {
      name,
      regex: new RegExp(`(?<=${BEFORE_PASSWORD})${escapeRegExp(value)}(?![\\w-])`, "gi"),
      confidence: "high" as const,
      source: "apex" as const,
    }
  }
  // A plain word or a short name ("tiburon", "casa12"): masked as a whole word, not in the middle of another one.
  if (/^[\p{L}\p{N}]{1,11}$/u.test(value) && !looksHighEntropy(value)) {
    const encoded = variantsOf(value).filter((v) => v !== value).map(escapeRegExp)
    const whole = `(?:(?<![\\p{L}\\p{N}])|(?<=${BEFORE_PASSWORD}))${escapeRegExp(value)}(?![\\p{L}\\p{N}])`
    return { name, regex: new RegExp([...encoded, whole].join("|"), "gu"), confidence: "high" as const, source: "apex" as const }
  }
  const alternatives = variantsOf(value)
    .map(escapeRegExp)
    .sort((a, b) => b.length - a.length)
    .join("|")
  return { name, regex: new RegExp(alternatives, "g"), confidence: "high" as const, source: "apex" as const }
}

/** Patrones de los valores revelados y de los retirados del proceso. */
export function processValuePatterns(): PatternDefinition[] {
  const patterns: PatternDefinition[] = []
  let n = 0
  for (const value of processRevealed) patterns.push(patternFor(`cred:revealed:${++n}`, value))
  n = 0
  // A retired value that names this machine was never masked (see notSecretReason): leaving it out keeps it that way.
  for (const value of processRetired) if (!notSecretReason(value)) patterns.push(patternFor(`cred:retired:${++n}`, value))
  return patterns
}

export interface CredStoreOptions {
  readonly key: Buffer
  /** Secretos más cortos que esto se rechazan: "123" o "admin" redactarían medio contexto. */
  readonly minLength?: number
}

export function createCredStore(options: CredStoreOptions): CredStore {
  const { key, minLength = 6 } = options
  const entries = new Map<string, CredEntry>()

  const entryPatterns = (): PatternDefinition[] => {
    const patterns: PatternDefinition[] = []
    for (const [name, entry] of entries.entries()) {
      const secrets = secretFieldsOf(entry).filter((f) => f.value.length >= minLength)
      for (let i = 0; i < secrets.length; i++) {
        const reason = notSecretReason(secrets[i]!.value)
        if (reason) {
          warnNotSecret(name, secrets[i]!.field, reason)
          continue
        }
        if (entry.username !== undefined && entry.username === secrets[i]!.value) sameAsUser.add(secrets[i]!.value)
        if (isCommonValue(secrets[i]!.value)) warnCommon(name, secrets[i]!.field)
        patterns.push(patternFor(secrets.length === 1 ? `cred:${name}` : `cred:${name}:${i + 1}`, secrets[i]!.value))
      }
    }
    return patterns
  }

  const normalizeEntry = (entry: CredEntry): CredEntry => {
    const clean: CredEntry = { name: entry.name.trim() }
    if (entry.value !== undefined) clean.value = entry.value
    if (entry.username !== undefined) clean.username = entry.username
    if (entry.password !== undefined) clean.password = entry.password
    if (entry.url !== undefined) clean.url = entry.url
    if (entry.notes !== undefined) clean.notes = entry.notes
    if (entry.kind !== undefined) clean.kind = entry.kind
    if (entry.fields !== undefined) clean.fields = { ...entry.fields }
    if (entry.protectedFields !== undefined) clean.protectedFields = [...entry.protectedFields]
    if (entry.uuid !== undefined) clean.uuid = entry.uuid
    // Compat: si solo viene value, tratarlo como password también para uso en canales
    if (clean.value && !clean.password) clean.password = clean.value
    return clean
  }

  /** Lo que una entrada deja de usar: sus valores pasan a los retirados del proceso (no se olvidan). */
  const retireValues = (values: string[], keep: string[]): void => {
    for (const value of values) if (value && !keep.includes(value)) processRetired.add(value)
  }

  const replaceEntry = (name: string, next: CredEntry): void => {
    const previous = entries.get(name)
    if (previous) retireValues(secretValuesOf(previous), secretValuesOf(next))
    entries.set(name, next)
  }

  return {
    set: (name, value) => {
      if (!name.trim()) throw new Error("apex cred: name must not be empty")
      if (value.length < minLength) {
        throw new Error(
          `apex cred: value too short (${value.length} < ${minLength}); ` +
            `a weak secret would redact ordinary text matches`,
        )
      }
      replaceEntry(name, normalizeEntry({ name, value, password: value, kind: "generic" }))
    },
    setEntry: (entry) => {
      if (!entry.name?.trim()) throw new Error("apex cred: name must not be empty")
      const normalized = normalizeEntry(entry)
      const secrets = secretValuesOf(normalized)
      if (secrets.length === 0) throw new Error("apex cred: entry has no secret value")
      if (secrets.every((v) => v.length < minLength)) {
        throw new Error(
          `apex cred: all secrets too short (< ${minLength}); ` +
            `a weak secret would redact ordinary text matches`,
        )
      }
      replaceEntry(normalized.name, normalized)
    },
    get: (name) => entries.get(name),
    remove: (name) => {
      const previous = entries.get(name)
      if (previous) retireValues(secretValuesOf(previous), [])
      return entries.delete(name)
    },
    has: (name) => entries.has(name),
    list: () => [...entries.keys()].sort(),
    entries: () => [...entries.values()].map((e) => normalizeEntry(e)),
    register: (value) => {
      if (value.length > 0) processRevealed.add(value)
    },
    patterns: () => [...entryPatterns(), ...processValuePatterns()],
    entryPatterns,
    retireAll: () => {
      for (const entry of entries.values()) for (const value of secretValuesOf(entry)) if (value.length >= minLength) processRetired.add(value)
    },
    serialize: () =>
      Object.fromEntries(
        [...entries.entries()].map(([name, entry]) => [name, encryptSecret(JSON.stringify(entry), key)]),
      ),
    load: (serialized) => {
      for (const [name, payload] of Object.entries(serialized)) {
        const decrypted = decryptSecret(payload, key)
        if (decrypted === null) continue
        try {
          const parsed = JSON.parse(decrypted) as unknown
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "name" in (parsed as any)) {
            const entry = parsed as CredEntry
            if (!entry.name) entry.name = name
            entries.set(name, normalizeEntry(entry))
            continue
          }
        } catch {
          // legacy: valor plano cifrado
        }
        // Legacy format: decrypted is the raw secret string
        entries.set(name, normalizeEntry({ name, value: decrypted, password: decrypted, kind: "generic" }))
      }
    },
  }
}
