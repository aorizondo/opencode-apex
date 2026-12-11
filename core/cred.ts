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

import { decryptSecret, encryptSecret, escapeRegExp } from "./crypto.js"
import type { PatternDefinition } from "./patterns.js"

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
  /** Patrones vivos para `RedactEngineOptions.patterns` (llamar perezosamente). */
  readonly patterns: () => PatternDefinition[]
  /** Payload cifrado por nombre, listo para `ctx.storage.set("apex:cred", …)`. */
  readonly serialize: () => Record<string, string>
  /** Carga un payload cifrado previamente persistido (ignora entradas no descifrables). */
  readonly load: (serialized: Record<string, string>) => void
}

/** Valores secretos de una entrada que deben redactarse. */
export function secretValuesOf(entry: CredEntry): string[] {
  const vals: string[] = []
  const push = (v?: string) => {
    if (v && typeof v === "string") vals.push(v)
  }
  push(entry.password)
  push(entry.value)
  for (const [k, v] of Object.entries(entry.fields ?? {})) {
    if ((entry.protectedFields ?? []).includes(k)) push(v)
  }
  // Si no hay protectedFields explícito pero hay fields, no asumir — solo los marcados.
  return [...new Set(vals)]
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
  return `${markerSource.prefix}${safe}:${encryptSecret(value, markerSource.key)}${markerSource.suffix}`
}

/**
 * Singleton activo, para que `redact.ts` (independiente de `cred.ts`) pueda
 * sumar los literales declarados por el usuario a sus patrones, sin que un
 * módulo dependa del orden de registro del otro.
 */
let activeStore: CredStore | null = null

export function setActiveCredStore(store: CredStore | null): void {
  activeStore = store
}

export function getActiveCredStore(): CredStore | null {
  return activeStore
}

export interface CredStoreOptions {
  readonly key: Buffer
  /** Secretos más cortos que esto se rechazan: "123" o "admin" redactarían medio contexto. */
  readonly minLength?: number
}

export function createCredStore(options: CredStoreOptions): CredStore {
  const { key, minLength = 6 } = options
  const entries = new Map<string, CredEntry>()
  /** Valores de reveal: se redactan sea cual sea su longitud. */
  const revealed = new Set<string>()
  /** Valores quitados o reemplazados: redactados toda la vida del proceso (M5). */
  const retired = new Set<string>()

  const buildPatterns = (): PatternDefinition[] => {
    const patterns: PatternDefinition[] = []
    const pushValue = (name: string, value: string) => {
      const alternatives = variantsOf(value)
        .map(escapeRegExp)
        .sort((a, b) => b.length - a.length)
        .join("|")
      patterns.push({
        name,
        regex: new RegExp(alternatives, "g"),
        confidence: "high" as const,
        source: "apex" as const,
      })
    }
    for (const [name, entry] of entries.entries()) {
      const secrets = secretValuesOf(entry).filter((v) => v.length >= minLength)
      for (let i = 0; i < secrets.length; i++) {
        pushValue(secrets.length === 1 ? `cred:${name}` : `cred:${name}:${i + 1}`, secrets[i]!)
      }
    }
    let n = 0
    for (const value of revealed) pushValue(`cred:revealed:${++n}`, value)
    n = 0
    for (const value of retired) pushValue(`cred:retired:${++n}`, value)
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

  /** Lo que una entrada deja de usar: sus valores pasan a `retired` (no se olvidan). */
  const retireValues = (values: string[], keep: string[]): void => {
    for (const value of values) if (value && !keep.includes(value)) retired.add(value)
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
      if (value.length > 0) revealed.add(value)
    },
    patterns: buildPatterns,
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
