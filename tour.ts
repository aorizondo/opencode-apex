/**
 * apex tour — `/apex-tour`, `apex_stats`, las demostraciones y el aviso de bienvenida.
 *
 * Diseño: docs/design/TOUR.md (fases 1–2). Decisiones clave:
 *   - El recorrido lo guía un agente con el guion de core/tour-script.ts (ya no es una skill);
 *     este módulo solo prepara el estado (instalación, actualización, cifras) y lo entrega.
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
import { ledgerFirstTry, sharedLedgerCache } from "./core/metrics-stats.js"
import { readRecordSummary, renderRecord } from "./core/permission-record.js"
import type { AutonomyState } from "./core/module-state.js"
import { requestTourConfig } from "./ui.js"
import { pluginLog } from "./core/plugin-log.js"
import { commandArgument } from "./core/command-args.js"
import { tourScript } from "./core/tour-script.js"
import {
  claimNotice,
  isNoticeSession,
  noticeKind,
  readTourState,
  tourStateFile,
  tourStep,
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
import { commandText, languageOf } from "./core/language.js"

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
  /**
   * 2.4.42: the live view, read at each call (a module can fail after load). With it, `apex_stats` reports `modules` from the effective
   * values, adds `features` and `failed`, and the setup form offers only modules whose switch does what it says (effective = configured).
   */
  live?: () => { modules: Record<string, { effective: boolean; configured: boolean }>; features: readonly { name: string; on: boolean; mode?: string }[]; failed: readonly string[]; autonomy?: AutonomyState }
  /** `ui.forms`: con false, el paso 8 se explica en texto (apex_tour_config no abre formulario). */
  forms?: boolean
  /** `advisor.decisive`: valor actual, marcado por defecto en el formulario del paso 8. */
  decisive?: boolean
  /** Directorios inyectables en tests; por defecto, los de la máquina. */
  stateFile?: string
  demoDir?: string
}


export function register(
  ctx: Plugin.Context,
  config: TourConfig,
  deps: TourDeps,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const stateFile = deps.stateFile ?? tourStateFile()
    const demoDir = deps.demoDir ?? tourDemoDir()
    const demos = { webhook: config.demos?.webhook ?? "ask" }
    const excluded = ["apex-advisor", "apex-runner"]

    // --- Herramientas -------------------------------------------------------
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "apex_stats",
        description:
          "Read-only: apex figures on this machine (per module, days, version), modules and features on/off, autonomy level of each function (names and states only). Use in the tour and for `/advisor-stats`.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            version: { type: "string" },
            modules: { type: "object" },
            features: { type: "object" },
            failed: { type: "array", items: { type: "string" } },
            autonomy: { type: "object" },
            since: { type: "string" },
            totals: { type: "object" },
            gauges: { type: "object" },
            rendered: { type: "array", items: { type: "string" } },
            demos: { type: "object" },
            permissions: { type: "object" },
          },
          required: ["version", "modules", "totals", "rendered"],
        },
        execute: () =>
          Effect.promise(async () => {
            const live = deps.live?.()
            // First try from the swarm ledger, computed now (2.5.2): the old counter only went up.
            let swarmFirstTry: ReturnType<typeof ledgerFirstTry> | undefined
            try {
              swarmFirstTry = ledgerFirstTry(sharedLedgerCache().get(), Date.now())
            } catch (error) {
              console.error(`[apex.tour] swarm ledger unreadable, no first try in apex_stats: ${String(error)}`)
            }
            const report = statsReport({
              ...(swarmFirstTry ? { swarmFirstTry } : {}),
              version: deps.version,
              modules: live ? Object.fromEntries(Object.entries(live.modules).map(([name, state]) => [name, state.effective])) : deps.modules,
              stats: readStats(statsFile()),
              ...(live ? { features: live.features, failed: live.failed, ...(live.autonomy ? { autonomy: live.autonomy } : {}) } : {}),
            })
            // Who answered the published permission requests (core/permission-record.ts): names and numbers only.
            const permissions = await readRecordSummary()
            // La config de demos viaja aquí para que el guion sepa si puede ofrecer cada demo.
            return { output: { ...report, rendered: [...report.rendered, ...renderRecord(permissions)], permissions, demos: { webhook: demos.webhook } } }
          }),
      })

      editor.add({
        name: "apex_tour_webhook",
        description:
          "Tour demo: send SIGNED test request to a callback from apex_callback_create (verify hmac). Pass `url` and `secretFile`; " +
          "signs from file, never returns the secret. Only with person's consent.",
        input: {
          type: "object",
          properties: {
            url: { type: "string" },
            secretFile: { type: "string", description: "Path from apex_callback_create (not its content)" },
            header: { type: "string", description: "Signature header; default x-signature" },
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
            if (demos.webhook === "off") return { output: { ok: false, reason: "tour.demos.webhook is off" } }
            const input = rawInput as { url?: string; secretFile?: string; header?: string; encoding?: "hex" | "base64" }
            if (typeof input.url !== "string" || typeof input.secretFile !== "string") {
              return { output: { ok: false, reason: "url and secretFile are required" } }
            }
            try {
              return { output: await sendWebhookDemo({ url: input.url, secretFile: input.secretFile, header: input.header, encoding: input.encoding }) }
            } catch (error) {
              return { output: { ok: false, reason: `could not send: ${String((error as Error).message ?? error)}` } }
            }
          }),
      })

      editor.add({
        name: "apex_tour_probe",
        description:
          "Tour demo: does nothing; advisor resolves its permission with a reason. Use only if the person asks in the tour.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: { ok: { type: "boolean" }, note: { type: "string" } },
          required: ["ok"],
        },
        execute: () => Effect.promise(async () => ({ output: { ok: true, note: "does nothing (tour demo)" } })),
      })

      editor.add({
        name: "apex_tour_fake_secret",
        description:
          "Redact demo, FAKE secret. mode `create`: writes fake token to temp dir; returns path and hash, never value. " +
          "mode `hash`: hashes `value`; [SECRET:…] marker arrives as real value. mode `remove`: deletes fake file at `path`.",
        input: {
          type: "object",
          properties: {
            mode: { type: "string", enum: ["create", "hash", "remove"] },
            value: { type: "string", description: "Mode hash only" },
            path: { type: "string", description: "Mode remove only" },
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
                return { output: { reason: "hash needs value" } }
              }
              return { output: { hash: hashValue(input.value) } }
            }
            if (input.mode === "remove") {
              const removed = typeof input.path === "string" && removeFakeSecret(demoDir, input.path)
              return { output: { removed, ...(removed ? {} : { reason: "path outside the demo or missing" }) } }
            }
            return { output: { reason: "mode must be create, hash or remove" } }
          }),
      })

      // Only with forms on: ui.ts settles the form, and it runs only with modules.ui (index.ts).
      if (deps.forms ?? true) {
        editor.add({
          name: "apex_tour_config",
          description:
            "Tour step config: opens apex setup form (modules on/off, advisor decisive or annotate, autonomy level). Applies nothing; change needs approval.",
          input: { type: "object", properties: {}, additionalProperties: false },
          output: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          },
          execute: (_rawInput: unknown, toolCtx?: { sessionID?: string }) =>
            Effect.promise(async () => {
              if (!toolCtx?.sessionID) return { output: { text: "[apex · tour] No session for the form." } }
              const text = await requestTourConfig(ctx, toolCtx.sessionID, {
                formsOn: true,
                // Only switches that do what they say: a module that is off because another is off, or failed, is not offered.
                modules: (() => {
                  const live = deps.live?.()
                  if (!live) return deps.modules
                  return Object.fromEntries(Object.entries(live.modules).filter(([, state]) => state.effective === state.configured).map(([name, state]) => [name, state.effective]))
                })(),
                decisive: deps.decisive ?? true,
                autonomy: deps.live?.().autonomy?.level,
              })
              return { output: { text } }
            }),
        })
      }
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
            const previous = readTourState(stateFile)
            const kind = noticeKind(previous, deps.version)
            if (!kind) return
            if (!claimNotice(dirname(stateFile), deps.version)) return
            writeTourState(stateFile, { version: deps.version })
            // Automatic status, not a reply to the person: no bubble and no model turn. The notice is not shown again
            // (state written above); `/apex-tour` gives the same content on request.
            pluginLog("info", `[apex.tour] ${kind} notice for ${deps.version} not shown (automatic, no bubble)`)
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
        description: commandText(ctx, "apex-tour"),
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            // `prompt` es un objeto PromptInput: el texto va en `prompt.text` (como en learn.ts);
            // String(prompt) daba "[object Object]" y el argumento del paso se perdía.
            const requested = commandArgument(input.prompt, "apex-tour").toLowerCase()
            const step = tourStep(requested)
            const state = readTourState(stateFile)
            const mode = !state ? "first-run" : state.version !== deps.version ? "update" : "repeat"
            writeTourState(stateFile, { version: deps.version, lastRunAt: new Date().toISOString() })
            // Convención de apex: respuesta de comando por sintético, aquí reanudando para que el tour arranque.
            yield* ctx.session.synthetic({
              sessionID: sessionID as never,
              text: tourScript({ mode, step, version: deps.version, language: languageOf(ctx, sessionID) }),
              resume: true,
            } as never)
          }).pipe(
            Effect.catchCause((cause) => Effect.sync(() => console.error(`[apex.tour] /apex-tour failed: ${String(cause)}`))),
          ),
      })
    })

    yield* Effect.logInfo(`[apex.tour] active (notice=${config.notice ?? true}, version=${deps.version})`)
  })
}
