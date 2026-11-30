/**
 * Apex Cred — comando `/cred`: declarar secretos explícitamente, con o sin
 * modelo local.
 *
 * Funciona SIEMPRE sin modelo:
 *   /cred set <nombre>=<valor>        — literal en claro (ver aviso de UI abajo)
 *   /cred set <nombre> --from-env VAR   — lee la env var del proceso de apex
 *   /cred set <nombre> --from-file RUTA — lee y recorta el fichero
 *   /cred list                         — solo nombres, nunca valores
 *   /cred rm <nombre>
 *
 * Solo usa modelo si `cred.llm.enabled=true` (apagado por defecto):
 *   /cred learn <frase libre>         — "la contraseña de fulano es qweasd123"
 *     El modelo solo PROPONE {nombre, valor}; nunca se guarda solo y el valor
 *     NUNCA aparece en la respuesta (solo nombre + longitud). El usuario
 *     confirma con `/cred confirm` (sin volver a teclear el secreto) o lo
 *     descarta con `/cred discard`. Si no hay modelo configurado, se le explica
 *     y se le sugiere `/cred set` directo — no es un error, es el modo normal
 *     sin modelo.
 *
 * Por qué el usuario ve el valor al teclear `/cred set nombre=valor`: el TUI
 * de OpenCode no enmascara la entrada (sin API para ello). `--from-env` y
 * `--from-file` son la vía para no tener el secreto en el historial de
 * comandos del terminal/TUI.
 *
 * Una vez guardado, SOLO el hook `context` de `redact.ts` (vía
 * `core/cred.ts#getActiveCredStore`) ve el literal; el valor nunca se repite
 * en ninguna respuesta de este comando.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolveKey } from "./core/crypto.js"
import { createCredStore, setActiveCredStore, type CredStore } from "./core/cred.js"
import type { CredConfig } from "./core/config.js"

export type { CredConfig }

const STORAGE_KEY = "apex:cred"

export function createDefaultCredConfig(): CredConfig & { enabled: boolean } {
  return {
    enabled: true,
    minLength: 6,
    llm: {
      enabled: false,
      endpoint: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:3b",
      timeoutMs: 4000,
      allowRemote: false,
    },
  }
}

/** Mensaje al propio usuario, nunca al modelo: no pasa por `context`. */
function notify(ctx: Plugin.Context, sessionID: string, text: string): Effect.Effect<void> {
  return ctx.session
    .synthetic({
      sessionID,
      text,
      description: "apex cred",
      delivery: "queue",
      resume: false,
    } as never)
    .pipe(
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    )
}

function parseSetArgs(rest: string): { name: string; value?: string; fromEnv?: string; fromFile?: string } | null {
  const fromEnvMatch = rest.match(/^(\S+)\s+--from-env\s+(\S+)\s*$/)
  if (fromEnvMatch) return { name: fromEnvMatch[1]!, fromEnv: fromEnvMatch[2]! }

  const fromFileMatch = rest.match(/^(\S+)\s+--from-file\s+(\S+)\s*$/)
  if (fromFileMatch) return { name: fromFileMatch[1]!, fromFile: fromFileMatch[2]! }

  const eq = rest.indexOf("=")
  if (eq > 0) return { name: rest.slice(0, eq).trim(), value: rest.slice(eq + 1) }

  const sp = rest.indexOf(" ")
  if (sp > 0) return { name: rest.slice(0, sp).trim(), value: rest.slice(sp + 1) }

  return null
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? path.replace(/^~/, homedir()) : path
}

/** Extracción con modelo local, OpenAI-compatible. Nunca lanza: devuelve null en cualquier fallo. */
async function learnWithLocalModel(
  config: CredConfig["llm"],
  freeText: string,
): Promise<{ name: string; value: string } | null> {
  if (!config.enabled) return null
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/.test(config.endpoint)
  if (!isLocal && !config.allowRemote) {
    console.warn(
      `[apex.cred] endpoint "${config.endpoint}" no parece local y allowRemote=false: ` +
        `se ignora /cred learn (el secreto no debe salir de la máquina para esto)`,
    )
    return null
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs)
  try {
    const response = await fetch(`${config.endpoint.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              "Extrae de la frase del usuario un nombre corto (sin espacios) y el valor literal de una " +
              "credencial. Responde SOLO JSON: {\"name\":\"...\",\"value\":\"...\"}. Si no hay ninguna " +
              "credencial clara, responde {\"name\":null,\"value\":null}.",
          },
          { role: "user", content: freeText },
        ],
      }),
    })
    if (!response.ok) return null
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const content = data.choices?.[0]?.message?.content
    if (!content) return null
    const parsed = JSON.parse(content) as { name?: string | null; value?: string | null }
    if (!parsed.name || !parsed.value) return null
    return { name: parsed.name, value: parsed.value }
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
  }
}

export function register(
  ctx: Plugin.Context,
  config: CredConfig & { enabled?: boolean },
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    if (!config.enabled) return

    const key = resolveKey("").key // misma resolución que redact: config/env/apex.key persistida
    const store: CredStore = createCredStore({ key, minLength: config.minLength })

    const persisted = yield* ctx.storage.get(STORAGE_KEY)
    if (persisted && typeof persisted === "object") {
      store.load(persisted as Record<string, string>)
    }
    setActiveCredStore(store)

    const persist = (): Effect.Effect<void> => ctx.storage.set(STORAGE_KEY, store.serialize())

    // Candidatos de `/cred learn` pendientes de confirmar, por sesión. El valor
    // vive aquí y SOLO aquí hasta que el usuario confirma — nunca se imprime.
    const pending = new Map<string, { name: string; value: string }>()

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "cred",
        description:
          "Declara un secreto para que apex lo redacte del contexto del modelo. " +
          "`/cred set nombre=valor` (o `--from-env VAR` / `--from-file ruta`), `/cred list`, `/cred rm nombre`. " +
          "`/cred learn frase libre` + `/cred confirm`|`discard` solo si hay un modelo local configurado.",
        execute: (input) =>
          Effect.gen(function* () {
            const text = String(input.prompt.text ?? "").trim()
            const [sub, ...restParts] = text.split(/\s+/)
            const rest = text.slice(sub?.length ?? 0).trim()

            if (sub === "list") {
              const names = store.list()
              yield* notify(
                ctx,
                input.sessionID,
                names.length > 0
                  ? `apex cred: ${names.length} secreto(s) guardado(s): ${names.join(", ")}`
                  : "apex cred: no hay secretos guardados",
              )
              return
            }

            if (sub === "rm") {
              const name = restParts[0]
              if (!name) {
                yield* notify(ctx, input.sessionID, "apex cred: uso: /cred rm <nombre>")
                return
              }
              const removed = store.remove(name)
              if (removed) yield* persist()
              yield* notify(
                ctx,
                input.sessionID,
                removed ? `apex cred: "${name}" eliminado` : `apex cred: "${name}" no existía`,
              )
              return
            }

            if (sub === "set") {
              const parsed = parseSetArgs(rest)
              if (!parsed) {
                yield* notify(
                  ctx,
                  input.sessionID,
                  "apex cred: uso: /cred set <nombre>=<valor> | --from-env VAR | --from-file ruta",
                )
                return
              }
              let value = parsed.value
              if (parsed.fromEnv) value = process.env[parsed.fromEnv]
              if (parsed.fromFile) {
                try {
                  value = readFileSync(expandHome(parsed.fromFile), "utf8").trim()
                } catch (error) {
                  yield* notify(ctx, input.sessionID, `apex cred: no se pudo leer el fichero (${String(error)})`)
                  return
                }
              }
              if (!value) {
                yield* notify(ctx, input.sessionID, `apex cred: sin valor para "${parsed.name}"`)
                return
              }
              try {
                store.set(parsed.name, value)
              } catch (error) {
                yield* notify(ctx, input.sessionID, `apex cred: ${(error as Error).message}`)
                return
              }
              yield* persist()
              yield* notify(ctx, input.sessionID, `apex cred: "${parsed.name}" guardado y redactado desde ahora`)
              return
            }

            if (sub === "learn") {
              if (!config.llm.enabled) {
                yield* notify(
                  ctx,
                  input.sessionID,
                  "apex cred: /cred learn necesita un modelo local configurado (cred.llm.enabled=true). " +
                    "Sin modelo, usa /cred set <nombre>=<valor> directamente.",
                )
                return
              }
              const guess = yield* Effect.promise(() => learnWithLocalModel(config.llm, rest))
              if (!guess) {
                yield* notify(
                  ctx,
                  input.sessionID,
                  "apex cred: no se identificó ningún secreto en esa frase. Prueba /cred set <nombre>=<valor>.",
                )
                return
              }
              // El valor se queda SOLO en memoria del plugin; nunca se repite en el chat.
              pending.set(input.sessionID, guess)
              yield* notify(
                ctx,
                input.sessionID,
                `apex cred: detecté "${guess.name}" (${guess.value.length} caracteres). ` +
                  `/cred confirm para guardarlo, /cred discard para descartarlo.`,
              )
              return
            }

            if (sub === "confirm") {
              const guess = pending.get(input.sessionID)
              if (!guess) {
                yield* notify(ctx, input.sessionID, "apex cred: no hay ningún candidato pendiente de /cred learn")
                return
              }
              pending.delete(input.sessionID)
              try {
                store.set(guess.name, guess.value)
              } catch (error) {
                yield* notify(ctx, input.sessionID, `apex cred: ${(error as Error).message}`)
                return
              }
              yield* persist()
              yield* notify(ctx, input.sessionID, `apex cred: "${guess.name}" guardado y redactado desde ahora`)
              return
            }

            if (sub === "discard") {
              const had = pending.delete(input.sessionID)
              yield* notify(ctx, input.sessionID, had ? "apex cred: candidato descartado" : "apex cred: no había nada pendiente")
              return
            }

            yield* notify(
              ctx,
              input.sessionID,
              "apex cred: subcomandos — set | list | rm | learn | confirm | discard.",
            )
          }),
      })
    })
  })
}
