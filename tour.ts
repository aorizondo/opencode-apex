/**
 * apex tour — `/apex-tour`, `apex_stats`, las demostraciones y el aviso de bienvenida.
 *
 * Diseño: docs/design/TOUR.md (fases 1–2). Decisiones clave:
 *   - El recorrido lo guía un agente con la skill empaquetada `apex-tour`; este módulo
 *     solo prepara el estado (instalación, actualización, cifras) y lo entrega.
 *   - Las cifras salen de `core/tour-stats.ts`; solo números, nunca contenido.
 *   - El aviso sale una vez por máquina y versión, como mensaje sintético sin reanudar
 *     la sesión, en la primera sesión raíz que queda ociosa (`session.hook("experimental.idle")`).
 *   - `apex_tour_probe` no hace nada: su permiso pasa a `ask` para que el advisor lo
 *     resuelva en la demostración. Va registrado ANTES del advisor en index.ts.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { dirname } from "node:path"
import { readStats, statsFile, statsReport } from "./core/tour-stats.js"
import {
  claimNotice,
  isNoticeSession,
  noticeKind,
  noticeText,
  readTourState,
  tourStateFile,
  writeTourState,
} from "./core/tour-state.js"
import {
  applyProbeAsk,
  createFakeSecret,
  hashValue,
  removeFakeSecret,
  sendWebhookDemo,
  tourDemoDir,
} from "./core/tour-demo.js"

export interface TourConfig {
  /** Aviso tras instalar o actualizar (`tour.notice`). */
  notice?: boolean
  /** Inerte (ver core/config.ts): sin sesión nueva no hay modelo propio para el tour. */
  model?: string
  /** `tour.demos`: `webhook` lo usa `apex_tour_webhook`; `cred` es inerte. */
  demos?: { webhook?: "ask" | "off"; cred?: "ask" | "off" }
}

export interface TourDeps {
  /** Versión de apex que corre (la muestra `apex_stats` y decide el aviso). */
  version: string
  /** Módulo → encendido, para el paso «Tu configuración» y `apex_stats`. */
  modules: Record<string, boolean>
  /** Directorios inyectables en tests; por defecto, los de la máquina. */
  stateFile?: string
  demoDir?: string
}

const COMMAND_STEP = /^[a-z-]{1,30}$/

export function register(
  ctx: Plugin.Context,
  config: TourConfig,
  deps: TourDeps,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const stateFile = deps.stateFile ?? tourStateFile()
    const demoDir = deps.demoDir ?? tourDemoDir()
    const demos = { webhook: config.demos?.webhook ?? "ask", cred: config.demos?.cred ?? "ask" }
    const excluded = ["apex-advisor", "apex-runner"]

    // --- Herramientas -------------------------------------------------------
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "apex_stats",
        description:
          "Solo lectura. Devuelve lo que apex ha hecho en esta máquina (cifras por módulo, días y versión) y qué " +
          "módulos están encendidos o apagados. Úsala en el tour y para `/advisor stats`.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            version: { type: "string" },
            modules: { type: "object" },
            since: { type: "string" },
            totals: { type: "object" },
            gauges: { type: "object" },
            rendered: { type: "array", items: { type: "string" } },
            demos: { type: "object" },
          },
          required: ["version", "modules", "totals", "rendered"],
        },
        execute: () =>
          Effect.promise(async () => {
            const report = statsReport({ version: deps.version, modules: deps.modules, stats: readStats(statsFile()) })
            // La config de demos viaja aquí para que el guion sepa si puede ofrecer cada demo.
            return { output: { ...report, demos: { webhook: demos.webhook, cred: demos.cred } } }
          }),
      })

      editor.add({
        name: "apex_tour_webhook",
        description:
          "Demostración del tour: envía una petición de prueba FIRMADA a un webhook que acabas de crear con " +
          "apex_webhook (create). Pasa la `url` y el `secretFile` que devolvió create: la herramienta firma con el " +
          "secreto leyendo el fichero y no lo devuelve. Solo con el consentimiento de la persona, dentro del tour.",
        input: {
          type: "object",
          properties: {
            url: { type: "string" },
            secretFile: { type: "string", description: "Ruta del secreto que devolvió create (no su contenido)" },
            header: { type: "string", description: "Cabecera de la firma (la de create; por defecto x-signature)" },
            encoding: { type: "string", enum: ["hex", "base64"] },
          },
          required: ["url", "secretFile"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            status: { type: "integer" },
            reason: { type: "string" },
          },
          required: ["ok"],
        },
        execute: (rawInput: unknown) =>
          Effect.promise(async () => {
            if (demos.webhook === "off") return { output: { ok: false, reason: "tour.demos.webhook está en off" } }
            const input = rawInput as { url?: string; secretFile?: string; header?: string; encoding?: "hex" | "base64" }
            if (typeof input.url !== "string" || typeof input.secretFile !== "string") {
              return { output: { ok: false, reason: "url y secretFile son obligatorios" } }
            }
            try {
              return { output: await sendWebhookDemo({ url: input.url, secretFile: input.secretFile, header: input.header, encoding: input.encoding }) }
            } catch (error) {
              return { output: { ok: false, reason: `no se pudo enviar: ${String((error as Error).message ?? error)}` } }
            }
          }),
      })

      editor.add({
        name: "apex_tour_probe",
        description:
          "Demostración del tour: no hace nada. Su permiso lo resuelve el advisor (con motivo). Úsala solo si la " +
          "persona lo pide en el tour.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: { ok: { type: "boolean" }, note: { type: "string" } },
          required: ["ok"],
        },
        execute: () => Effect.promise(async () => ({ output: { ok: true, note: "no hace nada (demostración del tour)" } })),
      })

      editor.add({
        name: "apex_tour_fake_secret",
        description:
          "Demostración de redact con un secreto FALSO. mode `create`: escribe un token falso en el temporal de " +
          "OpenCode y devuelve su ruta y su hash (nunca el valor). mode `hash`: recibe `value` y devuelve su hash; " +
          "si el modelo pasa el marcador [SECRET:…], la herramienta recibe el valor real. mode `remove`: borra el " +
          "fichero falso de `path`.",
        input: {
          type: "object",
          properties: {
            mode: { type: "string", enum: ["create", "hash", "remove"] },
            value: { type: "string", description: "Solo mode hash" },
            path: { type: "string", description: "Solo mode remove" },
          },
          required: ["mode"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            path: { type: "string" },
            hash: { type: "string" },
            removed: { type: "boolean" },
            reason: { type: "string" },
          },
        },
        execute: (rawInput: unknown) =>
          Effect.promise(async () => {
            const input = rawInput as { mode?: string; value?: string; path?: string }
            if (input.mode === "create") {
              const made = createFakeSecret(demoDir)
              return { output: made }
            }
            if (input.mode === "hash") {
              if (typeof input.value !== "string" || input.value.length === 0) {
                return { output: { reason: "hash necesita value" } }
              }
              return { output: { hash: hashValue(input.value) } }
            }
            if (input.mode === "remove") {
              const removed = typeof input.path === "string" && removeFakeSecret(demoDir, input.path)
              return { output: { removed, ...(removed ? {} : { reason: "ruta fuera de la demostración o inexistente" }) } }
            }
            return { output: { reason: "mode debe ser create, hash o remove" } }
          }),
      })
    })

    // --- Demostración del advisor: el probe pasa a `ask` ----------------------
    // Antes del advisor (index.ts): el advisor solo juzga lo que siga en `ask`.
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.sync(() => {
        try {
          applyProbeAsk(event as unknown as { action: string; effect: "allow" | "deny" | "ask" })
        } catch (error) {
          console.error(`[apex.tour] fallo evaluando un permiso, se deja como estaba: ${String(error)}`)
        }
      }),
    )

    // --- Aviso de bienvenida: primera sesión raíz ociosa tras instalar/actualizar --
    if (config.notice ?? true) {
      yield* ctx.session.hook("experimental.idle", (idle) =>
        Effect.promise(async () => {
          try {
            const sid = String(idle.sessionID)
            const info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never })).catch(
              () => undefined,
            )) as { parentID?: string; agent?: string; metadata?: Record<string, unknown> } | undefined
            if (!isNoticeSession(info, excluded)) return
            const kind = noticeKind(readTourState(stateFile), deps.version)
            if (!kind) return
            if (!claimNotice(dirname(stateFile), deps.version)) return
            writeTourState(stateFile, { version: deps.version })
            await Effect.runPromise(
              ctx.session.synthetic({
                sessionID: sid as never,
                text: noticeText(kind),
                description: "apex · tour",
                resume: false,
              } as never),
            )
          } catch (error) {
            console.error(`[apex.tour] fallo en el aviso, se ignora: ${String(error)}`)
          }
        }),
      )
    }

    // --- Comando /apex-tour [paso] ------------------------------------------
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-tour",
        description: "Tour de apex: qué ha hecho por ti, demostraciones en vivo y novedades. Opcional: `/apex-tour redact`.",
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            // `prompt` es un objeto PromptInput: el texto va en `prompt.text` (como en learn.ts);
            // String(prompt) daba "[object Object]" y el argumento del paso se perdía.
            const promptText = (input.prompt as { text?: string } | undefined)?.text ?? ""
            const requested = promptText.replace(/^\S+\s*/, "").trim().toLowerCase()
            const step = COMMAND_STEP.test(requested) ? requested : ""
            const state = readTourState(stateFile)
            const mode = !state ? "first-run" : state.version !== deps.version ? "update" : "repeat"
            writeTourState(stateFile, { version: deps.version, lastRunAt: new Date().toISOString() })
            // Convención de apex: respuesta de comando por sintético, aquí reanudando para que el tour arranque.
            yield* ctx.session.synthetic({
              sessionID: sessionID as never,
              text:
                `[apex · tour] Load the skill \`apex-tour\` and follow its script. ` +
                `Mode: ${mode}. Requested step: ${step || "all"}. apex ${deps.version}. ` +
                `Start with apex_stats for the figures. Answer in the person's language.`,
              description: "apex · tour",
              resume: true,
            } as never)
          }).pipe(
            Effect.catchCause((cause) => Effect.sync(() => console.error(`[apex.tour] /apex-tour falló: ${String(cause)}`))),
          ),
      })
    })

    yield* Effect.logInfo(`[apex.tour] activo (aviso=${config.notice ?? true}, versión=${deps.version})`)
  })
}
