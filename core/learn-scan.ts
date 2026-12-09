/**
 * Apex learn — escáner de propuestas (docs/design/LEARN.md, «Escáner y entradas no fiables»).
 *
 * Antes de que una propuesta llegue al bibliotecario o a la cola de aprobación:
 *   - secretos (marcadores `[SECRET:…]` o lo que detecta el motor de redact): se rechaza;
 *     nada con un secreto se guarda, ni siquiera pendiente;
 *   - `curl … | sh` y similares, envío de datos a un host, Unicode invisible: se marca y la
 *     persona lo ve en el formulario antes de aprobar;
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
export const FLAG_PIPE = "descarga y ejecución (curl | sh)"
export const FLAG_SENDS = "envío de datos a un host"
const FLAG_MODEL: Record<string, string> = {
  [FLAG_INVISIBLE]: "invisible Unicode",
  [FLAG_PIPE]: "download+exec (curl | sh)",
  [FLAG_SENDS]: "sends data to host",
}

/** Aviso en la forma que lee el modelo. Un aviso desconocido (texto libre) pasa tal cual. */
export function flagForModel(flag: string): string {
  return FLAG_MODEL[flag] ?? flag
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
  return { flags }
}
