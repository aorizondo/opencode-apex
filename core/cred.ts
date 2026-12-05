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
 * Variantes cubiertas además del literal: URL-encoded, base64 y JSON-escaped
 * (comillas fuera), porque el mismo secreto reaparece así en comandos,
 * payloads y logs.
 *
 * Persistencia: `ctx.storage["apex:cred"]`, cada valor cifrado con la misma
 * clave de apex (`core/crypto.ts`). En memoria se guarda el texto plano —
 * hace falta para construir los patrones en cada redacción.
 *
 * Soporta entradas ricas (username/password/url/kind/fields) y backing KDBX.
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
      if (u.username) out.urlUsername = decodeURIComponent(u.username)
    } catch {
      out.url = entry.url.replace(/:\/\/[^@/\s]*@/, "://***@").replace(/[?#].*$/, "")
    }
  }
  const publicFields = Object.keys(entry.fields ?? {}).filter(
    (k) => !(entry.protectedFields ?? []).includes(k),
  )
  if (publicFields.length > 0) out.publicFields = publicFields
  const secretFields = (entry.protectedFields ?? []).filter((k) => entry.fields?.[k])
  if (secretFields.length > 0) out.secretFields = secretFields
  return out
}

/** Variantes del literal que también deben redactarse. */
function variantsOf(value: string): string[] {
  const variants = new Set<string>([value])
  try {
    variants.add(encodeURIComponent(value))
  } catch {
    // valor no codificable como URI (raro) → se ignora la variante
  }
  try {
    variants.add(Buffer.from(value, "utf8").toString("base64"))
  } catch {
    // no debería fallar nunca con utf8, pero por si acaso
  }
  try {
    variants.add(Buffer.from(value, "utf8").toString("base64url"))
  } catch {
    // idem
  }
  // JSON.stringify añade comillas envolventes; solo interesa el cuerpo escapado.
  const jsonEscaped = JSON.stringify(value).slice(1, -1)
  variants.add(jsonEscaped)
  return [...variants].filter((v) => v.length > 0)
}

export interface CredStoreOptions {
  readonly key: Buffer
  /** Secretos más cortos que esto se rechazan: "123" o "admin" redactarían medio contexto. */
  readonly minLength?: number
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

export function createCredStore(options: CredStoreOptions): CredStore {
  const { key, minLength = 6 } = options
  const entries = new Map<string, CredEntry>()

  const buildPatterns = (): PatternDefinition[] => {
    const patterns: PatternDefinition[] = []
    for (const [name, entry] of entries.entries()) {
      const secrets = secretValuesOf(entry).filter((v) => v.length >= minLength)
      for (let i = 0; i < secrets.length; i++) {
        const value = secrets[i]!
        const alternatives = variantsOf(value)
          .map(escapeRegExp)
          .sort((a, b) => b.length - a.length)
          .join("|")
        patterns.push({
          name: secrets.length === 1 ? `cred:${name}` : `cred:${name}:${i + 1}`,
          regex: new RegExp(alternatives, "g"),
          confidence: "high" as const,
          source: "apex" as const,
        })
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
    // Compat: si solo viene value, tratarlo como password también para uso en canales
    if (clean.value && !clean.password) clean.password = clean.value
    return clean
  }

  return {
    set: (name, value) => {
      if (!name.trim()) throw new Error("apex cred: el nombre no puede estar vacío")
      if (value.length < minLength) {
        throw new Error(
          `apex cred: el valor es demasiado corto (${value.length} < ${minLength}); ` +
            `un secreto débil redactaría coincidencias normales del texto`,
        )
      }
      entries.set(name, normalizeEntry({ name, value, password: value, kind: "generic" }))
    },
    setEntry: (entry) => {
      if (!entry.name?.trim()) throw new Error("apex cred: el nombre no puede estar vacío")
      const normalized = normalizeEntry(entry)
      const secrets = secretValuesOf(normalized)
      if (secrets.length === 0) throw new Error("apex cred: la entrada no tiene ningún valor secreto")
      if (secrets.every((v) => v.length < minLength)) {
        throw new Error(
          `apex cred: todos los secretos son demasiado cortos (< ${minLength}); ` +
            `un secreto débil redactaría coincidencias normales del texto`,
        )
      }
      entries.set(normalized.name, normalized)
    },
    get: (name) => entries.get(name),
    remove: (name) => entries.delete(name),
    has: (name) => entries.has(name),
    list: () => [...entries.keys()].sort(),
    entries: () => [...entries.values()].map((e) => normalizeEntry(e)),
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
