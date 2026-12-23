/**
 * Apex Redact — módulo de redacción de secretos basada en cifrado.
 *
 * Flujo (crítico):
 *   ENTRADA al modelo → REDACTAR
 *     - session.hook("context")   ← único punto: system prompt + mensajes + tools
 *
 *   SALIDA hacia la herramienta → RESTAURAR
 *     - tool.hook("execute.before") ← único punto: argumentos de la tool
 *
 *   El resto de salidas (respuesta del modelo, razonamiento) NO se restauran:
 *   el usuario ve marcadores legibles `[SECRET:patrón:cifrado]` en lugar del
 *   secreto. El store de sesión conserva el texto original (solo se redacta
 *   de cara al modelo).
 *
 * El marcador es `${prefix}${patternName}:${base64url(iv||tag||ciphertext)}${suffix}`:
 * no hay mapping en memoria, la restauración descifra el propio marcador.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { compilePatterns, DEFAULT_BUNDLES, type PatternDefinition } from "./core/patterns.js"
import { createRedactEngine, type RedactEngine } from "./core/redact.js"
import { resolveKey } from "./core/crypto.js"
import { activeCredPatterns, setCredMarkerSource, setCredRedactor } from "./core/cred.js"
import type { RedactConfig } from "./core/config.js"
import { countDistinctStat, countStat } from "./core/tour-stats.js"
import { registerRedactSource } from "./core/redact-source.js"
import { createIncrementalRedactor, type WatermarkStore } from "./core/redact-incremental.js"
import { createHash } from "node:crypto"
import { pluginLog } from "./core/plugin-log.js"

export type { RedactConfig }

/** Findings del último proceso RPC (reutilizado para no asignar en cada llamada). */
const rpcFindings: Array<{ pattern: string }> = []

/** Handler del módulo, consumido por el RPC `redact.process` (set en register). */
export let redactHandler:
  | ((input: { text: string; mode?: "strict" | "warn" }) => { redacted: string; findings: unknown[] })
  | null = null

/**
 * Redacts text apex itself injects into a model's context (memory recall, plan recite, advisor notes), or undefined
 * when no engine exists at all (the module never registered): callers then send NOTHING, never the raw text.
 * Independent of `modules.redact`: with the module off the engine is the lazily compiled one below. Always strict:
 * `mode: "warn"` only reports, and injected text must never carry a secret.
 */
export let outboundRedact: ((text: string) => string | undefined) | null = null

/** Is redaction on and in strict mode in this process? (2.4.14: the env injection needs it; `warn` leaves values in the clear.) */
let protecting = false
export const redactProtects = (): boolean => protecting

export function createDefaultRedactConfig(): RedactConfig & { enabled: boolean } {
  return {
    enabled: true,
    mode: "strict",
    patterns: [],
    bundles: [...DEFAULT_BUNDLES],
    minConfidence: "medium",
    allowlist: [],
    prefix: "[SECRET:",
    suffix: "]",
    key: "",
    restore: { toolInput: true },
    source: { enabled: false, incremental: true },
  }
}

// ---------------------------------------------------------------------------
// Compilación de la configuración → motor
// ---------------------------------------------------------------------------

export interface CompiledRedact {
  readonly engine: RedactEngine
  readonly patterns: PatternDefinition[]
  readonly allowlist: RegExp[]
}

export function compileRedactConfig(config: RedactConfig): CompiledRedact {
  const patterns = compilePatterns(config.bundles ?? [], config.patterns ?? [], config.minConfidence ?? "medium")
  const allowlist = (config.allowlist ?? []).flatMap((source) => {
    try {
      return [new RegExp(source)]
    } catch (error) {
      console.warn(`[apex.redact] invalid allowlist (${source}): ${String(error)}`)
      return []
    }
  })

  const { key, source, fingerprint } = resolveKey(config.key)
  console.info(`[apex.redact] Clave cargada (source=${source}, fp=${fingerprint}), ${patterns.length} patrones activos`)

  // Getter: suma los literales del .kdbx (cred.ts → core/cred.ts) en cada redacción,
  // sin recompilar el motor cuando se da de alta un secreto nuevo.
  const engine = createRedactEngine({
    patterns: () => [...patterns, ...activeCredPatterns()],
    allowlist,
    prefix: config.prefix,
    suffix: config.suffix,
    key,
    mode: config.mode,
    // The `context` hook sends the whole history again on every step; only the new text is scanned.
    cache: true,
    onFinding: ({ pattern, stage, fingerprint }) => {
      console.debug(`[apex.redact] secret detected (pattern=${pattern}, stage=${stage ?? "?"})`)
      if (fingerprint) countDistinctStat("redact", "hidden", fingerprint)
    },
  })

  return { engine, patterns, allowlist }
}

// ---------------------------------------------------------------------------
// Registro del módulo (Effect-native)
// ---------------------------------------------------------------------------

export function register(
  ctx: Plugin.Context,
  config: RedactConfig & { enabled?: boolean },
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    protecting = config.enabled === true && config.mode === "strict"
    if (!config.enabled) {
      // Module off: no hook rewrites messages (that was the cost in large sessions). Text that apex itself sends out
      // (a reply read aloud by a speech model, credential titles) is still redacted: the engine is compiled on first
      // use and only runs on that short text.
      let lazy: RedactEngine | undefined
      setCredRedactor((text) => (lazy ??= compileRedactConfig(config).engine).redactText(text, "cred"))
      // Memory recall, the plan recite and the advisor still need a redactor before they inject text. Strict whatever
      // the configured mode, and apart from the engine above (which follows `mode`).
      let strict: RedactEngine | undefined
      outboundRedact = (text) => (strict ??= compileRedactConfig({ ...config, mode: "strict" }).engine).redactText(text, "outbound")
      // Tool arguments may still carry markers (copied from an earlier turn, or made while the module was on).
      if ((config.restore?.toolInput ?? true) && ctx.tool) yield* registerRestore(ctx, config, () => resolveKey(config.key).key)
      return
    }

    const { engine, patterns, allowlist } = compileRedactConfig(config)
    const key = resolveKey(config.key).key
    // Marcadores que reveal (apex_cred_reveal) construye con la misma clave, prefijo y sufijo que este motor.
    setCredMarkerSource({ key, prefix: config.prefix, suffix: config.suffix })
    // Texto que apex envía a la UI (títulos, motivos de cred.*) pasa por este mismo motor.
    setCredRedactor((text) => engine.redactText(text, "cred"))

    // Motores precompilados para el RPC (evita recompilar y re-resolver la clave
    // en cada llamada).
    const rpcPatterns = () => [...patterns, ...activeCredPatterns()]
    const rpcEngines = {
      strict: createRedactEngine({
        patterns: rpcPatterns, allowlist, prefix: config.prefix, suffix: config.suffix,
        key, mode: "strict", onFinding: (f) => rpcFindings.push({ pattern: f.pattern }),
      }),
      warn: createRedactEngine({
        patterns: rpcPatterns, allowlist, prefix: config.prefix, suffix: config.suffix,
        key, mode: "warn", onFinding: (f) => rpcFindings.push({ pattern: f.pattern }),
      }),
    }
    const restoreCfg = config.restore ?? { toolInput: true }

    // Exponer la redacción por RPC (motores precompilados)
    outboundRedact = (text) => redactHandler?.({ text, mode: "strict" })?.redacted
    redactHandler = (input) => {
      rpcFindings.length = 0
      const probe = (input.mode ?? config.mode) === "warn" ? rpcEngines.warn : rpcEngines.strict
      const redacted = probe.redactText(input.text, "rpc")
      return { redacted, findings: [...rpcFindings] }
    }

    // ------------------------------------------------------------------
    // ENTRADA al modelo → redactar
    // ------------------------------------------------------------------
    // Punto único: el hook `context` recibe system prompt + mensajes (incluye
    // prompt del usuario y resultados de tools) + definiciones de tools, justo
    // antes de enviarse al proveedor. Es transport-agnostic (HTTP, WS o ACP).
    // 2.4.14, opt-in (`redact.source.enabled` + `redact.source.incremental`): the history is not scanned again on every
    // send; a per-session watermark in plugin storage says how far it was (core/redact-incremental.ts).
    const incremental =
      config.source?.enabled === true && config.source.incremental !== false && config.mode === "strict"
        ? createIncrementalRedactor({
            engine,
            exactPatterns: activeCredPatterns,
            genericSignature: genericSignatureOf(config, patterns, allowlist),
            key,
            store: watermarkStore(ctx),
            log: (text) => pluginLog("warn", text),
          })
        : null

    yield* ctx.session.hook("context", (event) =>
      incremental
        ? Effect.promise(async () => {
            event.system = engine.redactValue(event.system, "system") as typeof event.system
            event.tools = engine.redactValue(event.tools, "tools") as typeof event.tools
            try {
              event.messages = (await incremental.step(event.sessionID, event.messages)).messages as typeof event.messages
            } catch (error) {
              // Never send what the watermark could not vouch for: the whole history through the engine, as without it.
              pluginLog("warn", `[apex.redact] the incremental pass failed (${String((error as Error)?.message ?? error)}); scanning the whole history`)
              event.messages = engine.redactValue(event.messages, "messages") as typeof event.messages
            }
          })
        : Effect.sync(() => {
            event.system = engine.redactValue(event.system, "system") as typeof event.system
            event.messages = engine.redactValue(event.messages, "messages") as typeof event.messages
            event.tools = engine.redactValue(event.tools, "tools") as typeof event.tools
          }),
    )

    // 2.4.14, opt-in: clean tool results and the person's messages before they are stored (core/redact-source.ts).
    if (config.source?.enabled === true && config.mode === "strict") yield* registerRedactSource(ctx, engine)

    // ------------------------------------------------------------------
    // SALIDA hacia la herramienta → restaurar
    // ------------------------------------------------------------------
    // El modelo solo vio marcadores; al invocar una tool, sus argumentos deben
    // volver a ser el secreto real para que la herramienta funcione.
    if (restoreCfg.toolInput) yield* registerRestore(ctx, config, () => key, engine)
  })
}

/**
 * The `execute.before` hook that turns markers in tool arguments back into the secret. Shared by the module on and
 * off: with it off no hook may rewrite messages, but a marker the model copies into a tool call must still resolve
 * (the module may have been on earlier, or a credential was revealed). Cheap when there is nothing to do: one
 * serialization and a prefix search; the engine (and with it the key) is only built when a marker is present.
 */
function registerRestore(
  ctx: Plugin.Context,
  config: RedactConfig,
  getKey: () => Buffer,
  existing?: RedactEngine,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    let engine = existing
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.sync(() => {
        if (event.input === undefined) return
        let before: string
        try {
          before = JSON.stringify(event.input)
        } catch {
          return
        }
        if (typeof before !== "string" || !before.includes(config.prefix)) return
        engine ??= createRedactEngine({
          patterns: [], allowlist: [], prefix: config.prefix, suffix: config.suffix, key: getKey(), mode: "strict",
        })
        event.input = engine.restoreValue(event.input)
        if (JSON.stringify(event.input) !== before) countStat("redact", "restored")
      }),
    )
  })
}

/** What a session's watermark depends on besides the exact values: the generic detectors and the form of a marker. */
function genericSignatureOf(config: RedactConfig, patterns: readonly PatternDefinition[], allowlist: readonly RegExp[]): string {
  const hash = createHash("sha256")
  for (const pattern of patterns) hash.update(`${pattern.name}\0${pattern.regex.source}\0${pattern.regex.flags}\u0001`)
  for (const item of allowlist) hash.update(`allow\0${item.source}\u0001`)
  hash.update(`${config.prefix}\0${config.suffix}\0${config.minConfidence}\0v1`)
  return hash.digest("hex").slice(0, 24)
}

const WATERMARK_KEY = "apex:redact:wm:"

/** The watermark in `ctx.storage`: ids and fingerprints only. */
function watermarkStore(ctx: Plugin.Context): WatermarkStore {
  return {
    load: async (sessionID) => (await Effect.runPromise(ctx.storage.get(`${WATERMARK_KEY}${sessionID}`))) as never,
    save: (sessionID, state) => {
      void Effect.runPromise(ctx.storage.set(`${WATERMARK_KEY}${sessionID}`, state as never)).catch(() => undefined)
    },
  }
}
