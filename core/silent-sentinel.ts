/**
 * Texto invisible en los turnos silenciosos de las sesiones del puente acp (decisión del mantenedor: solo en
 * apex, sin tocar el puente).
 *
 * Las notas de apex piden acabar el turno sin texto. Claude Code, si el turno termina sin texto visible
 * tras una herramienta, pide al modelo una respuesta visible («[Your previous response had no visible
 * output…]») y el modelo escribe una frase de relleno que la persona ve. Para evitarlo, en las sesiones
 * del puente la nota pide como única salida el carácter U+200B (`noteFor`, core/shadow.ts `forSentinel`):
 * Claude Code lo cuenta como texto. Y apex quita, en el modelo de lenguaje que usa el puente, los bloques
 * de texto que solo tienen caracteres invisibles, así que la persona no ve nada.
 *
 * Solo actúa sobre proveedores cuyo paquete (`aisdk:…`) contiene `acpbridge`. Un bloque con contenido
 * sale intacto: lo único que se retiene es su tramo inicial invisible, hasta el primer trozo con texto.
 * Solo en un turno de nota de apex (último mensaje del usuario) se quita un bloque invisible; en un turno
 * de la persona sale tal cual y se avisa en el log.
 */
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { pluginLog } from "./plugin-log.js"
import { forSentinel } from "./shadow.js"

/** Caracteres invisibles: espacio de ancho cero, unión y BOM, además de los espacios normales. */
const INVISIBLE = /^[\s​-‍⁠﻿]*$/

/** Texto que no tiene nada visible (vacío, espacios o solo caracteres de ancho cero). */
export function isBlankText(text: string): boolean {
  return INVISIBLE.test(text)
}

/** Paquete de proveedor del puente acp (`aisdk:file:///…/acpbridge/dist/index.js` o el paquete npm). */
export function isBridgePackage(pkg: unknown): boolean {
  return typeof pkg === "string" && /acpbridge/.test(pkg)
}

/** Qué hacer con los bloques solo invisibles: quitarlos (turno de nota de apex) o dejarlos y avisar. */
export interface BlankTextOptions {
  /** Por defecto true: se quitan. false: salen tal cual y `onKeep` se llama por cada bloque. */
  readonly drop?: boolean
  readonly onKeep?: () => void
}

/**
 * Filtra un flujo de partes del modelo: un bloque de texto (text-start … text-end) que solo tiene
 * caracteres invisibles se quita entero. En cuanto llega un trozo con contenido, el bloque sale tal cual,
 * incluido lo retenido. Pura salvo por `onDrop` (y `onKeep`), que se llaman por cada bloque.
 */
export function dropBlankTextStream(source: ReadableStream<any>, onDrop: () => void, options: BlankTextOptions = {}): ReadableStream<any> {
  const drop = options.drop !== false
  const held = new Map<string, any[]>()
  const blank = new Map<string, boolean>()
  return source.pipeThrough(
    new TransformStream<any, any>({
      transform(part, controller) {
        if (!drop) {
          // Turno de la persona: nada se retiene; solo se avisa si el bloque acaba siendo invisible.
          if (part?.type === "text-start" && typeof part.id === "string") blank.set(part.id, true)
          else if (part?.type === "text-delta" && typeof part.id === "string" && blank.get(part.id) === true) {
            if (!isBlankText(String(part.delta ?? ""))) blank.set(part.id, false)
          } else if (part?.type === "text-end" && typeof part.id === "string" && blank.has(part.id)) {
            if (blank.get(part.id) === true) options.onKeep?.()
            blank.delete(part.id)
          }
          controller.enqueue(part)
          return
        }
        if (part?.type === "text-start" && typeof part.id === "string") {
          held.set(part.id, [part])
          return
        }
        if (part?.type === "text-delta" && typeof part.id === "string" && held.has(part.id)) {
          const buffer = held.get(part.id)!
          buffer.push(part)
          if (!isBlankText(String(part.delta ?? ""))) {
            held.delete(part.id)
            for (const kept of buffer) controller.enqueue(kept)
          }
          return
        }
        if (part?.type === "text-end" && typeof part.id === "string" && held.has(part.id)) {
          held.delete(part.id)
          onDrop()
          return
        }
        controller.enqueue(part)
      },
    }),
  )
}

/** Quita de una respuesta completa (doGenerate) los bloques de texto solo invisibles. Pura. */
export function dropBlankContent(content: readonly any[]): { kept: any[]; dropped: number } {
  const kept = content.filter((part) => !(part?.type === "text" && isBlankText(String(part.text ?? ""))))
  return { kept, dropped: content.length - kept.length }
}

/** Pura: texto de un mensaje del prompt (cadena o partes de texto, unidas). */
function textOfMessage(message: any): string {
  const content = message?.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((part: any) => part?.type === "text")
    .map((part: any) => String(part.text ?? ""))
    .join("\n")
}

/**
 * Pura: ¿el turno es una nota de apex? Su último mensaje de usuario empieza por «[apex» o lleva
 * «Silent note» (el sufijo de cada nota, core/shadow.ts). Solo en esos turnos se quita el bloque invisible.
 */
export function isApexNotePrompt(prompt: unknown): boolean {
  if (!Array.isArray(prompt)) return false
  const last = [...prompt].reverse().find((message: any) => message?.role === "user")
  if (last === undefined) return false
  const text = textOfMessage(last)
  return text.trimStart().startsWith("[apex") || text.includes("Silent note")
}

/**
 * Envuelve un modelo de lenguaje (LanguageModelV3) con el filtro, como hace `wrapLanguageModel` de AI SDK:
 * un objeto plano con las propiedades que usa el runtime (sin `Object.create`).
 * Turno de nota de apex → se quita el bloque invisible; turno de la persona → sale y se llama a `onKeep`
 * (por defecto, un aviso en el log).
 */
export function withBlankTextFilter(
  model: any,
  onDrop: (count: number) => void,
  onKeep: () => void = () => pluginLog("warn", "[apex.silent] sentinel-only answer to a person turn"),
): any {
  return {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    get supportedUrls() {
      return model.supportedUrls
    },
    doStream: async (options: any) => {
      const drop = isApexNotePrompt(options?.prompt)
      const result = await model.doStream(options)
      return { ...result, stream: dropBlankTextStream(result.stream, () => onDrop(1), { drop, onKeep }) }
    },
    doGenerate: async (options: any) => {
      const drop = isApexNotePrompt(options?.prompt)
      const result = await model.doGenerate(options)
      const content = Array.isArray(result.content) ? result.content : []
      if (!drop) {
        if (content.some((part: any) => part?.type === "text" && isBlankText(String(part.text ?? "")))) onKeep()
        return result
      }
      const { kept, dropped } = dropBlankContent(content)
      if (dropped > 0) onDrop(dropped)
      return { ...result, content: kept }
    },
  }
}

// ---------------------------------------------------------------------------
// Registro: proveedores del puente y sesiones que los usan
// ---------------------------------------------------------------------------

/**
 * Estado en la celda de proceso (`Symbol.for`): sobrevive a una recarga del plugin dentro del mismo
 * proceso, como el resto de apex. `providers`: proveedores del puente. `sessions`: por sesión, si su
 * último modelo es uno de ellos.
 */
const CELL_KEY = Symbol.for("apex.silent.sentinel.v1")
interface SentinelCell {
  readonly providers: Set<string>
  readonly sessions: Map<string, boolean>
}
function cell(): SentinelCell {
  const host = globalThis as unknown as Record<symbol, SentinelCell | undefined>
  let state = host[CELL_KEY]
  if (state === undefined) {
    state = { providers: new Set<string>(), sessions: new Map<string, boolean>() }
    host[CELL_KEY] = state
  }
  return state
}
const MAX_SESSIONS = 500

/** Marca un proveedor como puente acp (lo llaman los hooks `sdk` y `transform`; también los tests). */
export function markBridgeProvider(providerID: string): void {
  cell().providers.add(providerID)
}

/** Pura: ids de los proveedores cuyo paquete es el puente acp, de una lista de proveedores de la configuración. */
export function bridgeProviderIDsIn(records: ReadonlyArray<{ readonly provider: { readonly id: unknown; readonly package?: unknown } }>): string[] {
  return records.filter((record) => isBridgePackage(record.provider?.package)).map((record) => String(record.provider.id))
}

/** Anota si la sesión usa un proveedor del puente. Acotado en memoria. */
export function noteSessionModel(sessionID: string, providerID: string): void {
  const { sessions, providers } = cell()
  if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!)
  sessions.set(sessionID, providers.has(providerID))
}

/**
 * ¿La sesión usa el puente? Si no está anotada (p. ej. tras un reinicio), pregunta a OpenCode por su modelo
 * (`ctx.session.get`) y la anota. Sin datos, no.
 */
export async function isBridgeSession(ctx: Plugin.Context | undefined, sessionID: string): Promise<boolean> {
  const known = cell().sessions.get(sessionID)
  if (known !== undefined || ctx === undefined) return known === true
  try {
    const info = (await Effect.runPromise(ctx.session.get({ sessionID: sessionID as never }))) as
      | { model?: { providerID?: unknown } }
      | undefined
    const providerID = info?.model?.providerID
    if (providerID === undefined) return false
    noteSessionModel(sessionID, String(providerID))
    return cell().sessions.get(sessionID) === true
  } catch {
    return false
  }
}

/** Texto de una nota para la sesión: en el puente, la variante con U+200B; en otros modelos, igual. */
export async function noteFor(ctx: Plugin.Context | undefined, sessionID: string, text: string): Promise<string> {
  return (await isBridgeSession(ctx, sessionID)) ? forSentinel(text) : text
}

/** Quita el registro (tests). */
export function resetSilentSentinel(): void {
  cell().providers.clear()
  cell().sessions.clear()
}

/** Ids de proveedor del puente conocidos (tests y diagnóstico). */
export function bridgeProviderIDs(): string[] {
  return [...cell().providers]
}

/** Lo que el hook `language` recibe de OpenCode (forma de `AISDKHooks.language`). */
export interface LanguageHookInput {
  readonly model: { readonly id: unknown; readonly providerID: unknown; readonly modelID?: unknown }
  readonly sdk?: any
  language?: any
}

/**
 * El modelo de lenguaje del puente, ya con el filtro, o undefined si el proveedor no es del puente.
 * Si el hook no trae `language`, se crea igual que OpenCode lo haría al no tener uno: `sdk.languageModel(id)`
 * con el id de la API (`modelID ?? id`, no el alias) y sin opciones, que OpenCode tampoco pasa ahí.
 */
export function filteredLanguageFor(input: LanguageHookInput, onDrop: (count: number) => void): any | undefined {
  if (!cell().providers.has(String(input.model.providerID))) return undefined
  const apiID = String(input.model.modelID ?? input.model.id)
  const base = input.language ?? (typeof input.sdk?.languageModel === "function" ? input.sdk.languageModel(apiID) : undefined)
  return base ? withBlankTextFilter(base, onDrop) : undefined
}

/**
 * Hooks de apex: el paquete de cada proveedor (`sdk`), el modelo de lenguaje del puente (`language`,
 * con el filtro), el proveedor de cada sesión (`context`) y los proveedores de la configuración
 * (`transform`, al arrancar o recargar). Sin `silentSentinel`, no se registra nada.
 */
export function registerSilentSentinel(ctx: Plugin.Context) {
  return Effect.gen(function* () {
    // El hook `sdk` solo llega al crear un modelo: tras un reinicio, una nota puede ir antes. Por eso
    // los proveedores del puente se leen también de la configuración al registrar el plugin.
    yield* ctx.provider.transform((editor) => {
      for (const providerID of bridgeProviderIDsIn(editor.list())) {
        if (!cell().providers.has(providerID)) pluginLog("info", `[apex.silent] acp provider ${providerID}: sentinel notes on (config)`)
        markBridgeProvider(providerID)
      }
    })
    yield* ctx.aisdk.hook("sdk", (input) =>
      Effect.sync(() => {
        if (!isBridgePackage(input.package)) return
        const providerID = String(input.model.providerID)
        if (!cell().providers.has(providerID)) pluginLog("info", `[apex.silent] acp provider ${providerID}: sentinel notes on`)
        markBridgeProvider(providerID)
      }),
    )
    yield* ctx.aisdk.hook("language", (input) =>
      Effect.sync(() => {
        const filtered = filteredLanguageFor(input, (count) =>
          pluginLog("info", `[apex.silent] ${count} blank text block(s) dropped (sentinel-only output)`),
        )
        if (filtered) input.language = filtered
      }),
    )
    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        const sessionID = String(event.sessionID)
        const providerID = String(event.model.providerID)
        noteSessionModel(sessionID, providerID)
        if (!cell().providers.has(providerID)) return
        // La regla del sistema (SHADOW_RULE, en los agentes principales) pide «end turn, no text»: en una
        // sesión del puente se reescribe con la variante de centinela, para no contradecir la nota.
        let changed = 0
        const system = (event.system ?? []) as Array<{ text?: unknown }>
        system.forEach((part, index) => {
          if (typeof part?.text !== "string") return
          const next = forSentinel(part.text)
          if (next === part.text) return
          system[index] = { ...part, text: next }
          changed++
        })
        if (changed > 0 && !rulesLogged.has(sessionID)) {
          if (rulesLogged.size > MAX_SESSIONS) rulesLogged.clear()
          rulesLogged.add(sessionID)
          pluginLog("info", `[apex.silent] ${sessionID}: system rule in sentinel wording (${changed} part(s))`)
        }
      }),
    )
  })
}

/** Sesiones cuya regla del sistema ya se anotó en el log (una vez por sesión). */
const rulesLogged = new Set<string>()
