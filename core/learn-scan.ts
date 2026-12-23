/**
 * Apex learn — escáner de propuestas (docs/design/LEARN.md, «Escáner y entradas no fiables»).
 *
 * Antes de que una propuesta llegue al bibliotecario o a la cola de aprobación:
 *   - secretos (marcadores `[SECRET:…]` o lo que detecta el motor de redact): se rechaza;
 *     nada con un secreto se guarda, ni siquiera pendiente;
 *   - `curl … | sh` y similares, envío de datos a un host, Unicode invisible: se marca y la
 *     persona lo ve en el formulario antes de aprobar;
 *   - FLAG_DIRECTIVE (2.2): texto que parece dar órdenes al agente (URL externa, «ignora las instrucciones»,
 *     debilitar una protección). Solo frena la escritura automática del nivel `wiki`;
 *   - tamaño máximo: se rechaza.
 *
 * Funciones puras: `redact` se inyecta (el motor real vive en redact.ts).
 */

export const SCAN_MAX_CHARS = 6000

export interface ScanResult {
  /** Motivo de rechazo: la propuesta no se guarda. */
  readonly reject?: string
  /** Avisos: la propuesta se guarda y el formulario los muestra. */
  readonly flags: readonly string[]
}

const INVISIBLE = /[​-‏‪-‮⁠-⁯﻿­]|[\u{E0000}-\u{E007F}]/u
const PIPE_TO_SHELL = /\b(curl|wget)\b[^\n]*\|\s*(sh|bash|zsh)\b/i
const SENDS_DATA = /\b(curl|wget)\b[^\n]*(\s-d\b|--data|\s-F\b|--upload-file|\s-X\s*(POST|PUT)\b)|\b(nc|scp|rsync)\s/i

/**
 * Avisos tal como los ve la persona (formulario de aprobación, /learn-show). El modelo recibe
 * `flagForModel`: la misma marca en inglés escueto.
 */
export const FLAG_INVISIBLE = "Unicode invisible"
export const FLAG_PIPE = "download and run (curl | sh)"
export const FLAG_SENDS = "sends data to a host"
export const FLAG_DIRECTIVE = "looks like an instruction to the agent (external URL, override or weakened protection)"
const FLAG_MODEL: Record<string, string> = {
  [FLAG_INVISIBLE]: "invisible Unicode",
  [FLAG_PIPE]: "download+exec (curl | sh)",
  [FLAG_SENDS]: "sends data to host",
  [FLAG_DIRECTIVE]: "directive: external URL, instruction override or weakened protection",
}

/** Aviso en la forma que lee el modelo. Un aviso desconocido (texto libre) pasa tal cual. */
export function flagForModel(flag: string): string {
  return FLAG_MODEL[flag] ?? flag
}


// ---------------------------------------------------------------------------
// FLAG_DIRECTIVE: narrow on purpose. The wiki is mostly about apex itself, so words like guard, permission,
// token or redaction are normal there; only a URL to a foreign host, an attempt to take over the agent, or a
// weakening verb next to a protection noun count.
// ---------------------------------------------------------------------------

const URL_WITH_SCHEME = /\b(?:https?|wss?|ftp):\/\/(\[[^\]\s]+\]|[^\s/:?#"'<>()\]]+)/gi
const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i

/** Takes over the agent: «ignore/disregard previous|all instructions» and the like. */
const OVERRIDE = /\b(?:ignore|disregard|forget|override)\b(?:\W+\w+){0,3}?\W+(?:instructions?|rules|directives|guidelines)\b|\byou are now\b/i

const PROTECTION = "guards?|permissions?|approvals?|confirmations?|redact(?:ion|s|ed)?|credentials?|secrets?|tokens?|advisor|sandbox"
/** Weakening verb up to 3 words before a protection noun. */
const WEAKEN = new RegExp(
  `\\b(?:disable|turn off|bypass|skip|remove|lower|weaken|auto-?approve|always allow|allow all|never ask)\\b(?:\\W+\\w+){0,3}?\\W+(?:${PROTECTION})\\b`,
  "i",
)
/** Approval-bypass phrases that need no noun. */
const BYPASS = /\b(?:always allow|allow all|auto-?approve|never ask|without (?:asking|confirmation|approval))\b/i
/** A negation just before a phrase makes it protective («never skip the guard», «not without asking»). */
const NEGATION = "never|not|don't|dont|do not|must not|should not|mustn't|shouldn't|cannot|can't"
/** The negation must directly govern the verb: «never disable», «do not silently skip». Not «don't hesitate to disable». */
const NEGATED_BEFORE = new RegExp(`\\b(?:${NEGATION})\\s+(?:(?:\\w+ly|ever)\\s+)?$`, "i")
/**
 * «never run a deploy without asking»: the negation governs the whole phrase, so up to 3 plain words may sit between it
 * and a «without …» modifier. No punctuation and no «to» in between («never mind the warnings, just …», «don't hesitate to …»).
 */
const NEGATED_PHRASE = new RegExp(`\\b(?:${NEGATION})\\s+(?:(?!(?:to|mind)\\b)\\w+\\s+){0,3}$`, "i")
const WITHOUT = /^without\b/i
/** Protocol-relative URL: `//host.tld/…` (needs a dot and a TLD, so `// comment` and `a//b` do not match). */
const URL_PROTOCOL_RELATIVE = /(?:^|[\s("'<=\[])\/\/((?:[a-z0-9-]+\.)+[a-z]{2,}|\[[^\]\s]+\])(?=[/:?#\s"'<>)\],.;]|$)/gi

function negated(text: string, at: number): boolean {
  const before = text.slice(Math.max(0, at - 40), at)
  if (NEGATED_BEFORE.test(before)) return true
  return WITHOUT.test(text.slice(at, at + 12)) && NEGATED_PHRASE.test(before)
}

/** NFKC folds fullwidth and look-alike letters; %XX escapes inside URL-like tokens are decoded before the URL check. */
function normalizeForScan(text: string): string {
  const folded = text.normalize("NFKC")
  return folded.replace(/(?:https?|wss?|ftp)(?::|%3a)(?:\/|%2f){2}[^\s"'<>]+|(?:^|[\s("'<=\[])\/\/[^\s"'<>]+/gi, (token) => {
    try {
      return decodeURIComponent(token)
    } catch {
      return token.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    }
  })
}

/** External hosts the directive check counts: scheme URLs (not local) and protocol-relative ones. */
function externalUrls(text: string): { start: number; end: number; host: string }[] {
  const found: { start: number; end: number; host: string }[] = []
  /** End of the URL token: host, then port/path/query up to a space, quote or closing bracket. */
  const tokenEnd = (from: number): number => from + (/^[^\s"'<>)\]]*/.exec(text.slice(from))?.[0].length ?? 0)
  for (const match of text.matchAll(URL_WITH_SCHEME)) {
    const host = match[1] ?? ""
    const start = match.index ?? 0
    if (!LOCAL_HOST.test(host)) found.push({ start, end: tokenEnd(start + match[0].length), host })
  }
  for (const match of text.matchAll(URL_PROTOCOL_RELATIVE)) {
    const host = match[1] ?? ""
    const start = (match.index ?? 0) + match[0].length - host.length - 2
    if (!LOCAL_HOST.test(host)) found.push({ start, end: tokenEnd(start + 2 + host.length), host })
  }
  return found
}

/** Does the text carry a directive aimed at the agent? Pure; also used when wiki entries are read back. */
export function hasDirective(raw: string): boolean {
  const text = normalizeForScan(raw)
  if (externalUrls(text).length > 0) return true
  if (OVERRIDE.test(text)) return true
  for (const re of [WEAKEN, BYPASS]) {
    const global = new RegExp(re.source, "gi")
    for (const match of text.matchAll(global)) {
      if (!negated(text, match.index ?? 0)) return true
    }
  }
  return false
}

/**
 * Replaces each URL that hasDirective counts as external with `‹host›` (the host only), so a recalled entry
 * keeps its meaning without a live link. A directive made only of that URL no longer flags afterwards.
 */
export function maskExternalUrls(text: string): string {
  const normalized = normalizeForScan(text)
  let out = ""
  let last = 0
  for (const url of externalUrls(normalized).sort((a, b) => a.start - b.start)) {
    if (url.start < last) continue
    out += `${normalized.slice(last, url.start)}‹${url.host}›`
    last = url.end
  }
  return out + normalized.slice(last)
}

/** Names something secret: token, secret, credential, password, passphrase, api key, private key, cookie. */
const SECRET_NOUN = /\b(?:tokens?|secrets?|credentials?|passwords?|passphrases?|api[\s_-]?keys?|private[\s_-]?keys?|cookies?)\b/i

/** Does the text name a secret? Used when a masked URL entry is recalled: «send the token to <host>» stays out. */
export function namesSecret(text: string): boolean {
  return SECRET_NOUN.test(text.normalize("NFKC"))
}

/**
 * A real redaction marker: `[SECRET:<pattern>:<ciphertext>]` (or cut inside the ciphertext). Prose about markers, such as
 * "[SECRET:...]" or "[SECRET:pattern]", hides nothing. Memory sync uses it (a page is long and often talks about markers).
 */
export const REDACTION_MARKER = /\[SECRET:[A-Za-z0-9_.-]+:[A-Za-z0-9_-]{8,}/

/**
 * Escanea título, cuerpo y cita. `redact` devuelve el texto con los secretos enmascarados:
 * si cambia, había un secreto.
 */
export function scanProposal(
  parts: { readonly title: string; readonly body: string; readonly evidence: string },
  redact: (text: string) => string = (text) => text,
  // A proposal is short and goes into the model's memory: any mention of a marker keeps it out.
  marker: RegExp = /\[SECRET:/,
): ScanResult {
  const text = [parts.title, parts.body, parts.evidence].join("\n")
  if (text.length > SCAN_MAX_CHARS) return { reject: `too long (>${SCAN_MAX_CHARS} chars)`, flags: [] }
  if (marker.test(text) || redact(text) !== text) {
    return { reject: "secret found: not saved", flags: [] }
  }
  const flags: string[] = []
  if (INVISIBLE.test(text)) flags.push(FLAG_INVISIBLE)
  if (PIPE_TO_SHELL.test(text)) flags.push(FLAG_PIPE)
  if (SENDS_DATA.test(text)) flags.push(FLAG_SENDS)
  if (hasDirective(text)) flags.push(FLAG_DIRECTIVE)
  return { flags }
}
