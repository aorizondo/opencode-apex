/**
 * Apex Cred — captura sin interfaz (B2): `nombre=[secret:valor]` en un prompt de la persona.
 *
 * Corre en el hook `prompt` (core/src/session/prompt.ts: antes de persistir y de llegar al modelo):
 * - Solo prompts de la PERSONA: sin marca de origen de apex (apexDelivered, apexHidden, metadata
 *   .automation, id `msg_aut_`). Lo que apex entrega (webhooks, automations, tools.run, peticiones
 *   de agente) nunca crea credenciales.
 * - Solo entradas NUEVAS: un nombre que ya existe rechaza el prompt.
 * - Un `[secret:` mal formado rechaza el prompt (falla cerrada: un fallo del hook bloquea la admisión).
 * - Escapes: `\]` y `\\` dentro del valor.
 * - Prompts con menciones de agente, fichero o skill se rechazan: al reescribir, los desplazamientos cambian.
 * - La reescritura de `text` y de TODA cadena de `metadata` (displayText incluido) pone `nombre=[secret:nombre]`.
 * - Si el almacén falla, el prompt se rechaza: el texto en claro nunca llega a persistirse.
 */

import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { Scope } from "effect"
import { APEX_DELIVERED_META, AUTOMATION_META, AUTOMATION_MESSAGE_PREFIX } from "./apex-prompts.js"
import { HIDDEN_FLAG } from "./hidden-messages.js"
import type { CredStore } from "./cred.js"
import type { CredFile } from "./cred-store.js"
import type { KdbxEntryRecord } from "./kdbx.js"

const OPEN = "[secret:"
const NAME = /([A-Za-z0-9][A-Za-z0-9_.-]{0,63})=$/

export interface SecretCapture {
  readonly name: string
  readonly value: string
  /** Trozo original (`nombre=[secret:…]`), para quitarlo de las cadenas de metadatos. */
  readonly raw: string
  readonly start: number
  readonly end: number
}

export class CaptureError extends Error {}

/** Un prompt que apex entrega (o una automation): nunca se captura de él. */
export function isApexOriginPrompt(event: { messageID?: unknown; metadata?: Record<string, unknown> | undefined }): boolean {
  const meta = event.metadata
  if (meta && (meta[APEX_DELIVERED_META] !== undefined || meta[HIDDEN_FLAG] === true)) return true
  if (meta && typeof meta[AUTOMATION_META] === "object" && meta[AUTOMATION_META] !== null) return true
  return typeof event.messageID === "string" && event.messageID.startsWith(AUTOMATION_MESSAGE_PREFIX)
}

/**
 * Busca `nombre=[secret:valor]`. Cualquier `[secret:` que no encaje (sin nombre, sin cierre) lanza
 * `CaptureError`: el prompt se rechaza en vez de guardar a medias.
 */
export function parseSecretCaptures(text: string): SecretCapture[] {
  const captures: SecretCapture[] = []
  let from = 0
  for (;;) {
    const at = text.indexOf(OPEN, from)
    if (at < 0) break
    const before = text.slice(Math.max(0, at - 66), at)
    const named = before.match(NAME)
    if (!named) throw new CaptureError("a [secret: marker must follow name= (for example github=[secret:value])")
    const name = named[1]!
    const start = at - name.length - 1
    let value = ""
    let j = at + OPEN.length
    let closed = -1
    while (j < text.length) {
      const ch = text[j]!
      if (ch === "\\" && (text[j + 1] === "]" || text[j + 1] === "\\")) {
        value += text[j + 1]
        j += 2
        continue
      }
      if (ch === "]") {
        closed = j
        break
      }
      value += ch
      j++
    }
    if (closed < 0) throw new CaptureError(`the [secret: marker of "${name}" is not closed with ]`)
    if (value.length === 0) throw new CaptureError(`the secret of "${name}" is empty`)
    captures.push({ name, value, raw: text.slice(start, closed + 1), start, end: closed + 1 })
    from = closed + 1
  }
  if (captures.length === 0 && text.includes(OPEN)) throw new CaptureError("malformed [secret: marker")
  const names = new Set<string>()
  for (const capture of captures) {
    if (names.has(capture.name)) throw new CaptureError(`"${capture.name}" is given twice in one prompt`)
    names.add(capture.name)
  }
  return captures
}

/** Deja `nombre=[secret:nombre]` donde iba el valor, en el texto. */
export function rewriteText(text: string, captures: readonly SecretCapture[]): string {
  let out = ""
  let last = 0
  for (const capture of captures) {
    out += text.slice(last, capture.start) + `${capture.name}=[secret:${capture.name}]`
    last = capture.end
  }
  return out + text.slice(last)
}

/** Reemplaza en cada cadena de `value` (recursivo) los trozos crudos y, luego, los valores sueltos. */
export function scrubStrings(value: unknown, captures: readonly SecretCapture[]): unknown {
  if (typeof value === "string") {
    let out = value
    for (const capture of captures) out = out.split(capture.raw).join(`${capture.name}=[secret:${capture.name}]`)
    const byLength = [...captures].sort((a, b) => b.value.length - a.value.length)
    for (const capture of byLength) out = out.split(capture.value).join(`[secret:${capture.name}]`)
    return out
  }
  if (Array.isArray(value)) return value.map((item) => scrubStrings(item, captures))
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, scrubStrings(v, captures)]))
  }
  return value
}

export interface CaptureDeps {
  readonly store: CredStore
  readonly file: CredFile
  readonly minLength: number
}

/**
 * Procesa un prompt. Devuelve null si no hay nada que capturar; si hay, guarda las entradas
 * nuevas y devuelve el texto y los metadatos reescritos. Lanza `CaptureError` (o un error del
 * almacén) para rechazar el prompt.
 */
export async function captureFromPrompt(
  input: { text: string; messageID?: unknown; metadata?: Record<string, unknown>; mentions: number },
  deps: CaptureDeps,
): Promise<{ text: string; metadata: Record<string, unknown> | undefined; names: string[] } | null> {
  if (isApexOriginPrompt(input)) return null
  if (!input.text.includes(OPEN)) return null
  const captures = parseSecretCaptures(input.text)
  if (captures.length === 0) return null
  if (input.mentions > 0) throw new CaptureError("a prompt with agent, file or skill mentions cannot carry a secret; send it without mentions")

  for (const capture of captures) {
    if (capture.value.length < deps.minLength) {
      throw new CaptureError(`the secret of "${capture.name}" is shorter than ${deps.minLength} characters`)
    }
  }

  await deps.file.write((kdbx) => {
    for (const capture of captures) {
      if (kdbx.get(capture.name)) throw new CaptureError(`a credential named "${capture.name}" already exists: the prompt was refused, nothing was stored`)
    }
    for (const capture of captures) {
      const record: KdbxEntryRecord = {
        name: capture.name,
        username: "",
        password: capture.value,
        url: "",
        notes: "Captured from a chat prompt",
        fields: {},
        protectedFields: [],
        kind: "generic",
      }
      kdbx.set(record)
    }
    return true
  })
  // El índice de redacción se actualiza con el oyente del fichero (cred.ts), igual que tras cualquier escritura.
  const metadata = input.metadata ? (scrubStrings(input.metadata, captures) as Record<string, unknown>) : undefined
  return { text: rewriteText(input.text, captures), metadata, names: captures.map((c) => c.name) }
}

/** Registra el hook `prompt`. Sin KDBX configurado no hace nada (no hay dónde guardar). */
export function registerCredCapture(ctx: Plugin.Context, deps: { store: CredStore; file: CredFile | null; minLength: number }): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    if (!deps.file) return
    const file = deps.file
    yield* ctx.session.hook("prompt", (event: any) =>
      Effect.tryPromise({
        try: async () => {
          const mentions = (event.prompt?.agents?.length ?? 0) + (event.prompt?.files?.length ?? 0) + (event.prompt?.skills?.length ?? 0)
          const done = await captureFromPrompt(
            { text: String(event.prompt?.text ?? ""), messageID: event.messageID, metadata: event.metadata, mentions },
            { store: deps.store, file, minLength: deps.minLength },
          )
          if (!done) return
          event.prompt.text = done.text
          if (done.metadata) event.metadata = done.metadata
          // Aviso a la persona por el log: nunca el valor.
          console.info(`[apex.cred] stored ${done.names.length} credential(s) from a chat prompt: ${done.names.join(", ")}`)
        },
        catch: (error) => new Error(`apex cred: the prompt was refused: ${error instanceof Error ? error.message : String(error)}`),
      }).pipe(Effect.orDie),
    )
  })
}
