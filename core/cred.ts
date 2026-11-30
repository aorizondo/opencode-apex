/**
 * Apex Cred — almacén de secretos declarados explícitamente por el usuario.
 *
 * Diferencia con `core/redact.ts`: ese motor detecta POR FORMA (regex con
 * prefijo conocido: `ghp_…`, `AKIA…`); este almacén conoce el LITERAL exacto
 * porque el usuario lo declaró (`/cred set nombre=valor`). Recall 100%, cero
 * falsos positivos — no hay heurística ni modelo en el camino caliente.
 *
 * Cada entrada se expone a `core/redact.ts` como un `PatternDefinition` más
 * (nombre `cred:<name>`), vía `patterns()` — un GETTER que `createRedactEngine`
 * llama en cada `redactText`, así que una alta nueva se aplica sin recompilar
 * el motor ni reiniciar el plugin.
 *
 * Variantes cubiertas además del literal: URL-encoded, base64 y JSON-escaped
 * (comillas fuera), porque el mismo secreto reaparece así en comandos,
 * payloads y logs.
 *
 * Persistencia: `ctx.storage["apex:cred"]`, cada valor cifrado con la misma
 * clave de apex (`core/crypto.ts`). En memoria se guarda el texto plano —
 * hace falta para construir los patrones en cada redacción.
 */

import { decryptSecret, encryptSecret, escapeRegExp } from "./crypto.js"
import type { PatternDefinition } from "./patterns.js"

export interface CredStore {
  /** Guarda o sobreescribe. Lanza si `value` no cumple `minLength`. */
  readonly set: (name: string, value: string) => void
  readonly remove: (name: string) => boolean
  readonly has: (name: string) => boolean
  readonly list: () => string[]
  /** Patrones vivos para `RedactEngineOptions.patterns` (llamar perezosamente). */
  readonly patterns: () => PatternDefinition[]
  /** Payload cifrado por nombre, listo para `ctx.storage.set("apex:cred", …)`. */
  readonly serialize: () => Record<string, string>
  /** Carga un payload cifrado previamente persistido (ignora entradas no descifrables). */
  readonly load: (serialized: Record<string, string>) => void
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
  const entries = new Map<string, string>()

  const buildPatterns = (): PatternDefinition[] =>
    [...entries.entries()].map(([name, value]) => {
      const alternatives = variantsOf(value)
        .map(escapeRegExp)
        .sort((a, b) => b.length - a.length) // la variante más larga primero (evita cortes parciales)
        .join("|")
      return {
        name: `cred:${name}`,
        regex: new RegExp(alternatives, "g"),
        confidence: "high" as const,
        source: "apex" as const,
      }
    })

  return {
    set: (name, value) => {
      if (!name.trim()) throw new Error("apex cred: el nombre no puede estar vacío")
      if (value.length < minLength) {
        throw new Error(
          `apex cred: el valor es demasiado corto (${value.length} < ${minLength}); ` +
            `un secreto débil redactaría coincidencias normales del texto`,
        )
      }
      entries.set(name, value)
    },
    remove: (name) => entries.delete(name),
    has: (name) => entries.has(name),
    list: () => [...entries.keys()].sort(),
    patterns: buildPatterns,
    serialize: () => Object.fromEntries([...entries.entries()].map(([name, value]) => [name, encryptSecret(value, key)])),
    load: (serialized) => {
      for (const [name, payload] of Object.entries(serialized)) {
        const value = decryptSecret(payload, key)
        if (value !== null) entries.set(name, value)
      }
    },
  }
}
