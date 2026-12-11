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
const NEGATED_BEFORE = /(?:\b(?:never|not|don't|dont|do not|must not|should not|mustn't|shouldn't|cannot|can't)\b\W+(?:\w+\W+){0,4})$/i

function negated(text: string, at: number): boolean {
  return NEGATED_BEFORE.test(text.slice(Math.max(0, at - 40), at))
}

/** Does the text carry a directive aimed at the agent? Pure; also used when wiki entries are read back. */
export function hasDirective(text: string): boolean {
  for (const match of text.matchAll(URL_WITH_SCHEME)) {
    if (!LOCAL_HOST.test(match[1] ?? "")) return true
  }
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
 * Escanea título, cuerpo y cita. `redact` devuelve el texto con los secretos enmascarados:
 * si cambia, había un secreto.
 */
export function scanProposal(
  parts: { readonly title: string; readonly body: string; readonly evidence: string },
  redact: (text: string) => string = (text) => text,
): ScanResult {
  const text = [parts.title, parts.body, parts.evidence].join("\n")
  if (text.length > SCAN_MAX_CHARS) return { reject: `too long (>${SCAN_MAX_CHARS} chars)`, flags: [] }
  if (text.includes("[SECRET:") || redact(text) !== text) {
    return { reject: "secret found: not saved", flags: [] }
  }
  const flags: string[] = []
  if (INVISIBLE.test(text)) flags.push(FLAG_INVISIBLE)
  if (PIPE_TO_SHELL.test(text)) flags.push(FLAG_PIPE)
  if (SENDS_DATA.test(text)) flags.push(FLAG_SENDS)
  if (hasDirective(text)) flags.push(FLAG_DIRECTIVE)
  return { flags }
}
