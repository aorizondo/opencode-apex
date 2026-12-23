/**
 * Apex Redact — motor de redacción/restauración.
 *
 * Marcador (autocontenido y legible):
 *   `${prefix}${patternName}:${base64url(iv||tag||ciphertext)}${suffix}`
 *   p. ej. `[SECRET:github-pat:AbC123...]`
 *
 *  - `patternName` es el nombre del patrón que detectó el secreto → el usuario
 *    ve una referencia legible aunque no pueda ver el secreto.
 *  - El payload se descifra con la clave: no hay mapping en memoria.
 *
 * Redacción: hook `context` (entrada al modelo).
 * Restauración: hook `execute.before` (salida hacia la herramienta).
 */

import { createHmac } from "node:crypto"
import { decryptSecret, encryptMarkerPayload, escapeRegExp } from "./crypto.js"
import type { PatternDefinition } from "./patterns.js"

export type RedactMode = "strict" | "warn"

export interface RedactEngineOptions {
  /** Estáticos, o un getter que añade patrones en caliente (p. ej. los secretos del .kdbx, cred.ts). */
  readonly patterns: readonly PatternDefinition[] | (() => readonly PatternDefinition[])
  readonly allowlist: readonly RegExp[]
  readonly prefix: string
  readonly suffix: string
  readonly key: Buffer
  readonly mode: RedactMode
  /** Callback opcional de observabilidad (secreto nunca incluido). */
  /** `fingerprint`: HMAC del valor con la clave de redact (identifica un secreto sin guardarlo). */
  readonly onFinding?: (finding: { pattern: string; stage?: string; fingerprint?: string }) => void
  /**
   * Remembers the redacted form of each text, so the history the `context` hook sees again on every step is not
   * rescanned (a 1,500-message session took ~35 s per step and blocked the server). A hit skips `onFinding`, so leave
   * it off where every call must report its findings (the RPC engines). Cleared when the pattern set changes.
   */
  readonly cache?: boolean
}

export interface RedactEngine {
  readonly redactText: (text: string, stage?: string) => string
  readonly restoreText: (text: string) => string
  readonly redactValue: (value: unknown, stage?: string) => unknown
  readonly restoreValue: (value: unknown) => unknown
  /** Regex que reconoce los marcadores generados (con prefix/suffix actuales). */
  readonly markerRegex: RegExp
}

const MAX_DEPTH = 32
/** Shorter texts are scanned every time: cheap, and caching them would only fill the map. */
const CACHE_MIN_LENGTH = 64
/** Characters of cached input kept at most; the oldest entries go first. */
const CACHE_MAX_CHARS = 16 * 1024 * 1024

/** Characters that end a path in running text. */
const PATH_END = /[\s"'`()<>\[\]{},;?#|]/

/**
 * Is `text[start,end)` exactly one segment of a filesystem path? The match must sit between separators (`/` or `\`) or
 * between one and the end of the path, inside a word that STARTS like a filesystem path (`/`, `~`, `C:\`) and is not
 * a URL. A URL path segment is never exempt: `https://host/reset/<password>` carries real secrets, and a path in running
 * text that only looks like one can too, so anything else is masked.
 */
function isWholePathSegment(text: string, start: number, end: number): boolean {
  const sep = (c: string | undefined) => c === "/" || c === "\\"
  if (!sep(text[start - 1])) return false
  const next = text[end]
  if (next !== undefined && !sep(next) && next !== ":" && !PATH_END.test(next)) return false
  let wordStart = start
  while (wordStart > 0 && !PATH_END.test(text[wordStart - 1]!)) wordStart--
  let wordEnd = end
  while (wordEnd < text.length && !PATH_END.test(text[wordEnd]!)) wordEnd++
  const word = text.slice(wordStart, wordEnd)
  if (word.includes("://")) return false
  return /^(?:[/\\~]|[A-Za-z]:[/\\])/.test(word)
}

/**
 * Does the value look like a random token rather than a name? Rule (documented because a wrong "no" leaks a
 * secret, so every doubt answers "yes" = mask):
 *  - 8+ characters mixing at least three of lower / upper / digit / symbol (a generated password), or
 *  - 12+ characters with a digit or both letter cases, and Shannon entropy ≥ 3.0 bits/char (hex and base64 tokens, API
 *    keys). Separators alone (`-`, `_`, `.`) do not count: `billing-service` is a name, `a1b2c3d4e5f6` is not, or
 *  - 20+ characters of any kind (names of users, hosts and directories do not get that long; a passphrase does).
 * Everything else (`antonio`, `correct-horse` style single words, short names) counts as a plain name.
 */
export function looksHighEntropy(value: string): boolean {
  const classes =
    Number(/[a-z]/.test(value)) + Number(/[A-Z]/.test(value)) + Number(/[0-9]/.test(value)) + Number(/[^A-Za-z0-9]/.test(value))
  if (value.length >= 20) return true
  if (value.length >= 8 && classes >= 3) return true
  if (value.length >= 12 && (/[0-9]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value)))) {
    const counts = new Map<string, number>()
    for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1)
    let bits = 0
    for (const n of counts.values()) bits -= (n / value.length) * Math.log2(n / value.length)
    return bits >= 3.0
  }
  return false
}

/** Caracteres admitidos en el nombre de patrón dentro del marcador. */
function sanitizeLabel(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9_.-]/g, "-")
  return safe.length > 0 ? safe : "secret"
}

/**
 * Crea el motor. Compila la regex de marcador a partir de prefix/suffix.
 */
export function createRedactEngine(options: RedactEngineOptions): RedactEngine {
  const { patterns, allowlist, prefix, suffix, key, mode, onFinding } = options

  interface Compiled {
    readonly signature: string
    readonly list: ReadonlyArray<{ readonly def: PatternDefinition; readonly regex: RegExp }>
  }
  let compiled: Compiled | undefined
  const cache = new Map<string, string>()
  let cachedChars = 0

  /**
   * The active patterns with their global regexes, compiled once per pattern set. The getter (the .kdbx literals)
   * builds new objects on every call, so the set is compared by name and source, not by identity.
   */
  const compile = (): Compiled => {
    const active = typeof patterns === "function" ? patterns() : patterns
    const signature = active.map((p) => `${p.name}\u0000${p.regex.source}\u0000${p.regex.flags}`).join("\u0001")
    if (compiled?.signature === signature) return compiled
    compiled = {
      signature,
      list: active.map((def) => ({
        def,
        regex: new RegExp(def.regex.source, def.regex.flags.includes("g") ? def.regex.flags : `${def.regex.flags}g`),
      })),
    }
    cache.clear()
    cachedChars = 0
    return compiled
  }

  const remember = (text: string, out: string): void => {
    cache.set(text, out)
    cachedChars += text.length
    while (cachedChars > CACHE_MAX_CHARS) {
      const oldest = cache.keys().next()
      if (oldest.done) break
      cache.delete(oldest.value)
      cachedChars -= oldest.value.length
    }
  }

  // `prefix`/`suffix` pueden contener metacaracteres regex → se escapan.
  // Grupo 1: nombre del patrón · Grupo 2: payload cifrado.
  const markerRegex = new RegExp(
    `${escapeRegExp(prefix)}([A-Za-z0-9_.-]+):([A-Za-z0-9_-]+)${escapeRegExp(suffix)}`,
    "g",
  )

  const isAllowed = (match: string): boolean => allowlist.some((re) => re.test(match))

  /**
   * Redacta un texto en UNA sola pasada sobre el original:
   *  1. se recogen todas las coincidencias de todos los patrones,
   *  2. se descartan solapes (gana la más larga / más temprana),
   *  3. se construye la salida insertando un marcador por coincidencia.
   *
   * Pasada única ⇒ un patrón nunca puede volver a coincidir con un marcador
   * ya generado (evita el doble cifrado en cascada).
   */
  const redactText = (text: string, stage?: string, set: Compiled = compile()): string => {
    if (!text) return text
    const cacheable = options.cache === true && text.length >= CACHE_MIN_LENGTH
    if (cacheable) {
      const hit = cache.get(text)
      if (hit !== undefined) {
        // Refresh its age: the history is read in the same order every step.
        cache.delete(text)
        cache.set(text, hit)
        return hit
      }
    }
    const out = scan(text, stage, set)
    if (cacheable) remember(text, out)
    return out
  }

  const scan = (text: string, stage: string | undefined, set: Compiled): string => {

    interface Hit {
      start: number
      end: number
      value: string
      pattern: string
    }

    const hits: Hit[] = []

    // Los marcadores ya presentes son regiones protegidas: ninguna coincidencia
    // puede solaparlos. Esto hace la redacción IDEMPOTENTE: el hook `context`
    // re-redacta el histórico completo en cada petición sin doble cifrado.
    const protectedSpans: Array<{ start: number; end: number }> = []
    markerRegex.lastIndex = 0
    for (;;) {
      const marker = markerRegex.exec(text)
      if (marker === null) break
      const markerText = marker[0]
      if (markerText.length === 0) {
        markerRegex.lastIndex++
        continue
      }
      protectedSpans.push({ start: marker.index, end: marker.index + markerText.length })
    }
    const overlapsProtected = (start: number, end: number): boolean =>
      protectedSpans.some((span) => start < span.end && end > span.start)

    for (const { def: pattern, regex } of set.list) {
      // Compiled once per pattern set and shared between calls: start every scan from the beginning.
      regex.lastIndex = 0
      for (;;) {
        const match = regex.exec(text)
        if (match === null) break
        const value = match[0]
        if (value.length === 0) {
          regex.lastIndex++
          continue
        }
        if (overlapsProtected(match.index, match.index + value.length)) continue
        // Validación extra por patrón (p. ej. Luhn para tarjetas, IPs privadas)
        if (pattern.validate && !pattern.validate(value)) continue
        // A .kdbx literal that is a whole path segment and reads like a name (not a random token) is left alone: the
        // marker would break the path for the model and for the tool it is copied into.
        if (pattern.name.startsWith("cred:") && isWholePathSegment(text, match.index, match.index + value.length) && !looksHighEntropy(value)) continue
        hits.push({
          start: match.index,
          end: match.index + value.length,
          value,
          pattern: pattern.name,
        })
      }
    }

    if (hits.length === 0) return text

    // Orden por posición; a igual inicio, la coincidencia más larga primero.
    hits.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start))

    // Resolución de solapes: se conserva la primera (más larga) y se salta el resto.
    const chosen: Hit[] = []
    let lastEnd = -1
    for (const hit of hits) {
      if (hit.start >= lastEnd) {
        chosen.push(hit)
        lastEnd = hit.end
      }
    }

    let out = ""
    let cursor = 0
    for (const hit of chosen) {
      out += text.slice(cursor, hit.start)
      if (isAllowed(hit.value)) {
        out += hit.value
      } else {
        onFinding?.({ pattern: hit.pattern, stage, fingerprint: createHmac("sha256", key).update(hit.value).digest("hex").slice(0, 32) })
        out +=
          mode === "warn"
            ? hit.value
            : `${prefix}${sanitizeLabel(hit.pattern)}:${encryptMarkerPayload(hit.value, key)}${suffix}`
      }
      cursor = hit.end
    }
    out += text.slice(cursor)

    return out
  }

  /**
   * Restaura un texto: descifra cada marcador. Si un marcador no se puede
   * descifrar (forma coincidente pero no generado por nosotros) se deja intacto.
   */
  const restoreText = (text: string): string => {
    if (!text) return text
    markerRegex.lastIndex = 0
    return text.replace(markerRegex, (marker, _label: string, payload: string) => {
      const secret = decryptSecret(payload, key)
      return secret === null ? marker : secret
    })
  }

  /**
   * ¿Es un objeto que NO debemos transformar? (estructuras especiales)
   * Todo lo demás —incluidas instancias de clase— SÍ se recorre: un
   * `Schema.Class` o cualquier objeto con datos debe redactarse igualmente.
   */
  const shouldSkipObject = (value: object): boolean => {
    const candidate = value as Record<string | symbol, unknown>
    // Streams
    if (typeof candidate.getReader === "function") return true
    if (typeof candidate.pipeThrough === "function") return true
    if (typeof candidate.pipeTo === "function") return true
    // Request / Response / Blob
    if (typeof candidate.arrayBuffer === "function") return true
    // Thenables / promesas
    if (typeof candidate.then === "function") return true
    // Iterables: Map, Set, Buffer/TypedArray, Headers…
    if (Symbol.iterator in value || Symbol.asyncIterator in value) return true

    const ctor = candidate.constructor
    if (typeof ctor === "function") {
      const skip: ReadonlyArray<unknown> = [
        Date, RegExp, Error, Promise, URL, URLSearchParams, AbortController, AbortSignal,
        ArrayBuffer, SharedArrayBuffer, DataView, WeakMap, WeakSet,
      ]
      if (skip.includes(ctor)) return true
      const name = ctor.name
      if (name === "Date" || name === "RegExp" || name === "Error" || name === "Buffer") return true
    }
    return false
  }

  /** Recorre recursivamente strings dentro de objetos/arrays. */
  const transformValue = (
    value: unknown,
    transform: (text: string) => string,
    depth: number,
  ): unknown => {
    if (depth > MAX_DEPTH) return value

    if (typeof value === "string") return transform(value)

    if (Array.isArray(value)) {
      let changed = false
      const next = value.map((item) => {
        const out = transformValue(item, transform, depth + 1)
        if (out !== item) changed = true
        return out
      })
      return changed ? next : value
    }

    if (value !== null && typeof value === "object") {
      // Estructuras especiales (streams, Request/Response, Date, Map…) intactas.
      if (shouldSkipObject(value)) return value

      let changed = false
      const next: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const out = transformValue(v, transform, depth + 1)
        if (out !== v) changed = true
        next[k] = out
      }
      if (!changed) return value

      // Preservar el prototipo: una instancia de clase sigue siéndolo
      // (no rompemos métodos/getters) pero con los strings ya transformados.
      const proto = Object.getPrototypeOf(value)
      return Object.assign(Object.create(proto ?? Object.prototype), next)
    }

    return value
  }

  const redactValue = (value: unknown, stage?: string): unknown => {
    // One pattern set for the whole value: resolving the getter per string rebuilt every .kdbx regex each time.
    const set = compile()
    return transformValue(value, (text) => redactText(text, stage, set), 0)
  }

  const restoreValue = (value: unknown): unknown => transformValue(value, restoreText, 0)

  return { redactText: (text, stage) => redactText(text, stage), restoreText, redactValue, restoreValue, markerRegex }
}
